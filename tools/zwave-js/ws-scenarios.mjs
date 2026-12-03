#!/usr/bin/env node
// The lock scenarios, driven through zwave-server's WebSocket API, against
// either device side:
//
//   node ws-scenarios.mjs sim  <wsPort> <runDir>        zwave-js driving the Rust simulator (run-rust-sim-stack.sh)
//   node ws-scenarios.mjs mock <wsPort> <controlPort>   zwave-js driving its own mock lock (run-mock-stack.sh, MOCK_S2=1)
//
// Prints one line per scenario, `PASS name` or `FAIL name: why`, and exits 1 on any FAIL.
// The codes are fake test codes.
import WebSocket from "ws";
import fs from "node:fs";

const [side, wsPort, where] = process.argv.slice(2);
if (!["sim", "mock"].includes(side) || !wsPort || !where) {
	console.error("usage: node ws-scenarios.mjs sim|mock <wsPort> <runDir|controlPort>");
	process.exit(2);
}
const CODE_A = "2468", CODE_B = "135790";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the device side: what a person does at the lock ---
const fifo = side === "sim" ? fs.openSync(`${where}/in`, "w") : undefined;
const simCmd = (line) => fs.writeSync(fifo, line + "\n");
const http = async (line) => (await fetch(`http://127.0.0.1:${where}/`, { method: "POST", body: line })).json();
const device = side === "sim"
	? {
		pin: () => /^lock\s+DSK (\d{5})/m.exec(fs.readFileSync(`${where}/sim.log`, "utf8"))[1],
		join: () => simCmd("press lock"),
		keypad: (slot, code) => simCmd(`keypad lock ${code}`),
		turn: (locked) => simCmd(`turn lock ${locked ? "lock" : "unlock"}`),
		jam: (on) => simCmd(`jam lock ${on ? "on" : "off"}`),
		battery: (pct) => simCmd(`battery lock ${pct}`),
		power: (on) => simCmd(`${on ? "on" : "off"} lock`),
	}
	: {
		pin: async () => (await http("state")).state.inclusion.pin,
		join: () => http(`include ${NODE} s2`),
		keypad: (slot) => http(`@${NODE} keypad ${slot}`),
		turn: (locked) => http(`@${NODE} manual ${locked ? "lock" : "unlock"}`),
		jam: (on) => (on ? http(`@${NODE} jam`) : undefined),
		battery: (pct) => http(`@${NODE} battery ${pct}`),
		power: (on) => http(`@${NODE} ${on ? "alive" : "dead"}`),
	};

// --- zwave-server ---
const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
const pending = new Map();
const events = [];
let n = 1, NODE = side === "mock" ? 3 : 0;
const send = (command, args = {}) => {
	const messageId = `s${n++}`;
	return new Promise((resolve) => {
		pending.set(messageId, resolve);
		ws.send(JSON.stringify({ messageId, command, ...args }));
	});
};
ws.on("message", (data) => {
	const msg = JSON.parse(data.toString());
	if (msg.type === "result") return pending.get(msg.messageId)?.(msg);
	if (msg.type === "event") events.push(msg.event);
});
/** The first event from index `from` on that `f` accepts, within `ms`. */
const event = async (what, from, f, ms = 20000) => {
	const end = Date.now() + ms;
	for (;;) {
		const e = events.slice(from).find(f);
		if (e) return e;
		if (Date.now() > end) throw new Error(`no ${what} within ${ms} ms`);
		await sleep(25);
	}
};
const valueUpdated = (cc, property, value, propertyKey) => (e) =>
	e.event === "value updated" && e.nodeId === NODE && e.args.commandClass === cc && e.args.property === property
	&& (propertyKey === undefined || e.args.propertyKey === propertyKey) && e.args.newValue === value;
const notification = (ev) => (e) => e.event === "notification" && e.nodeId === NODE && e.ccId === 113 && e.args.event === ev;
const setMode = (value) => send("node.set_value", { nodeId: NODE, valueId: { commandClass: 98, endpoint: 0, property: "targetMode" }, value });
const getValue = async (commandClass, property) =>
	(await send("node.get_value", { nodeId: NODE, valueId: { commandClass, endpoint: 0, property } })).result?.value;
const userCode = (methodName, args) => send("endpoint.invoke_cc_api", { nodeId: NODE, endpoint: 0, commandClass: 99, methodName, args });
/** Supervision status of an invoke_cc_api / set_value result: 255 success, 2 fail. */
const status = (m) => m.result?.response?.status ?? m.result?.result?.status;

let failed = 0;
// ONLY=name[,name] runs just those scenarios (the inclusion alone prepares a stack for another client).
const only = process.env.ONLY?.split(",");
const scenario = async (name, f) => {
	if (only && !only.includes(name)) return;
	try {
		const note = await f();
		console.log(`PASS ${name}${note ? ` (${note})` : ""}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${name}: ${e.message}`);
	}
};
const expect = (cond, why) => { if (!cond) throw new Error(why); };

await new Promise((r) => ws.once("open", r));
await send("set_api_schema", { schemaVersion: 47 });
await send("start_listening");

