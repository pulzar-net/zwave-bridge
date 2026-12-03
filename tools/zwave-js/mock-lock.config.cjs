// Mock network for zwave-js's `mock-server`: ONE lock node (node 2) + a control port.
//
//   node node_modules/zwave-js/bin/mock-server.cjs -i 127.0.0.1 -p <serialPort> -c mock-lock.config.cjs
//
// Environment:
//   MOCK_CONTROL_PORT   TCP port of the HTTP control server on 127.0.0.1 (unset = no control server)
//   MOCK_NUM_USERS      user code slots (default 20)
//   MOCK_S2=1           give node 2 the S2 Access Control key (pre-shared, no KEX); the driver must be
//                       started with the same key (see zwave-server.config.cjs) -- experimental
//   MOCK_MDNS=1         let mock-server advertise itself via mDNS (default: stubbed out, nothing leaves the host)
//   MOCK_RF_NOTIFY=1    send "RF lock/unlock" notifications (0x03/0x04) after a Door Lock Operation Set
//
// Control server (all answers are JSON):
//   GET  /<cmd>/<arg>/<arg>     e.g. curl -s http://127.0.0.1:$CTL/keypad/3
//   POST /  body "<cmd> <args>" e.g. curl -s -d 'battery 42' http://127.0.0.1:$CTL/
// Commands:
//   state                       dump lock mode, battery, user codes, flags
//   keypad <slot> [lock|unlock] [ucr]   Access Control 0x06 (unlock, default) / 0x05 (lock) with the user id
//                               as ONE parameter byte; "ucr" = parameter is an encapsulated User Code Report
//   manual lock|unlock          Access Control 0x01 / 0x02
//   rf lock|unlock              Access Control 0x03 / 0x04
//   auto                        Access Control 0x09 auto lock
//   jam                         Access Control 0x0B lock jammed
//   tamper                      Home Security 0x03 tampering, cover removed
//   notify <type> <event> [hex] any Notification Report
//   doorlock                    unsolicited Door Lock Operation Report with the current mode
//   battery <pct|low>           set the level and send an unsolicited Battery Report
//   dupes reject|allow          reject a code that already exists in another slot (default allow = built-in mock)
//   dead | alive                stop / resume answering (no ACK, no reports)
//   include [id] [s2|none]      prepare a second lock (default node 3, S2) that joins when the driver starts
//                               inclusion; `state` then shows its DSK / PIN. S2 needs MOCK_S2=1.
//   @<id> <cmd> ...             address another live node, e.g. "@3 keypad 1"
//                               (curl: GET /@3/keypad/1, or --data-raw '@3 keypad 1'; plain -d treats @ as a file)
//   raw <hex>                   send arbitrary CC bytes from node 2 (must be a CC zwave-js can parse)
"use strict";
const http = require("node:http");

// The mock-server binary loads the CJS build of zwave-js. require() gives us the same module
// instances, so `instanceof` checks in behaviors work.
const { CommandClasses, Duration, SecurityClass, dskToString, generateECDHKeyPair } = require("@zwave-js/core");
const {
	BatteryCCGet,
	BatteryCCReport,
	CommandClass,
	DoorLockCCOperationReport,
	DoorLockCCOperationSet,
	DoorLockMode,
	DoorLockOperationType,
	KeypadMode,
	NotificationCCReport,
	Security2CC,
	UserCodeCCExtendedUserCodeSet,
	UserCodeCCReport,
	UserCodeCCSet,
	UserIDStatus,
} = require("@zwave-js/cc");
const { ccCaps, createMockZWaveRequestFrame } = require("@zwave-js/testing");

const NODE_ID = 2;
const NUM_USERS = parseInt(process.env.MOCK_NUM_USERS ?? "20", 10);
const USE_S2 = process.env.MOCK_S2 === "1";
// Must equal the keys in zwave-server.config.cjs. ALL THREE S2 keys are required: MockNode.setupSecurity()
// calls controllerSm2.getKeysForSecurityClass() for each S2 class and that throws ZW1402 for a missing one.
const S2_KEYS = {
	S2_AccessControl: Buffer.from("22222222222222222222222222222222", "hex"),
	S2_Authenticated: Buffer.from("33333333333333333333333333333333", "hex"),
	S2_Unauthenticated: Buffer.from("44444444444444444444444444444444", "hex"),
};

