#!/usr/bin/env node
// Drives zwave-server over WebSocket and the mock lock over its control port; prints every
// command, its result and all events as JSON lines.
//
//   node ws-demo.mjs <wsPort> <controlPort> [scenario]
//   scenarios: basic (default) | dupes | dead | all
import WebSocket from "ws";

const [wsPort, ctlPort, scenario = "basic"] = process.argv.slice(2);
if (!wsPort || !ctlPort) {
	console.error("usage: node ws-demo.mjs <wsPort> <controlPort> [basic|dupes|dead|all]");
	process.exit(2);
}
const NODE = 2;
const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
const pending = new Map();
let nextId = 1;
let onEvent = () => {};
const out = (tag, obj) => console.log(`${tag} ${JSON.stringify(obj)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Shorten the huge start_listening state for printing */
function summarize(result) {
	if (!result?.state) return result;
	const s = result.state;
	return {
		state: {
			driver: s.driver,
			controller: { homeId: s.controller.homeId, ownNodeId: s.controller.ownNodeId, sdkVersion: s.controller.sdkVersion, type: s.controller.type },
			nodes: s.nodes.map((n) => ({
				nodeId: n.nodeId, status: n.status, ready: n.ready, interviewStage: n.interviewStage,
				isListening: n.isListening, isFrequentListening: n.isFrequentListening, isSecure: n.isSecure, highestSecurityClass: n.highestSecurityClass,
				deviceClass: n.deviceClass, manufacturerId: n.manufacturerId,
				commandClasses: n.endpoints?.[0]?.commandClasses?.map((c) => `${c.name}(${c.id}) v${c.version}${c.isSecure ? " secure" : ""}`),
				values: `(${Object.keys(n.values ?? {}).length} values)`,
			})),
		},
	};
}

ws.on("message", (data) => {
	const msg = JSON.parse(data.toString());
	if (msg.type === "result") {
		pending.get(msg.messageId)?.(msg);
		pending.delete(msg.messageId);
	} else if (msg.type === "event") {
		// statistics events fire on every frame; set VERBOSE=1 to see them
		if (msg.event.event !== "statistics updated" || process.env.VERBOSE) out("  EVENT", msg.event);
		onEvent(msg.event);
	} else {
		out("<<", msg);
	}
});

function send(command, args = {}, { print = true } = {}) {
	const messageId = `m${nextId++}`;
	const req = { messageId, command, ...args };
	if (print) out(">>", req);
	return new Promise((resolve) => {
		pending.set(messageId, (msg) => {
			if (print) out("<<", msg.success ? { ...msg, result: summarize(msg.result) } : msg);
			resolve(msg);
		});
		ws.send(JSON.stringify(req));
	});
}
async function ctl(line) {
	const res = await fetch(`http://127.0.0.1:${ctlPort}/`, { method: "POST", body: line });
	out(`CTL "${line}"`, await res.json());
}
function waitForEvent(pred, ms = 15000) {
	return new Promise((resolve) => {
		const t = setTimeout(() => { onEvent = () => {}; resolve(undefined); }, ms);
		onEvent = (e) => { if (pred(e)) { clearTimeout(t); onEvent = () => {}; resolve(e); } };
	});
}
const userCode = (method, args) => send("endpoint.invoke_cc_api", { nodeId: NODE, endpoint: 0, commandClass: 99, methodName: method, args });
const getValue = (commandClass, property, propertyKey) =>
	send("node.get_value", { nodeId: NODE, valueId: { commandClass, endpoint: 0, property, ...(propertyKey != undefined ? { propertyKey } : {}) } });
const step = (s) => console.log(`\n### ${s}`);

await new Promise((r) => ws.once("open", r));
await sleep(100); // the server greets with {"type":"version",...}
step("handshake");
await send("set_api_schema", { schemaVersion: 47 });
const listening = await send("start_listening");
let node = listening.result.state.nodes.find((n) => n.nodeId === NODE);
if (!node?.ready) {
	step("waiting for node 2 to become ready");
	await waitForEvent((e) => e.source === "node" && e.nodeId === NODE && e.event === "ready", 60000);
}
await send("node.get_state", { nodeId: NODE }, { print: false }).then((m) => out("node 2", summarize({ state: { driver: undefined, controller: {}, nodes: [m.result.state] } }).state.nodes[0]));

if (scenario === "basic" || scenario === "all") {
	step("lock: node.set_value CC 98 targetMode = 255");
	await send("node.set_value", { nodeId: NODE, valueId: { commandClass: 98, endpoint: 0, property: "targetMode" }, value: 255 });
	await sleep(1500);
	await getValue(98, "currentMode");

	step('set code: endpoint.invoke_cc_api CC 99 set [1, 1, "1234"]');
	await userCode("set", [1, 1, "1234"]);
	await sleep(500);
	step('same code in another slot: set [2, 1, "1234"] (built-in mock accepts duplicates)');
	await userCode("set", [2, 1, "1234"]);
	await sleep(500);
	step("read back: get [2]");
	await userCode("get", [2]);
	step("clear slot 1: clear [1]");
	await userCode("clear", [1]);
	await sleep(500);
	step("clear all: clear [0]");
	await userCode("clear", [0]);
	await sleep(500);
	await getValue(99, "userIdStatus", 2);

	step('unsolicited: keypad unlock by user 2 (control "keypad 2")');
	await userCode("set", [2, 1, "4321"]);
	await sleep(300);
	await ctl("keypad 2");
	await sleep(1500);
	await getValue(98, "currentMode");
	step('unsolicited: keypad unlock, parameter = User Code Report (control "keypad 2 ucr")');
	await ctl("keypad 2 ucr");
	await sleep(1000);
	step('unsolicited: manual lock / jam (control "manual lock", "jam")');
	await ctl("manual lock");
	await sleep(1000);
	await ctl("jam");
	await sleep(1000);
	step('unsolicited: battery report (control "battery 42", "battery low")');
	await ctl("battery 42");
	await sleep(800);
	await ctl("battery low");
	await sleep(800);
}

if (scenario === "dupes" || scenario === "all") {
	step('duplicate rejection ON (control "dupes reject"): set [3,1,"7777"] then set [4,1,"7777"]');
	await ctl("dupes reject");
	await userCode("set", [3, 1, "7777"]);
	await sleep(300);
	await userCode("set", [4, 1, "7777"]);
	await sleep(1000);
	await getValue(99, "userIdStatus", 4);
	await ctl("dupes allow");
}

if (scenario === "dead" || scenario === "all") {
	step('dead node (control "dead"): lock command');
	await ctl("dead");
	const t0 = Date.now();
	await send("node.set_value", { nodeId: NODE, valueId: { commandClass: 98, endpoint: 0, property: "targetMode" }, value: 0 });
	console.log(`  (took ${Date.now() - t0} ms)`);
	await sleep(1000);
	step('alive again (control "alive"): node.ping');
	await ctl("alive");
	await send("node.ping", { nodeId: NODE });
	await sleep(1000);
}

ws.close();
