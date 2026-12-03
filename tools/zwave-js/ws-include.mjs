#!/usr/bin/env node
// S2 inclusion of a second mock lock (node 3) through zwave-server, answering the
// "grant security classes" and "validate dsk and enter pin" callbacks.
// Needs the stack started with MOCK_S2=1.
//
//   node ws-include.mjs <wsPort> <controlPort> [nodeId=3] [s2|s2-interactive|none]
import WebSocket from "ws";

const [wsPort, ctlPort, nodeId = "3", mode = "s2"] = process.argv.slice(2);
if (!wsPort || !ctlPort) {
	console.error("usage: node ws-include.mjs <wsPort> <controlPort> [nodeId] [s2|none]");
	process.exit(2);
}
const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
const pending = new Map();
let n = 1;
const out = (tag, obj) => console.log(`${tag} ${JSON.stringify(obj)}`);
const send = (command, args = {}) => {
	const messageId = `i${n++}`;
	out(">>", { messageId, command, ...args });
	return new Promise((resolve) => {
		pending.set(messageId, resolve);
		ws.send(JSON.stringify({ messageId, command, ...args }));
	});
};
const ctl = async (line) => (await fetch(`http://127.0.0.1:${ctlPort}/`, { method: "POST", body: line })).json();

let done;
const finished = new Promise((r) => (done = r));
ws.on("message", async (data) => {
	const msg = JSON.parse(data.toString());
	if (msg.type === "result") {
		if (msg.result?.state?.nodes) {
			msg.result = { state: { nodes: msg.result.state.nodes.map((n) => ({ nodeId: n.nodeId, status: n.status, ready: n.ready, interviewStage: n.interviewStage, isSecure: n.isSecure, highestSecurityClass: n.highestSecurityClass })) } };
		}
		out("<<", msg);
		pending.get(msg.messageId)?.(msg);
		return;
	}
	if (msg.type !== "event") return out("<<", msg);
	const e = msg.event;
	if (e.event === "statistics updated" || e.event === "value added" || e.event === "metadata updated" || e.event === "value updated") return;
	if (e.event === "node added" || e.event === "node found") {
		out("  EVENT", { ...e, node: e.node ? { nodeId: e.node.nodeId, status: e.node.status, "…": "state omitted" } : undefined });
	} else {
		out("  EVENT", e);
	}
	if (e.source === "controller" && e.event === "grant security classes") {
		// grant exactly what the node asked for
		await send("controller.grant_security_classes", { inclusionGrant: e.requested });
	} else if (e.source === "controller" && e.event === "validate dsk and enter pin") {
		// the driver shows the DSK without its first 5 digits; the PIN comes from the device label (here: the mock)
		const { state } = await ctl("state");
		out("  mock says", state.inclusion);
		await send("controller.validate_dsk_and_enter_pin", { pin: state.inclusion.pin });
	} else if (e.source === "node" && e.nodeId === Number(nodeId) && (e.event === "ready" || e.event === "interview failed")) {
		done();
	}
});

await new Promise((r) => ws.once("open", r));
await send("set_api_schema", { schemaVersion: 47 });
await send("start_listening");
const prepared = await ctl(`include ${nodeId} ${mode === "none" ? "none" : "s2"}`);
out("CTL", prepared);
// InclusionStrategy: 0 = Default, 2 = Insecure, 4 = Security_S2
if (mode === "none") {
	await send("controller.begin_inclusion", { options: { strategy: 2 } });
} else if (mode === "s2-interactive") {
	// Goes through the grant / PIN callbacks. Against mock-server this FAILS: the mock node sends its
	// KEX Set (echo) once, right after the public keys are exchanged, i.e. before the PIN is entered, and
	// never repeats it (real nodes repeat it every 10 s).
	await send("controller.begin_inclusion", { options: { strategy: 0 } });
} else {
	// Provisioning known up front: no callbacks, the driver takes the PIN from the DSK.
	await send("controller.begin_inclusion", {
		options: { strategy: 4, provisioning: { dsk: prepared.state.inclusion.dsk, securityClasses: [2] } },
	});
}
await Promise.race([finished, new Promise((r) => setTimeout(r, 90000))]);
const st = await new Promise((resolve) => {
	const messageId = "final";
	pending.set(messageId, resolve);
	ws.send(JSON.stringify({ messageId, command: "start_listening" }));
});
ws.close();