if (process.env.MOCK_MDNS !== "1") {
	// MockServer.start() always advertises via @homebridge/ciao. Replace the responder with a no-op.
	const ciao = require("@homebridge/ciao");
	const noop = async () => {};
	const fake = () => ({
		createService: () => ({ advertise: noop, end: noop, destroy: noop }),
		shutdown: noop,
	});
	try {
		Object.defineProperty(ciao, "getResponder", { value: fake, configurable: true, writable: true });
	} catch {
		ciao.getResponder = fake;
	}
}

// State keys shared with zwave-js's built-in mock behaviors (lib/node/mockCCBehaviors/*.js)
const K = {
	lockMode: "DoorLock_currentMode",
	userCode: (id) => `UserCode_userCode_${id}`,
	userStatus: (id) => `UserCode_userIdStatus_${id}`,
	battery: "Battery_level",
};
const flags = { dead: false, rejectDuplicates: false };
/** node id -> MockNode, for the control server ("@3 keypad 1" addresses node 3) */
const liveNodes = new Map();
/** info about the node prepared with `include` */
let pendingInclusion;

// ── custom behaviors (run BEFORE the built-in ones: MockNode.defineBehavior() unshifts) ──

// zwave-js 15.32.4 ships no Battery mock behavior
const respondToBatteryGet = {
	handleCC(controller, self, receivedCC) {
		if (receivedCC instanceof BatteryCCGet) {
			const cc = new BatteryCCReport({
				nodeId: controller.ownNodeId,
				level: self.state.get(K.battery) ?? 100,
			});
			return { action: "sendCC", cc };
		}
	},
};

function findDuplicate(self, userId, code) {
	if (code == undefined) return undefined;
	const wanted = typeof code === "string" ? code : Buffer.from(code).toString("latin1");
	for (let i = 1; i <= NUM_USERS; i++) {
		if (i === userId) continue;
		const st = self.state.get(K.userStatus(i));
		if (st == undefined || st === UserIDStatus.Available) continue;
		const existing = self.state.get(K.userCode(i));
		if (existing == undefined) continue;
		const have = typeof existing === "string" ? existing : Buffer.from(existing).toString("latin1");
		if (have === wanted) return i;
	}
}

// Optional: what real locks do. The built-in UserCode mock accepts duplicates.
const rejectDuplicateCodes = {
	handleCC(controller, self, receivedCC) {
		if (!flags.rejectDuplicates) return;
		let entries;
		if (receivedCC instanceof UserCodeCCSet) {
			entries = [{ userId: receivedCC.userId, userIdStatus: receivedCC.userIdStatus, userCode: receivedCC.userCode }];
		} else if (receivedCC instanceof UserCodeCCExtendedUserCodeSet) {
			entries = receivedCC.userCodes;
		} else {
			return;
		}
		for (const e of entries) {
			if (e.userIdStatus === UserIDStatus.Available) continue;
			if (findDuplicate(self, e.userId, e.userCode) != undefined) {
				// Access Control 0x0F "New user code not added due to duplicate code"
				setTimeout(() => void sendNotification(self, 0x06, 0x0f, [e.userId & 0xff]), 50).unref();
				return { action: "fail" }; // -> Supervision Report FAIL when the Set was supervised
			}
		}
	},
};

// Optional: RF lock/unlock notification after Door Lock Operation Set
const notifyAfterOperationSet = {
	handleCC(controller, self, receivedCC) {
		if (process.env.MOCK_RF_NOTIFY === "1" && receivedCC instanceof DoorLockCCOperationSet) {
			const ev = receivedCC.mode === DoorLockMode.Secured ? 0x03 : 0x04;
			setTimeout(() => void sendNotification(self, 0x06, ev), 100).unref();
		}
		return undefined; // let the built-in behavior answer
	},
};

// ── sending unsolicited commands from the node ──

async function sendFromNode(node, cc) {
	if (flags.dead) throw new Error("node is dead (send `alive` first)");
	if (node.capabilities.securityClasses?.size && node.securityManagers.securityManager2) {
		cc = Security2CC.encapsulate(cc, node.id, node.securityManagers);
	}
	await node.sendToController(createMockZWaveRequestFrame(cc, { ackRequested: false }));
}

function sendNotification(node, notificationType, notificationEvent, params, extra = {}) {
	const cc = new NotificationCCReport({
		nodeId: node.controller.ownNodeId,
		notificationType,
		notificationEvent,
		...(params?.length ? { eventParameters: Uint8Array.from(params) } : {}),
		...extra,
	});
	return sendFromNode(node, cc);
}

