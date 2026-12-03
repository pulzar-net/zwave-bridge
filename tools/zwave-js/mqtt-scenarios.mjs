#!/usr/bin/env node
// The lock scenarios, driven through zwave-bridge's MQTT API (the Rust
// stack), against either device side:
//
//   node mqtt-scenarios.mjs sim  <mqttPort> <runDir>        the Rust simulator (stdin commands through <runDir>/in)
//   node mqtt-scenarios.mjs mock <mqttPort> <controlPort>   zwave-js's mock lock (mock-server with mock-lock.config.cjs, MOCK_S2=1)
//
// Prints `PASS name` or `FAIL name: why` per scenario and exits 1 on any FAIL.
// The codes are fake test codes.
import mqtt from "mqtt";
import fs from "node:fs";

const [side, mqttPort, where] = process.argv.slice(2);
if (!["sim", "mock"].includes(side) || !mqttPort || !where) {
	console.error("usage: node mqtt-scenarios.mjs sim|mock <mqttPort> <runDir|controlPort>");
	process.exit(2);
}
const CODE_A = "2468", CODE_B = "135790";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let NODE = 0;

const fifo = side === "sim" ? fs.openSync(`${where}/in`, "w") : undefined;
const simCmd = (line) => fs.writeSync(fifo, line + "\n");
const http = async (line) => (await fetch(`http://127.0.0.1:${where}/`, { method: "POST", body: line })).json();
const device = side === "sim"
	? {
		prepare: () => {},
		pin: () => /^lock\s+DSK (\d{5})/m.exec(fs.readFileSync(`${where}/sim.log`, "utf8"))[1],
		join: () => simCmd("press lock"),
		keypad: (slot, code) => simCmd(`keypad lock ${code}`),
		turn: (locked) => simCmd(`turn lock ${locked ? "lock" : "unlock"}`),
		jam: (on) => simCmd(`jam lock ${on ? "on" : "off"}`),
		battery: (pct) => simCmd(`battery lock ${pct}`),
		power: (on) => simCmd(`${on ? "on" : "off"} lock`),
		dupes: () => {},
	}
	: {
		prepare: () => http("include 3 s2"),
		pin: async () => (await http("state")).state.inclusion.pin,
		join: () => {},
		keypad: (slot) => http(`@${NODE} keypad ${slot}`),
		turn: (locked) => http(`@${NODE} manual ${locked ? "lock" : "unlock"}`),
		jam: (on) => (on ? http(`@${NODE} jam`) : undefined),
		battery: (pct) => http(`@${NODE} battery ${pct}`),
		power: (on) => http(`@${NODE} ${on ? "alive" : "dead"}`),
		dupes: () => http(`@${NODE} dupes reject`),
	};

const client = await mqtt.connectAsync(`mqtt://127.0.0.1:${mqttPort}`, { clientId: "lock-scenarios" });
const seen = [];
client.on("message", (topic, payload) => {
	const text = payload.toString();
	let json;
	try { json = JSON.parse(text); } catch { json = undefined; }
	seen.push({ topic, text, json });
});
await client.subscribeAsync("zwave/#", { qos: 1 });
/** The first message from index `from` on that `f` accepts, within `ms`. */
const message = async (what, from, f, ms = 20000) => {
	const end = Date.now() + ms;
	for (;;) {
		const m = seen.slice(from).find(f);
		if (m) return m;
		if (Date.now() > end) throw new Error(`no ${what} within ${ms} ms`);
		await sleep(25);
	}
};
let n = 1;
const request = async (name, body = {}, ms = 30000) => {
	const transaction = `t${n++}`;
	const from = seen.length;
	await client.publishAsync(`zwave/bridge/request/${name}`, JSON.stringify({ ...body, transaction }), { qos: 1 });
	return (await message(`${name} response`, from, (m) => m.topic === `zwave/bridge/response/${name}` && m.json?.transaction === transaction, ms)).json;
};
const bridgeEvent = (what, from, name, ms) => message(what, from, (m) => m.topic === "zwave/bridge/event" && m.json?.event === name, ms);
const value = (from, key, f, ms) => message(key, from, (m) => m.topic === `zwave/nodes/${NODE}/${key}` && f(m.json), ms);
const status = (from, text, ms) => message(`status ${text}`, from, (m) => m.topic === `zwave/nodes/${NODE}/status` && m.text === text, ms);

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
const ok = (r) => expect(r.ok === true, JSON.stringify(r));

await message("bridge online", 0, (m) => m.topic === "zwave/bridge/state" && m.text === "online", 30000);