await scenario("s2_inclusion_with_dsk", async () => {
	const from = events.length;
	let how;
	if (side === "sim") {
		// Interactive: the classes are granted and the PIN typed when the driver asks.
		how = "interactive: grant + PIN";
		const r = await send("controller.begin_inclusion", { options: { strategy: 0 } });
		expect(r.success, JSON.stringify(r));
		await event("inclusion started", from, (e) => e.event === "inclusion started");
		await device.join();
		const grant = await event("grant prompt", from, (e) => e.event === "grant security classes");
		expect(grant.requested.securityClasses.includes(2), `requested ${JSON.stringify(grant.requested)}`);
		await send("controller.grant_security_classes", { inclusionGrant: { securityClasses: [2], clientSideAuth: false } });
		await event("DSK prompt", from, (e) => e.event === "validate dsk and enter pin");
		await send("controller.validate_dsk_and_enter_pin", { pin: await device.pin() });
	} else {
		// zwave-js's mock node cannot do the interactive flow; the DSK is given up front.
		how = "DSK given up front";
		const prepared = await http(`include ${NODE} s2`);
		const r = await send("controller.begin_inclusion", {
			options: { strategy: 4, provisioning: { dsk: prepared.state.inclusion.dsk, securityClasses: [2] } },
		});
		expect(r.success, JSON.stringify(r));
	}
	const added = await event("node added", from, (e) => e.event === "node added", 60000);
	NODE = added.node.nodeId;
	expect(added.result?.lowSecurity === false, `low security: ${JSON.stringify(added.result)}`);
	await event("node ready", from, (e) => e.source === "node" && e.nodeId === NODE && e.event === "ready", 90000);
	const st = (await send("node.get_state", { nodeId: NODE })).result.state;
	expect(st.highestSecurityClass === 2, `security class ${st.highestSecurityClass}`);
	expect(st.isFrequentListening, "not a FLiRS node");
	return `${how}; node ${NODE}, S2 Access Control`;
});

await scenario("unlock", async () => {
	if ((await getValue(98, "currentMode")) === 0) { await setMode(255); await sleep(500); }
	const from = events.length;
	const r = await setMode(0);
	expect(r.success && status(r) === 255, JSON.stringify(r));
	await event("currentMode 0", from, valueUpdated(98, "currentMode", 0));
});
await scenario("lock", async () => {
	const from = events.length;
	const r = await setMode(255);
	expect(r.success && status(r) === 255, JSON.stringify(r));
	await event("currentMode 255", from, valueUpdated(98, "currentMode", 255));
});
await scenario("set_code", async () => {
	const r = await userCode("set", [1, 1, CODE_A]);
	expect(r.success && status(r) === 255, JSON.stringify(r));
	const g = await userCode("get", [1]);
	expect(g.result?.response?.userIdStatus === 1, JSON.stringify(g));
});
await scenario("duplicate_code", async () => {
	if (side === "mock") await http(`@${NODE} dupes reject`);
	const r = await userCode("set", [2, 1, CODE_A]);
	expect(r.success && status(r) === 2, `expected Supervision Fail, got ${JSON.stringify(r)}`);
});
await scenario("keypad_unlock_with_slot", async () => {
	await setMode(255); await sleep(300);
	const from = events.length;
	await device.keypad(1, CODE_A);
	const e = await event("keypad unlock notification", from, notification(6));
	expect(e.args.parameters?.userId === 1, `parameters ${JSON.stringify(e.args.parameters)}`);
	await event("currentMode 0", from, valueUpdated(98, "currentMode", 0));
	return "user id 1";
});
await scenario("manual_lock", async () => {
	const from = events.length;
	await device.turn(true);
	await event("manual lock notification", from, notification(1));
	await event("currentMode 255", from, valueUpdated(98, "currentMode", 255));
});
await scenario("clear_code", async () => {
	const r = await userCode("clear", [1]);
	expect(r.success && status(r) === 255, JSON.stringify(r));
	const g = await userCode("get", [1]);
	expect(g.result?.response?.userIdStatus === 0, JSON.stringify(g));
});
await scenario("clear_all_codes", async () => {
	let r = await userCode("set", [3, 1, CODE_B]);
	expect(r.success && status(r) === 255, JSON.stringify(r));
	r = await userCode("clear", [0]);
	expect(r.success && status(r) === 255, JSON.stringify(r));
	const g = await userCode("get", [3]);
	expect(g.result?.response?.userIdStatus === 0, JSON.stringify(g));
});
await scenario("jam", async () => {
	const from = events.length;
	await device.jam(true);
	let note = "notification only";
	if (side === "sim") {
		// The bolt is blocked: the command is failed by the lock itself.
		const r = await setMode(0);
		expect(status(r) === 2, `expected Supervision Fail, got ${JSON.stringify(r)}`);
		note = "the unlock command failed, Supervision Fail";
	}
	await event("lock state 11 (jammed)", from, valueUpdated(113, "Access Control", 11, "Lock state"));
	await device.jam(false);
	return note;
});
await scenario("battery_report", async () => {
	const from = events.length;
	await device.battery(15);
	await event("battery level 15", from, valueUpdated(128, "level", 15));
});
await scenario("node_dead", async () => {
	const from = events.length;
	await device.power(false);
	const r = await setMode(255);
	expect(!r.success, `expected a failure, got ${JSON.stringify(r)}`);
	await event("dead", from, (e) => e.source === "node" && e.nodeId === NODE && e.event === "dead", 30000);
	return r.zwaveErrorCodeName;
});
await scenario("node_alive", async () => {
	const from = events.length;
	await device.power(true);
	const r = await send("node.ping", { nodeId: NODE });
	expect(r.result?.responded === true, JSON.stringify(r));
	await event("alive", from, (e) => e.source === "node" && e.nodeId === NODE && e.event === "alive");
});

ws.close();
if (fifo !== undefined) fs.closeSync(fifo);
console.log(`NODE ${NODE}`);
process.exit(failed ? 1 : 0);