function sendDoorLockReport(node) {
	const mode = node.state.get(K.lockMode) ?? DoorLockMode.Unsecured;
	return sendFromNode(
		node,
		new DoorLockCCOperationReport({
			nodeId: node.controller.ownNodeId,
			currentMode: mode,
			outsideHandlesCanOpenDoor: [true, true, true, true],
			insideHandlesCanOpenDoor: [true, true, true, true],
			doorStatus: "closed",
			boltStatus: mode === DoorLockMode.Secured ? "locked" : "unlocked",
			latchStatus: "closed",
			targetMode: mode,
			duration: new Duration(0, "seconds"),
		}),
	);
}

function dumpState(node) {
	const codes = {};
	for (let i = 1; i <= NUM_USERS; i++) {
		const st = node.state.get(K.userStatus(i));
		if (st == undefined || st === UserIDStatus.Available) continue;
		const c = node.state.get(K.userCode(i));
		codes[i] = { status: st, code: typeof c === "string" ? c : c ? Buffer.from(c).toString("latin1") : null };
	}
	return {
		nodeId: node.id,
		lockMode: node.state.get(K.lockMode) ?? DoorLockMode.Unsecured,
		battery: node.state.get(K.battery) ?? 100,
		userCodes: codes,
		dead: flags.dead,
		rejectDuplicates: flags.rejectDuplicates,
		s2: USE_S2,
		...(pendingInclusion ? { inclusion: pendingInclusion } : {}),
	};
}

function patchDeadSwitch(node) {
	// "dead" = drop everything the controller sends (no ACK, no reply)
	const original = node.onControllerFrame.bind(node);
	node.onControllerFrame = async (frame) => {
		if (flags.dead) return;
		return original(frame);
	};
}