await scenario("s2_inclusion_with_dsk", async () => {
	const from = seen.length;
	await device.prepare();
	const transaction = "include";
	await client.publishAsync("zwave/bridge/request/include", JSON.stringify({ transaction }), { qos: 1 });
	await bridgeEvent("inclusion started", from, "inclusion_started");
	await device.join();
	const grant = (await bridgeEvent("grant prompt", from, "grant_security_classes", 30000)).json;
	expect(grant.requested.includes("s2_access_control"), `requested ${JSON.stringify(grant.requested)}`);
	await client.publishAsync("zwave/bridge/request/grant", JSON.stringify({ classes: ["s2_access_control"] }), { qos: 1 });
	await bridgeEvent("DSK prompt", from, "validate_dsk", 30000);
	await client.publishAsync("zwave/bridge/request/validate_dsk", JSON.stringify({ pin: await device.pin() }), { qos: 1 });
	const r = (await message("include response", from, (m) => m.topic === "zwave/bridge/response/include", 60000)).json;
	ok(r);
	expect(JSON.stringify(r.security) === '["s2_access_control"]', `security ${JSON.stringify(r.security)}`);
	NODE = r.node;
	const rec = (await message("interview", from, (m) => m.topic === `zwave/nodes/${NODE}` && m.json?.stage === "complete", 90000)).json;
	expect(rec.protocol.flirs === true, "not a FLiRS node");
	expect(rec.endpoints["0"].ccs["98"]?.secure === true, "Door Lock is not secure");
	return `interactive: grant + PIN; node ${NODE}, S2 Access Control, ${rec.endpoints["0"].caps.user_codes} code slots`;
});

await scenario("unlock", async () => {
	const st = await request("refresh", { node: NODE });
	if (st.locked === false) ok(await request("lock", { node: NODE, locked: true }));
	const from = seen.length;
	const r = await request("lock", { node: NODE, locked: false });
	ok(r); expect(r.locked === false && r.mode === 0, JSON.stringify(r));
	await value(from, "door_lock/locked", (v) => v.value === false);
});
await scenario("lock", async () => {
	const from = seen.length;
	const r = await request("lock", { node: NODE, locked: true });
	ok(r); expect(r.locked === true && r.mode === 255, JSON.stringify(r));
	await value(from, "door_lock/locked", (v) => v.value === true);
});
await scenario("set_code", async () => {
	ok(await request("set_user_code", { node: NODE, slot: 1, code: CODE_A }));
	const r = await request("user_code", { node: NODE, slot: 1 });
	expect(r.status === "occupied", JSON.stringify(r));
});
await scenario("duplicate_code", async () => {
	await device.dupes();
	const r = await request("set_user_code", { node: NODE, slot: 2, code: CODE_A });
	expect(r.ok === false && r.error_kind === "rejected", `expected rejected, got ${JSON.stringify(r)}`);
});
await scenario("keypad_unlock_with_slot", async () => {
	const from = seen.length;
	await device.keypad(1, CODE_A);
	const v = (await value(from, "notification/access_control_event", (v) => v.value === 6)).json;
	expect(v.user_id === 1, `user_id ${v.user_id}`);
	return "user id 1";
});
await scenario("manual_lock", async () => {
	const from = seen.length;
	await device.turn(true);
	await value(from, "notification/access_control_event", (v) => v.value === 1);
});
await scenario("clear_code", async () => {
	ok(await request("clear_user_code", { node: NODE, slot: 1 }));
	const r = await request("user_code", { node: NODE, slot: 1 });
	expect(r.status === "available", JSON.stringify(r));
});
await scenario("clear_all_codes", async () => {
	ok(await request("set_user_code", { node: NODE, slot: 3, code: CODE_B }));
	ok(await request("clear_user_code", { node: NODE, slot: 0 }));
	const r = await request("user_code", { node: NODE, slot: 3 });
	expect(r.status === "available", JSON.stringify(r));
});
await scenario("jam", async () => {
	const from = seen.length;
	await device.jam(true);
	let note = "notification only";
	if (side === "sim") {
		const r = await request("lock", { node: NODE, locked: false });
		expect(r.ok === false && r.error_kind === "rejected", `expected rejected, got ${JSON.stringify(r)}`);
		note = "the unlock request is rejected";
	}
	await value(from, "notification/access_control_lock_state", (v) => v.value === 11);
	await device.jam(false);
	return note;
});
await scenario("battery_report", async () => {
	const from = seen.length;
	await device.battery(15);
	await value(from, "battery/level", (v) => v.value === 15);
});
await scenario("node_dead", async () => {
	const from = seen.length;
	await device.power(false);
	const r = await request("lock", { node: NODE, locked: true }, 120000);
	expect(r.ok === false && r.error_kind === "unreachable", `expected unreachable, got ${JSON.stringify(r)}`);
	await status(from, "dead", 30000);
});
await scenario("node_alive", async () => {
	const from = seen.length;
	await device.power(true);
	ok(await request("refresh", { node: NODE }));
	await status(from, "alive");
});
await scenario("no_code_on_any_topic", async () => {
	const leak = seen.find((m) => !m.topic.includes("/request/") && (m.text.includes(CODE_A) || m.text.includes(CODE_B) || m.text.includes("32343638")));
	expect(!leak, `a code on ${leak?.topic}`);
	return `${seen.length} messages checked`;
});

await client.endAsync();
if (fifo !== undefined) fs.closeSync(fifo);
console.log(`NODE ${NODE}`);
process.exit(failed ? 1 : 0);