async function runCommand(node, line) {
	let [cmd, ...a] = line.trim().split(/\s+/);
	if (cmd?.startsWith("@")) {
		node = liveNodes.get(parseInt(cmd.slice(1), 10));
		if (!node) throw new Error(`no live mock node ${cmd.slice(1)}`);
		[cmd, ...a] = a;
	}
	const lockArg = (s) => {
		if (s !== "lock" && s !== "unlock") throw new Error("expected lock|unlock");
		return s === "lock";
	};
	switch (cmd) {
		case "state":
			break;
		case "keypad": {
			const slot = parseInt(a[0], 10);
			if (!(slot >= 0 && slot <= 255)) throw new Error("usage: keypad <slot 0..255> [lock|unlock] [ucr]");
			const lock = a.includes("lock");
			let params = [slot];
			if (a.includes("ucr")) {
				const code = node.state.get(K.userCode(slot)) ?? "0000";
				const status = node.state.get(K.userStatus(slot)) ?? UserIDStatus.Enabled;
				params = [...await new UserCodeCCReport({ nodeId: 1, userId: slot, userIdStatus: status, userCode: code }).serialize(node.encodingContext)];
			}
			node.state.set(K.lockMode, lock ? DoorLockMode.Secured : DoorLockMode.Unsecured);
			await sendNotification(node, 0x06, lock ? 0x05 : 0x06, params);
			break;
		}
		case "manual": {
			const lock = lockArg(a[0]);
			node.state.set(K.lockMode, lock ? DoorLockMode.Secured : DoorLockMode.Unsecured);
			await sendNotification(node, 0x06, lock ? 0x01 : 0x02);
			break;
		}
		case "rf": {
			const lock = lockArg(a[0]);
			node.state.set(K.lockMode, lock ? DoorLockMode.Secured : DoorLockMode.Unsecured);
			await sendNotification(node, 0x06, lock ? 0x03 : 0x04);
			break;
		}
		case "auto":
			node.state.set(K.lockMode, DoorLockMode.Secured);
			await sendNotification(node, 0x06, 0x09);
			break;
		case "jam":
			await sendNotification(node, 0x06, 0x0b);
			break;
		case "tamper":
			await sendNotification(node, 0x07, 0x03);
			break;
		case "notify": {
			const type = Number(a[0]), event = Number(a[1]);
			if (Number.isNaN(type) || Number.isNaN(event)) throw new Error("usage: notify <type> <event> [paramsHex]");
			await sendNotification(node, type, event, a[2] ? [...Buffer.from(a[2], "hex")] : undefined);
			break;
		}
		case "doorlock":
			await sendDoorLockReport(node);
			break;
		case "battery": {
			const level = a[0] === "low" ? "low" : parseInt(a[0], 10);
			if (level !== "low" && !(level >= 0 && level <= 100)) throw new Error("usage: battery <0..100|low>");
			if (level !== "low") node.state.set(K.battery, level);
			await sendFromNode(node, new BatteryCCReport({ nodeId: node.controller.ownNodeId, level }));
			break;
		}
		case "include": {
			// Prepare a second lock that "joins" as soon as the driver sends AddNodeToNetwork
			// (MockController.nodePendingInclusion, handled by handleAddNode in MockControllerBehaviors.js).
			const id = parseInt(a[0] ?? "3", 10);
			const secure = a[1] !== "none";
			if (secure && !node.controller.securityManagers.securityManager2) {
				throw new Error("S2 inclusion needs the mock controller to have S2 keys: start with MOCK_S2=1");
			}
			// Generate the node's ECDH key pair NOW, so the DSK is known before inclusion starts
			// (MockNode.create() would otherwise generate it when AddNodeToNetwork arrives).
			const keyPair = await generateECDHKeyPair();
			// NB: MockNode.dsk / .s2Pin in @zwave-js/testing 15.32.4 use publicKey.slice(1, 17), which is off by
			// one against what the driver derives (first 16 bytes of the public key). Compute the DSK ourselves.
			const dsk = dskToString(keyPair.publicKey.subarray(0, 16));
			pendingInclusion = { id, secure, dsk, pin: dsk.slice(0, 5), created: false };
			const info = pendingInclusion;
			node.controller.nodePendingInclusion = {
				id,
				capabilities: lockCapabilities(secure),
				setup(newNode) {
					newNode.ecdhKeyPair = keyPair;
					newNode.defineBehavior(...LOCK_BEHAVIORS);
					patchDeadSwitch(newNode);
					liveNodes.set(id, newNode);
					info.created = true;
					console.log(`[control] node ${id} joining, DSK ${info.dsk}`);
				},
			};
			break;
		}
		case "dupes":
			if (a[0] !== "reject" && a[0] !== "allow") throw new Error("usage: dupes reject|allow");
			flags.rejectDuplicates = a[0] === "reject";
			break;
		case "dead":
			flags.dead = true;
			node.autoAckControllerFrames = false;
			break;
		case "alive":
			flags.dead = false;
			node.autoAckControllerFrames = true;
			break;
		case "raw": {
			const bytes = Buffer.from(a.join(""), "hex");
			const cc = await CommandClass.parse(bytes, { ...node.encodingContext, sourceNodeId: node.id, frameType: "singlecast" });
			cc.nodeId = node.controller.ownNodeId;
			await sendFromNode(node, cc);
			break;
		}
		default:
			throw new Error(`unknown command "${cmd}"`);
	}
	return { ok: true, command: line.trim(), state: dumpState(node) };
}

function startControlServer(node, port) {
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", async () => {
			const fromPath = decodeURIComponent(req.url.split("?")[0]).split("/").filter(Boolean).join(" ");
			const line = (body.trim() || fromPath || "state").replace(/\s+/g, " ");
			let out, status = 200;
			try {
				out = await runCommand(node, line);
			} catch (e) {
				status = 400;
				out = { ok: false, command: line, error: e.message };
			}
			console.log(`[control] ${line} -> ${out.ok ? "ok" : out.error}`);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(out) + "\n");
		});
	});
	server.listen(port, "127.0.0.1", () => console.log(`Control server listening on http://127.0.0.1:${port}`));
	server.unref();
}

// mock-server forwards every TCP chunk as-is to the MockController, which expects exactly ONE
// Serial API frame (or one ACK/NAK/CAN byte) per chunk. When the driver's ACK and its next frame are
// coalesced into one TCP segment (happens on SendData retries), MockController throws
// "Could not deserialize the message because it does not start with SOF" and mock-server dies.
// Re-frame the byte stream before it reaches the mock serial port.
function installSerialFramer(controller) {
	const serial = controller.serial;
	const write = serial.writeAsync.bind(serial);
	let buf = Buffer.alloc(0);
	let chain = Promise.resolve();
	serial.writeAsync = (chunk) => {
		buf = Buffer.concat([buf, Buffer.from(chunk)]);
		const frames = [];
		while (buf.length) {
			const b = buf[0];
			if (b === 0x06 || b === 0x15 || b === 0x18) {
				frames.push(buf.subarray(0, 1));
				buf = buf.subarray(1);
			} else if (b === 0x01) {
				if (buf.length < 2 || buf.length < buf[1] + 2) break; // incomplete frame, wait for more
				frames.push(buf.subarray(0, buf[1] + 2));
				buf = buf.subarray(buf[1] + 2);
			} else {
				buf = buf.subarray(1); // garbage
			}
		}
		for (const f of frames) chain = chain.then(() => write(Uint8Array.from(f)));
		return chain;
	};
}

/** Capabilities of the mock lock. `secure` = S2 Access Control */
function lockCapabilities(secure) {
	return {
		manufacturerId: 0x0129, // arbitrary (Yale's id); no device config file is matched on purpose
		productType: 0x7fff,
		productId: 0x7ffe,
		firmwareVersion: "1.0",
		basicDeviceClass: 0x04, // Routing End Node
		genericDeviceClass: 0x40, // Entry Control
		specificDeviceClass: 0x03, // Secure Keypad Door Lock
		isListening: false,
		isFrequentListening: "1000ms", // FLiRS, like a battery lock
		...(secure ? { securityClasses: new Set([SecurityClass.S2_AccessControl]) } : {}),
		commandClasses: [
			{ ccId: CommandClasses.Version, version: 3 },
			{ ccId: CommandClasses["Manufacturer Specific"], version: 2 },
			{ ccId: CommandClasses.Supervision, version: 2 },
			...(secure ? [{ ccId: CommandClasses["Security 2"], version: 1 }] : []),
			ccCaps({
				ccId: CommandClasses["Door Lock"],
				version: 4,
				secure: secure,
				supportedOperationTypes: [DoorLockOperationType.Constant, DoorLockOperationType.Timed],
				supportedDoorLockModes: [DoorLockMode.Unsecured, DoorLockMode.Secured],
				supportedOutsideHandles: [true, false, false, false],
				supportedInsideHandles: [true, false, false, false],
				doorSupported: false,
				boltSupported: true,
				latchSupported: true,
				blockToBlockSupported: false,
				twistAssistSupported: false,
				holdAndReleaseSupported: false,
				autoRelockSupported: true,
				travelTime: 0, // ms; >0 makes supervised Operation Set answer WORKING first
			}),
			ccCaps({
				ccId: CommandClasses["User Code"],
				version: 2,
				secure: secure,
				numUsers: NUM_USERS,
				supportsAdminCode: true,
				supportsAdminCodeDeactivation: false,
				supportsUserCodeChecksum: true,
				supportedUserIDStatuses: [UserIDStatus.Available, UserIDStatus.Enabled, UserIDStatus.Disabled],
				supportedKeypadModes: [KeypadMode.Normal, KeypadMode.Vacation],
				supportedASCIIChars: "0123456789",
			}),
			{ ccId: CommandClasses.Battery, version: 1, secure: secure },
			ccCaps({
				ccId: CommandClasses.Notification,
				version: 8,
				secure: secure,
				supportsV1Alarm: false,
				notificationTypesAndEvents: {
					// Access Control
					0x06: [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x09, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10],
					// Home Security: tampering, cover removed
					0x07: [0x03],
				},
			}),
		],
	};
}
const LOCK_BEHAVIORS = [respondToBatteryGet, rejectDuplicateCodes, notifyAfterOperationSet];

exports.default = {
	controller: {
		// homeId / ownNodeId default to 0x7e570001 / 1 in mock-server.
		// `securityKeys` is passed through to MockController.create() (see mockServer.js prepareMocks).
		...(USE_S2 ? { securityKeys: S2_KEYS } : {}),
	},
	nodes: [
		{
			id: NODE_ID,
			capabilities: lockCapabilities(USE_S2),
			behaviors: LOCK_BEHAVIORS,
		},
	],
	// Called by MockServer.start() with the live MockController and MockNode[] (only for a single
	// config FILE; a config DIRECTORY is merged and loses onInit).
	onInit(controller, nodes) {
		const node = nodes.find((n) => n.id === NODE_ID);
		for (const n of nodes) liveNodes.set(n.id, n);
		patchDeadSwitch(node);
		installSerialFramer(controller);
		const port = parseInt(process.env.MOCK_CONTROL_PORT ?? "", 10);
		if (port > 0) startControlServer(node, port);
		// mock-server only handles SIGINT
		process.on("SIGTERM", () => process.emit("SIGINT"));
	},
};
