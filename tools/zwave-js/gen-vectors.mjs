#!/usr/bin/env node
// Golden vector generator: zwave-js is the ground truth for the Rust Z-Wave stack.
//
// Every vector is the FULL Command Class frame = [ccId, ccCommand, ...payload].
//
//  origin "serialize": the CC object was constructed with zwave-js's own CC class and
//                      serialized with `await cc.serialize(ctx)` (what the driver puts
//                      into SendData), then parsed back with `CommandClass.parse`.
//  origin "raw":       zwave-js cannot (or would not) emit this form itself; the bytes are
//                      hand-written and only PARSED by zwave-js. `fields` is zwave-js's
//                      reading. `invalid: true` means zwave-js rejects the frame (InvalidCC).
//
//  `input`  = the options the CC was built from (serialize vectors only)
//  `fields` = what zwave-js parsed back from the bytes (its own property names)
//
// Run: node gen-vectors.mjs [outfile]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as CC from "@zwave-js/cc";
import { CommandClass } from "@zwave-js/cc";
import { Duration } from "@zwave-js/core";
import { Bytes } from "@zwave-js/shared";

const here = dirname(fileURLToPath(import.meta.url));
const outFile = resolve(
	process.argv[2]
		?? resolve(here, "../../crates/zwave-cc/tests/fixtures/zwave_js_vectors.json"),
);
const require = createRequire(import.meta.url);
const pkgVersion = (name) =>
	JSON.parse(
		readFileSync(resolve(here, "node_modules", name, "package.json"), "utf8"),
	).version;

const NODE_ID = 2;

/** Minimal CCEncodingContext / CCParsingContext. `versions` = CC id -> version the "node" supports */
function makeCtx(versions = {}) {
	return {
		homeId: 0x7e570001,
		ownNodeId: 1,
		sourceNodeId: NODE_ID,
		frameType: "singlecast",
		getSupportedCCVersion: (cc) => versions[cc] ?? 0,
		getDeviceConfig: () => undefined,
		hasSecurityClass: () => false,
		getHighestSecurityClass: () => undefined,
		setSecurityClass: () => {},
		securityManager: undefined,
		securityManager2: undefined,
		securityManagerLR: undefined,
		logNode: () => {},
	};
}

const BASE_KEYS = new Set([
	"ccId",
	"ccCommand",
	"nodeId",
	"payload",
	"endpointIndex",
	"encapsulationFlags",
	"encapsulatingCC",
	"_frameType",
	"host",
]);
const hex = (u8) => Bytes.view(u8).toString("hex");
const isPrintable = (s) => /^[\x20-\x7e]*$/.test(s);

function plain(key, v) {
	if (v === undefined) return undefined;
	if (v instanceof Duration) return v.toJSON(); // {value, unit} | "unknown" | "default"
	if (v instanceof Uint8Array) {
		if (key === "userCode" || key === "adminCode") {
			const s = Buffer.from(v).toString("latin1");
			return isPrintable(s) ? s : { hex: hex(v) };
		}
		return hex(v); // eventParameters etc.
	}
	if (v instanceof CommandClass) return undefined; // handled by the caller
	if (Array.isArray(v)) return v.map((x) => plain(key, x));
	if (v && typeof v === "object") {
		const o = {};
		for (const [k, x] of Object.entries(v)) {
			const p = plain(k, x);
			if (p !== undefined) o[k] = p;
		}
		return o;
	}
	return v;
}

function fieldsOf(cc) {
	const o = {};
	for (const k of Object.keys(cc)) {
		if (BASE_KEYS.has(k)) continue;
		const p = plain(k, cc[k]);
		if (p !== undefined) o[k] = p;
	}
	return o;
}

const vectors = [];
const skipped = [];
const names = new Set();

async function readBack(bytes, ctx) {
	const parsed = await CommandClass.parse(bytes, ctx);
	if (parsed.constructor.name === "InvalidCC") {
		return { invalid: true, reason: String(parsed.reason ?? "") };
	}
	if (parsed.constructor === CommandClass) {
		throw new Error("zwave-js has no class for this command (parsed as generic CommandClass)");
	}
	const fields = fieldsOf(parsed);
	if (parsed instanceof CC.SupervisionCCGet) {
		const inner = parsed.encapsulated;
		const innerBytes = await inner.serialize(ctx);
		fields.encapsulated = {
			cc: inner.ccId,
			command: inner.ccCommand,
			class: inner.constructor.name,
			hex: hex(innerBytes),
			fields: fieldsOf(inner),
		};
	}
	if (parsed instanceof CC.NotificationCCReport) {
		// zwave-js interprets the event parameters in a second step (done in persistValues).
		// Record that reading too.
		const again = await CommandClass.parse(bytes, ctx);
		const logs = [];
		again.parseEventParameters({ ...ctx, logNode: (_n, msg) => logs.push(msg) });
		if (again.eventParameters !== undefined) {
			fields.eventParametersParsed = plain("eventParameters", again.eventParameters);
		}
		if (logs.length) fields.eventParametersParseLog = logs;
	}
	return { class: parsed.constructor.name, fields };
}

function push(name, ccId, command, version, origin, bytes, input, rb) {
	if (names.has(name)) throw new Error(`duplicate vector name ${name}`);
	names.add(name);
	const v = { name, cc: ccId, command };
	if (version != undefined) v.version = version;
	v.origin = origin;
	v.hex = hex(bytes);
	if (rb.class) v.class = rb.class;
	if (input !== undefined) v.input = input;
	if (rb.invalid) {
		v.invalid = true;
		v.reason = rb.reason;
		v.fields = null;
	} else {
		v.fields = rb.fields;
	}
	vectors.push(v);
}

/**
 * Build with zwave-js, serialize, parse back.
 * @param name vector name
 * @param Ctor CC class
 * @param opts constructor options (without nodeId)
 * @param o.version CC version of the simulated node (goes into the context and the vector)
 * @param o.versions extra CC versions for the context
 */
async function gen(name, Ctor, opts = {}, o = {}) {
	try {
		const ccIdProbe = new Ctor({ nodeId: NODE_ID, ...opts });
		const versions = { ...(o.versions ?? {}) };
		if (o.version != undefined) versions[ccIdProbe.ccId] = o.version;
		const ctx = makeCtx(versions);
		const bytes = await ccIdProbe.serialize(ctx);
		const rb = await readBack(bytes, ctx);
		let input = plain("", opts);
		if (opts.encapsulated instanceof CommandClass) {
			input = { ...input, encapsulated: opts.encapsulated.constructor.name };
		}
		push(name, bytes[0], bytes[1], o.version, "serialize", bytes, input, rb);
	} catch (e) {
		skipped.push({ name, reason: e?.message ?? String(e) });
	}
}

/** Hand-written bytes that zwave-js only parses */
async function raw(name, hexStr, o = {}) {
	try {
		const bytes = Bytes.from(hexStr.replaceAll(" ", ""), "hex");
		const versions = { ...(o.versions ?? {}) };
		if (o.version != undefined) versions[bytes[0]] = o.version;
		const rb = await readBack(bytes, makeCtx(versions));
		push(name, bytes[0], bytes[1], o.version, "raw", bytes, undefined, rb);
	} catch (e) {
		skipped.push({ name, reason: e?.message ?? String(e) });
	}
}

const T = true, F = false;
const sec = (n) => new Duration(n, "seconds");
const min = (n) => new Duration(n, "minutes");
const ascii = (s) => Buffer.from(s, "ascii").toString("hex");

// ───────────────────────── Door Lock CC (0x62) ─────────────────────────
{
	const { DoorLockMode, DoorLockOperationType } = CC;
	for (
		const [n, mode] of [
			["unsecured", DoorLockMode.Unsecured], // 0x00
			["unsecured_with_timeout", DoorLockMode.UnsecuredWithTimeout], // 0x01
			["inside_unsecured", DoorLockMode.InsideUnsecured], // 0x10
			["inside_unsecured_with_timeout", DoorLockMode.InsideUnsecuredWithTimeout], // 0x11
			["outside_unsecured", DoorLockMode.OutsideUnsecured], // 0x20
			["outside_unsecured_with_timeout", DoorLockMode.OutsideUnsecuredWithTimeout], // 0x21
			["unknown", DoorLockMode.Unknown], // 0xfe
			["secured", DoorLockMode.Secured], // 0xff
		]
	) {
		await gen(`door_lock.operation_set/${n}`, CC.DoorLockCCOperationSet, { mode });
	}
	await gen("door_lock.operation_get/basic", CC.DoorLockCCOperationGet);

	const all = [T, T, T, T], none = [F, F, F, F];
	// v1..v2 form: no targetMode / duration
	await gen("door_lock.operation_report/v1_secured_all_closed", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Secured,
		outsideHandlesCanOpenDoor: none,
		insideHandlesCanOpenDoor: all,
		doorStatus: "closed",
		boltStatus: "locked",
		latchStatus: "closed",
	}, { version: 1 });
	await gen("door_lock.operation_report/v1_unsecured_door_open", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Unsecured,
		outsideHandlesCanOpenDoor: all,
		insideHandlesCanOpenDoor: all,
		doorStatus: "open",
		boltStatus: "unlocked",
		latchStatus: "open",
	}, { version: 1 });
	await gen("door_lock.operation_report/v1_no_condition_fields", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Secured,
		outsideHandlesCanOpenDoor: none,
		insideHandlesCanOpenDoor: none,
	}, { version: 1 });
	await gen("door_lock.operation_report/v2_timeout_90s", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.UnsecuredWithTimeout,
		outsideHandlesCanOpenDoor: [T, F, F, F],
		insideHandlesCanOpenDoor: [T, T, F, F],
		doorStatus: "closed",
		boltStatus: "unlocked",
		latchStatus: "closed",
		lockTimeout: 90,
	}, { version: 2 });
	await gen("door_lock.operation_report/v2_timeout_max_15239s", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.InsideUnsecuredWithTimeout,
		outsideHandlesCanOpenDoor: [F, T, F, T],
		insideHandlesCanOpenDoor: [T, F, T, F],
		doorStatus: "closed",
		boltStatus: "locked",
		latchStatus: "open",
		lockTimeout: 253 * 60 + 59,
	}, { version: 2 });
	await gen("door_lock.operation_report/v2_handle_bits_each", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.OutsideUnsecured,
		outsideHandlesCanOpenDoor: [F, F, F, T],
		insideHandlesCanOpenDoor: [F, F, T, F],
		doorStatus: "open",
		boltStatus: "locked",
		latchStatus: "closed",
	}, { version: 2 });
	// v3+ form: targetMode + duration
	await gen("door_lock.operation_report/v3_secured_done", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Secured,
		outsideHandlesCanOpenDoor: none,
		insideHandlesCanOpenDoor: all,
		doorStatus: "closed",
		boltStatus: "locked",
		latchStatus: "closed",
		targetMode: DoorLockMode.Secured,
		duration: sec(0),
	}, { version: 3 });
	await gen("door_lock.operation_report/v3_locking_in_progress_5s", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Unsecured,
		outsideHandlesCanOpenDoor: all,
		insideHandlesCanOpenDoor: all,
		doorStatus: "closed",
		boltStatus: "unlocked",
		latchStatus: "closed",
		targetMode: DoorLockMode.Secured,
		duration: sec(5),
	}, { version: 3 });
	await gen("door_lock.operation_report/v3_duration_minutes", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Secured,
		outsideHandlesCanOpenDoor: none,
		insideHandlesCanOpenDoor: none,
		doorStatus: "closed",
		boltStatus: "locked",
		latchStatus: "closed",
		targetMode: DoorLockMode.Unsecured,
		duration: min(2),
	}, { version: 3 });
	await gen("door_lock.operation_report/v3_duration_unknown", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Unknown,
		outsideHandlesCanOpenDoor: none,
		insideHandlesCanOpenDoor: none,
		doorStatus: "open",
		boltStatus: "unlocked",
		latchStatus: "open",
		targetMode: DoorLockMode.Secured,
		duration: Duration.unknown(),
	}, { version: 3 });
	await gen("door_lock.operation_report/v3_target_without_duration", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.Secured,
		outsideHandlesCanOpenDoor: none,
		insideHandlesCanOpenDoor: none,
		targetMode: DoorLockMode.Secured,
	}, { version: 3 });
	await gen("door_lock.operation_report/v4_timeout_and_target", CC.DoorLockCCOperationReport, {
		currentMode: DoorLockMode.UnsecuredWithTimeout,
		outsideHandlesCanOpenDoor: all,
		insideHandlesCanOpenDoor: all,
		doorStatus: "closed",
		boltStatus: "unlocked",
		latchStatus: "closed",
		lockTimeout: 30,
		targetMode: DoorLockMode.UnsecuredWithTimeout,
		duration: sec(0),
	}, { version: 4 });
	// Odd forms zwave-js only reads
	await raw("door_lock.operation_report/raw_v1_timeout_bytes_00", "6203 ff 00 00 00 00", { version: 1 });
	await raw("door_lock.operation_report/raw_v1_timeout_invalid_seconds", "6203 00 f0 07 01 3c", { version: 1 });
	await raw("door_lock.operation_report/raw_v3_duration_reserved_ff", "6203 ff 10 02 fe fe ff ff", { version: 3 });
	await raw("door_lock.operation_report/raw_v3_six_bytes_target_dropped", "6203 ff 10 02 fe fe 00", { version: 3 });
	await raw("door_lock.operation_report/raw_trailing_bytes", "6203 ff 00 00 fe fe ff 00 aa bb", { version: 4 });
	await raw("door_lock.operation_report/raw_too_short", "6203 ff 00 00 fe", { version: 1 });

	// Configuration Set: zwave-js ALWAYS emits the 9-byte v4 layout
	await gen("door_lock.configuration_set/constant", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: all,
		insideHandlesCanOpenDoorConfiguration: all,
	}, { version: 1 });
	await gen("door_lock.configuration_set/timed_90s", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Timed,
		lockTimeoutConfiguration: 90,
		outsideHandlesCanOpenDoorConfiguration: [T, F, F, F],
		insideHandlesCanOpenDoorConfiguration: [T, T, F, F],
	}, { version: 1 });
	await gen("door_lock.configuration_set/timed_max", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Timed,
		lockTimeoutConfiguration: 253 * 60 + 59,
		outsideHandlesCanOpenDoorConfiguration: none,
		insideHandlesCanOpenDoorConfiguration: none,
	}, { version: 2 });
	await gen("door_lock.configuration_set/v4_constant_auto_relock", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: all,
		insideHandlesCanOpenDoorConfiguration: all,
		autoRelockTime: 30,
		holdAndReleaseTime: 0,
		twistAssist: false,
		blockToBlock: false,
	}, { version: 4 });
	await gen("door_lock.configuration_set/v4_timed_all_features", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Timed,
		lockTimeoutConfiguration: 125,
		outsideHandlesCanOpenDoorConfiguration: [T, F, T, F],
		insideHandlesCanOpenDoorConfiguration: [F, T, F, T],
		autoRelockTime: 600,
		holdAndReleaseTime: 0xfffe,
		twistAssist: true,
		blockToBlock: true,
	}, { version: 4 });
	await gen("door_lock.configuration_set/v4_twist_assist_only", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: all,
		insideHandlesCanOpenDoorConfiguration: all,
		twistAssist: true,
	}, { version: 4 });
	await gen("door_lock.configuration_set/v4_block_to_block_only", CC.DoorLockCCConfigurationSet, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: all,
		insideHandlesCanOpenDoorConfiguration: all,
		blockToBlock: true,
	}, { version: 4 });
	await raw("door_lock.configuration_set/raw_v1_4_bytes_constant", "6204 01 ff fe fe", { version: 1 });
	await raw("door_lock.configuration_set/raw_v1_4_bytes_timed", "6204 02 11 01 1e", { version: 1 });

	await gen("door_lock.configuration_get/basic", CC.DoorLockCCConfigurationGet);

	await gen("door_lock.configuration_report/v1_constant", CC.DoorLockCCConfigurationReport, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: all,
		insideHandlesCanOpenDoorConfiguration: all,
	}, { version: 1 });
	await gen("door_lock.configuration_report/v1_timed_90s", CC.DoorLockCCConfigurationReport, {
		operationType: DoorLockOperationType.Timed,
		lockTimeoutConfiguration: 90,
		outsideHandlesCanOpenDoorConfiguration: [T, F, F, F],
		insideHandlesCanOpenDoorConfiguration: [T, T, F, F],
	}, { version: 1 });
	await gen("door_lock.configuration_report/v4_constant", CC.DoorLockCCConfigurationReport, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: all,
		insideHandlesCanOpenDoorConfiguration: all,
		autoRelockTime: 0,
		holdAndReleaseTime: 0,
		twistAssist: false,
		blockToBlock: false,
	}, { version: 4 });
	await gen("door_lock.configuration_report/v4_timed_all_features", CC.DoorLockCCConfigurationReport, {
		operationType: DoorLockOperationType.Timed,
		lockTimeoutConfiguration: 3601,
		outsideHandlesCanOpenDoorConfiguration: [F, F, F, T],
		insideHandlesCanOpenDoorConfiguration: [T, F, F, F],
		autoRelockTime: 0x1234,
		holdAndReleaseTime: 0x00ff,
		twistAssist: true,
		blockToBlock: true,
	}, { version: 4 });
	await gen("door_lock.configuration_report/v4_auto_relock_only", CC.DoorLockCCConfigurationReport, {
		operationType: DoorLockOperationType.Constant,
		outsideHandlesCanOpenDoorConfiguration: none,
		insideHandlesCanOpenDoorConfiguration: all,
		autoRelockTime: 60,
	}, { version: 4 });
	await raw("door_lock.configuration_report/raw_constant_with_timeout_bytes", "6206 01 ff 01 1e", { version: 1 });
	await raw("door_lock.configuration_report/raw_timed_invalid_timeout", "6206 02 ff fe fe", { version: 1 });
	await raw("door_lock.configuration_report/raw_too_short", "6206 01 ff fe", { version: 1 });

	await gen("door_lock.capabilities_get/basic", CC.DoorLockCCCapabilitiesGet, {}, { version: 4 });
	await gen("door_lock.capabilities_report/v4_minimal", CC.DoorLockCCCapabilitiesReport, {
		supportedOperationTypes: [DoorLockOperationType.Constant],
		supportedDoorLockModes: [DoorLockMode.Unsecured, DoorLockMode.Secured],
		supportedOutsideHandles: none,
		supportedInsideHandles: none,
		doorSupported: false,
		boltSupported: true,
		latchSupported: false,
		blockToBlockSupported: false,
		twistAssistSupported: false,
		holdAndReleaseSupported: false,
		autoRelockSupported: false,
	}, { version: 4 });
	await gen("door_lock.capabilities_report/v4_everything", CC.DoorLockCCCapabilitiesReport, {
		supportedOperationTypes: [DoorLockOperationType.Constant, DoorLockOperationType.Timed],
		supportedDoorLockModes: [
			DoorLockMode.Unsecured,
			DoorLockMode.UnsecuredWithTimeout,
			DoorLockMode.InsideUnsecured,
			DoorLockMode.InsideUnsecuredWithTimeout,
			DoorLockMode.OutsideUnsecured,
			DoorLockMode.OutsideUnsecuredWithTimeout,
			DoorLockMode.Secured,
		],
		supportedOutsideHandles: all,
		supportedInsideHandles: all,
		doorSupported: true,
		boltSupported: true,
		latchSupported: true,
		blockToBlockSupported: true,
		twistAssistSupported: true,
		holdAndReleaseSupported: true,
		autoRelockSupported: true,
	}, { version: 4 });
	await gen("door_lock.capabilities_report/v4_typical_deadbolt", CC.DoorLockCCCapabilitiesReport, {
		supportedOperationTypes: [DoorLockOperationType.Constant, DoorLockOperationType.Timed],
		supportedDoorLockModes: [DoorLockMode.Unsecured, DoorLockMode.UnsecuredWithTimeout, DoorLockMode.Secured],
		supportedOutsideHandles: [T, F, F, F],
		supportedInsideHandles: [T, F, F, F],
		doorSupported: false,
		boltSupported: true,
		latchSupported: true,
		blockToBlockSupported: false,
		twistAssistSupported: false,
		holdAndReleaseSupported: false,
		autoRelockSupported: true,
	}, { version: 4 });
	await raw("door_lock.capabilities_report/raw_two_byte_operation_mask", "6208 02 06 00 02 00 ff 11 02 08", { version: 4 });
}

// ───────────────────────── User Code CC (0x63) ─────────────────────────
{
	const { UserIDStatus, KeypadMode } = CC;
	// v1 Set
	await gen("user_code.set/v1_occupied_4_digits", CC.UserCodeCCSet, { userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }, { version: 1 });
	await gen("user_code.set/v1_occupied_6_digits", CC.UserCodeCCSet, { userId: 5, userIdStatus: UserIDStatus.Enabled, userCode: "123456" }, { version: 1 });
	await gen("user_code.set/v1_occupied_10_digits", CC.UserCodeCCSet, { userId: 20, userIdStatus: UserIDStatus.Enabled, userCode: "0123456789" }, { version: 1 });
	await gen("user_code.set/v1_occupied_user_255", CC.UserCodeCCSet, { userId: 255, userIdStatus: UserIDStatus.Enabled, userCode: "9999" }, { version: 1 });
	await gen("user_code.set/v1_disabled", CC.UserCodeCCSet, { userId: 3, userIdStatus: UserIDStatus.Disabled, userCode: "4321" }, { version: 1 });
	await gen("user_code.set/v1_code_as_bytes", CC.UserCodeCCSet, { userId: 2, userIdStatus: UserIDStatus.Enabled, userCode: Bytes.from("31323334", "hex") }, { version: 1 });
	// exactly what the v1 `clear(userId)` / `clear()` API builds
	await gen("user_code.set/v1_clear_one", CC.UserCodeCCSet, { userId: 7, userIdStatus: UserIDStatus.Available }, { version: 1 });
	await gen("user_code.set/v1_clear_all", CC.UserCodeCCSet, { userId: 0, userIdStatus: UserIDStatus.Available }, { version: 1 });
	// what zwave-js refuses to build
	await gen("user_code.set/v1_code_too_short", CC.UserCodeCCSet, { userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "123" }, { version: 1 });
	await gen("user_code.set/v1_code_too_long", CC.UserCodeCCSet, { userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "12345678901" }, { version: 1 });
	await gen("user_code.set/v1_user_0_occupied", CC.UserCodeCCSet, { userId: 0, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }, { version: 1 });
	await raw("user_code.set/raw_available_without_code", "6301 07 00", { version: 1 });
	await raw("user_code.set/raw_status_not_available", "6301 07 fe 31 32 33 34", { version: 1 });

	await gen("user_code.get/user_1", CC.UserCodeCCGet, { userId: 1 }, { version: 1 });
	await gen("user_code.get/user_255", CC.UserCodeCCGet, { userId: 255 }, { version: 1 });

	await gen("user_code.report/occupied_4_digits", CC.UserCodeCCReport, { userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }, { version: 1 });
	await gen("user_code.report/occupied_10_digits", CC.UserCodeCCReport, { userId: 20, userIdStatus: UserIDStatus.Enabled, userCode: "0123456789" }, { version: 1 });
	await gen("user_code.report/disabled", CC.UserCodeCCReport, { userId: 3, userIdStatus: UserIDStatus.Disabled, userCode: "4321" }, { version: 1 });
	await gen("user_code.report/available_no_code", CC.UserCodeCCReport, { userId: 4, userIdStatus: UserIDStatus.Available }, { version: 1 });
	await gen("user_code.report/status_not_available_no_code", CC.UserCodeCCReport, { userId: 99, userIdStatus: UserIDStatus.StatusNotAvailable }, { version: 1 });
	await gen("user_code.report/v2_messaging", CC.UserCodeCCReport, { userId: 6, userIdStatus: UserIDStatus.Messaging, userCode: "2468" }, { version: 2 });
	await gen("user_code.report/v2_passage_mode", CC.UserCodeCCReport, { userId: 6, userIdStatus: UserIDStatus.PassageMode, userCode: "1357" }, { version: 2 });
	await raw("user_code.report/raw_available_zero_code", "6303 04 00 00 00 00 00", { version: 1 });
	await raw("user_code.report/raw_available_zero_code_10", "6303 04 00 00 00 00 00 00 00 00 00 00 00", { version: 1 });
	await raw("user_code.report/raw_occupied_zero_padded", `6303 01 01 ${ascii("1234")} 00 00 00 00 00 00`, { version: 1 });
	await raw("user_code.report/raw_occupied_space_padded", `6303 01 01 ${ascii("1234  ")}`, { version: 1 });
	await raw("user_code.report/raw_occupied_crlf_padded", `6303 01 01 ${ascii("1234")} 0d 0a`, { version: 1 });
	await raw("user_code.report/raw_occupied_non_ascii", "6303 01 01 01 02 03 04", { version: 1 });
	await raw("user_code.report/raw_occupied_hidden_asterisks", `6303 01 01 ${ascii("**********")}`, { version: 1 });
	await raw("user_code.report/raw_status_not_available_zero_code", "6303 fa fe 00 00 00 00", { version: 1 });
	await raw("user_code.report/raw_occupied_code_too_short", `6303 01 01 ${ascii("12")}`, { version: 1 });
	await raw("user_code.report/raw_occupied_no_code", "6303 01 01", { version: 1 });
	await raw("user_code.report/raw_too_short", "6303 01", { version: 1 });

	await gen("user_code.users_number_get/basic", CC.UserCodeCCUsersNumberGet, {}, { version: 1 });
	await raw("user_code.users_number_report/v1_one_byte_20", "6305 14", { version: 1 });
	await raw("user_code.users_number_report/v1_one_byte_255", "6305 ff", { version: 1 });
	await raw("user_code.users_number_report/raw_two_bytes_reads_v1", "6305 14 00", { version: 1 });
	await gen("user_code.users_number_report/v2_20", CC.UserCodeCCUsersNumberReport, { supportedUsers: 20 }, { version: 2 });
	await gen("user_code.users_number_report/v2_250", CC.UserCodeCCUsersNumberReport, { supportedUsers: 250 }, { version: 2 });
	await gen("user_code.users_number_report/v2_255", CC.UserCodeCCUsersNumberReport, { supportedUsers: 255 }, { version: 2 });
	await gen("user_code.users_number_report/v2_300", CC.UserCodeCCUsersNumberReport, { supportedUsers: 300 }, { version: 2 });
	await gen("user_code.users_number_report/v2_65535", CC.UserCodeCCUsersNumberReport, { supportedUsers: 65535 }, { version: 2 });

	await gen("user_code.capabilities_get/basic", CC.UserCodeCCCapabilitiesGet, {}, { version: 2 });
	await gen("user_code.capabilities_report/v2_digits_only", CC.UserCodeCCCapabilitiesReport, {
		supportsAdminCode: true,
		supportsAdminCodeDeactivation: false,
		supportsUserCodeChecksum: true,
		supportsMultipleUserCodeReport: false,
		supportsMultipleUserCodeSet: false,
		supportedUserIDStatuses: [UserIDStatus.Available, UserIDStatus.Enabled, UserIDStatus.Disabled],
		supportedKeypadModes: [KeypadMode.Normal],
		supportedASCIIChars: "0123456789",
	}, { version: 2 });
	await gen("user_code.capabilities_report/v2_everything", CC.UserCodeCCCapabilitiesReport, {
		supportsAdminCode: true,
		supportsAdminCodeDeactivation: true,
		supportsUserCodeChecksum: true,
		supportsMultipleUserCodeReport: true,
		supportsMultipleUserCodeSet: true,
		supportedUserIDStatuses: [UserIDStatus.Available, UserIDStatus.Enabled, UserIDStatus.Disabled, UserIDStatus.Messaging, UserIDStatus.PassageMode],
		supportedKeypadModes: [KeypadMode.Normal, KeypadMode.Vacation, KeypadMode.Privacy, KeypadMode.LockedOut],
		supportedASCIIChars: "0123456789ABCDabcd*#",
	}, { version: 2 });
	await gen("user_code.capabilities_report/v2_nothing_optional", CC.UserCodeCCCapabilitiesReport, {
		supportsAdminCode: false,
		supportsAdminCodeDeactivation: false,
		supportsUserCodeChecksum: false,
		supportsMultipleUserCodeReport: false,
		supportsMultipleUserCodeSet: false,
		supportedUserIDStatuses: [UserIDStatus.Available, UserIDStatus.Enabled],
		supportedKeypadModes: [KeypadMode.Normal],
		supportedASCIIChars: "0123456789",
	}, { version: 2 });

	for (const [n, m] of [["normal", KeypadMode.Normal], ["vacation", KeypadMode.Vacation], ["privacy", KeypadMode.Privacy], ["locked_out", KeypadMode.LockedOut]]) {
		await gen(`user_code.keypad_mode_set/${n}`, CC.UserCodeCCKeypadModeSet, { keypadMode: m }, { version: 2 });
		await gen(`user_code.keypad_mode_report/${n}`, CC.UserCodeCCKeypadModeReport, { keypadMode: m }, { version: 2 });
	}
	await gen("user_code.keypad_mode_get/basic", CC.UserCodeCCKeypadModeGet, {}, { version: 2 });

	// Extended User Code Set: this is what the v2 API `set()` / `clear()` send
	await gen("user_code.extended_user_code_set/one_entry", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/one_entry_10_digits", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 20, userIdStatus: UserIDStatus.Enabled, userCode: "0123456789" }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/user_id_300", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 300, userIdStatus: UserIDStatus.Enabled, userCode: "654321" }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/user_id_65535", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 65535, userIdStatus: UserIDStatus.Disabled, userCode: "1111" }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/three_entries", CC.UserCodeCCExtendedUserCodeSet, {
		userCodes: [
			{ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" },
			{ userId: 2, userIdStatus: UserIDStatus.Disabled, userCode: "567890" },
			{ userId: 256, userIdStatus: UserIDStatus.Messaging, userCode: "0000000000" },
		],
	}, { version: 2 });
	await gen("user_code.extended_user_code_set/clear_one", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 7, userIdStatus: UserIDStatus.Available }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/clear_one_user_id_300", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 300, userIdStatus: UserIDStatus.Available }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/clear_all", CC.UserCodeCCExtendedUserCodeSet, { userCodes: [{ userId: 0, userIdStatus: UserIDStatus.Available }] }, { version: 2 });
	await gen("user_code.extended_user_code_set/set_and_clear_mixed", CC.UserCodeCCExtendedUserCodeSet, {
		userCodes: [
			{ userId: 3, userIdStatus: UserIDStatus.Available },
			{ userId: 4, userIdStatus: UserIDStatus.Enabled, userCode: "4444" },
		],
	}, { version: 2 });
	await raw("user_code.extended_user_code_set/raw_truncated_entry", `630b 01 0001 01 04 ${ascii("12")}`, { version: 2 });

	await gen("user_code.extended_user_code_get/report_more_false", CC.UserCodeCCExtendedUserCodeGet, { userId: 1, reportMore: false }, { version: 2 });
	await gen("user_code.extended_user_code_get/report_more_true", CC.UserCodeCCExtendedUserCodeGet, { userId: 1, reportMore: true }, { version: 2 });
	await gen("user_code.extended_user_code_get/user_id_300", CC.UserCodeCCExtendedUserCodeGet, { userId: 300, reportMore: true }, { version: 2 });
	await gen("user_code.extended_user_code_get/report_more_omitted", CC.UserCodeCCExtendedUserCodeGet, { userId: 2 }, { version: 2 });

	await gen("user_code.extended_user_code_report/one_entry_last", CC.UserCodeCCExtendedUserCodeReport, { userCodes: [{ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }], nextUserId: 0 }, { version: 2 });
	await gen("user_code.extended_user_code_report/one_entry_next_2", CC.UserCodeCCExtendedUserCodeReport, { userCodes: [{ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }], nextUserId: 2 }, { version: 2 });
	await gen("user_code.extended_user_code_report/available_entry", CC.UserCodeCCExtendedUserCodeReport, { userCodes: [{ userId: 9, userIdStatus: UserIDStatus.Available, userCode: "" }], nextUserId: 12 }, { version: 2 });
	await gen("user_code.extended_user_code_report/three_entries_next_300", CC.UserCodeCCExtendedUserCodeReport, {
		userCodes: [
			{ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" },
			{ userId: 2, userIdStatus: UserIDStatus.Disabled, userCode: "567890" },
			{ userId: 299, userIdStatus: UserIDStatus.PassageMode, userCode: "0123456789" },
		],
		nextUserId: 300,
	}, { version: 2 });
	await gen("user_code.extended_user_code_report/status_not_available", CC.UserCodeCCExtendedUserCodeReport, { userCodes: [{ userId: 500, userIdStatus: UserIDStatus.StatusNotAvailable, userCode: "" }], nextUserId: 0 }, { version: 2 });
	await gen("user_code.extended_user_code_report/no_entries", CC.UserCodeCCExtendedUserCodeReport, { userCodes: [], nextUserId: 0 }, { version: 2 });
	await raw("user_code.extended_user_code_report/raw_missing_next_user_id", `630d 01 0001 01 04 ${ascii("1234")}`, { version: 2 });

	await gen("user_code.admin_code_set/6_digits", CC.UserCodeCCAdminCodeSet, { adminCode: "123456" }, { version: 2 });
	await gen("user_code.admin_code_set/4_digits", CC.UserCodeCCAdminCodeSet, { adminCode: "0000" }, { version: 2 });
	await gen("user_code.admin_code_set/10_digits", CC.UserCodeCCAdminCodeSet, { adminCode: "9876543210" }, { version: 2 });
	await gen("user_code.admin_code_set/deactivate_empty", CC.UserCodeCCAdminCodeSet, { adminCode: "" }, { version: 2 });
	await gen("user_code.admin_code_get/basic", CC.UserCodeCCAdminCodeGet, {}, { version: 2 });
	await gen("user_code.admin_code_report/6_digits", CC.UserCodeCCAdminCodeReport, { adminCode: "123456" }, { version: 2 });
	await gen("user_code.admin_code_report/empty", CC.UserCodeCCAdminCodeReport, { adminCode: "" }, { version: 2 });
	await raw("user_code.admin_code_report/raw_length_exceeds_payload", `6310 06 ${ascii("1234")}`, { version: 2 });

	await gen("user_code.user_code_checksum_get/basic", CC.UserCodeCCUserCodeChecksumGet, {}, { version: 2 });
	await gen("user_code.user_code_checksum_report/zero", CC.UserCodeCCUserCodeChecksumReport, { userCodeChecksum: 0 }, { version: 2 });
	await gen("user_code.user_code_checksum_report/ea_ad", CC.UserCodeCCUserCodeChecksumReport, { userCodeChecksum: 0xeaad }, { version: 2 });
	await gen("user_code.user_code_checksum_report/ffff", CC.UserCodeCCUserCodeChecksumReport, { userCodeChecksum: 0xffff }, { version: 2 });
}

// ───────────────────────── Battery CC (0x80) ─────────────────────────
{
	const { BatteryChargingStatus, BatteryReplacementStatus } = CC;
	await gen("battery.get/basic", CC.BatteryCCGet, {}, { version: 1 });
	for (const level of [0, 1, 50, 99, 100]) {
		await gen(`battery.report/v1_level_${level}`, CC.BatteryCCReport, { level }, { version: 1 });
	}
	await gen("battery.report/v1_low_warning", CC.BatteryCCReport, { level: "low" }, { version: 1 });
	await raw("battery.report/raw_v1_level_101_invalid", "8003 65", { version: 1 });
	await raw("battery.report/raw_v1_level_254_invalid", "8003 fe", { version: 1 });
	await raw("battery.report/raw_v1_one_trailing_byte", "8003 32 00", { version: 1 });
	await raw("battery.report/raw_empty_invalid", "8003", { version: 1 });
	const v2base = { chargingStatus: BatteryChargingStatus.Discharging, rechargeable: false, backup: false, overheating: false, lowFluid: false, rechargeOrReplace: BatteryReplacementStatus.No, disconnected: false };
	await gen("battery.report/v2_discharging_plain", CC.BatteryCCReport, { level: 80, ...v2base }, { version: 2 });
	await gen("battery.report/v2_charging_rechargeable", CC.BatteryCCReport, { level: 45, ...v2base, chargingStatus: BatteryChargingStatus.Charging, rechargeable: true }, { version: 2 });
	await gen("battery.report/v2_maintaining_backup", CC.BatteryCCReport, { level: 100, ...v2base, chargingStatus: BatteryChargingStatus.Maintaining, rechargeable: true, backup: true }, { version: 2 });
	await gen("battery.report/v2_overheating_low_fluid", CC.BatteryCCReport, { level: 60, ...v2base, overheating: true, lowFluid: true }, { version: 2 });
	await gen("battery.report/v2_replace_soon", CC.BatteryCCReport, { level: 15, ...v2base, rechargeOrReplace: BatteryReplacementStatus.Soon }, { version: 2 });
	await gen("battery.report/v2_replace_now", CC.BatteryCCReport, { level: 3, ...v2base, rechargeOrReplace: BatteryReplacementStatus.Now }, { version: 2 });
	await gen("battery.report/v2_low_warning", CC.BatteryCCReport, { level: "low", ...v2base, rechargeOrReplace: BatteryReplacementStatus.Now }, { version: 2 });
	await gen("battery.report/v2_disconnected_forces_level_0", CC.BatteryCCReport, { level: 77, ...v2base, disconnected: true }, { version: 2 });
	await gen("battery.report/v3_low_temperature", CC.BatteryCCReport, { level: 55, ...v2base, lowTemperatureStatus: true }, { version: 3 });
	await gen("battery.report/v3_all_flags", CC.BatteryCCReport, { level: 20, chargingStatus: BatteryChargingStatus.Charging, rechargeable: true, backup: true, overheating: true, lowFluid: true, rechargeOrReplace: BatteryReplacementStatus.Now, disconnected: false, lowTemperatureStatus: true }, { version: 3 });
	await raw("battery.report/raw_v2_replace_bits_both_set", "8003 0a 03 00", { version: 2 });
	await raw("battery.report/raw_v2_charging_status_3_reserved", "8003 0a c0 00", { version: 2 });
}

// ───────────────────────── Notification CC (0x71) ─────────────────────────
{
	const AC = 0x06, HS = 0x07;
	const N = (name, notificationEvent, eventParameters, extra = {}) =>
		gen(`notification.report/${name}`, CC.NotificationCCReport, {
			notificationType: AC,
			notificationEvent,
			...(eventParameters ? { eventParameters: Bytes.from(eventParameters.replaceAll(" ", ""), "hex") } : {}),
			...extra,
		}, { version: 8 });
	const ucr = (id, status, code) => `63 03 ${id.toString(16).padStart(2, "0")} ${status.toString(16).padStart(2, "0")} ${ascii(code)}`;

	await N("access_control_0x01_manual_lock", 0x01);
	await N("access_control_0x02_manual_unlock", 0x02);
	await N("access_control_0x03_rf_lock", 0x03);
	await N("access_control_0x04_rf_unlock", 0x04);
	await N("access_control_0x05_keypad_lock_no_param", 0x05);
	await N("access_control_0x05_keypad_lock_user_id_byte", 0x05, "03");
	await N("access_control_0x05_keypad_lock_user_code_report", 0x05, ucr(3, 1, "1234"));
	await N("access_control_0x06_keypad_unlock_no_param", 0x06);
	await N("access_control_0x06_keypad_unlock_user_id_byte", 0x06, "07");
	await N("access_control_0x06_keypad_unlock_user_id_byte_255", 0x06, "ff");
	await N("access_control_0x06_keypad_unlock_user_code_report", 0x06, ucr(7, 1, "123456"));
	await N("access_control_0x06_keypad_unlock_user_code_report_10_digits", 0x06, ucr(20, 1, "0123456789"));
	await N("access_control_0x06_keypad_unlock_user_code_report_truncated", 0x06, "63 03 07");
	await N("access_control_0x06_keypad_unlock_user_code_report_id_status_only", 0x06, "63 03 07 01");
	await N("access_control_0x06_keypad_unlock_two_byte_param", 0x06, "00 07");
	await N("access_control_0x06_keypad_unlock_with_sequence_number", 0x06, "07", { sequenceNumber: 0x2a });
	await N("access_control_0x09_auto_lock", 0x09);
	await N("access_control_0x0b_lock_jammed", 0x0b);
	await N("access_control_0x0c_all_user_codes_deleted", 0x0c);
	await N("access_control_0x0d_single_user_code_deleted_user_id_byte", 0x0d, "05");
	await N("access_control_0x0d_single_user_code_deleted_user_code_report", 0x0d, "63 03 05 00 00 00 00 00");
	await N("access_control_0x0e_new_user_code_added_user_id_byte", 0x0e, "05");
	await N("access_control_0x0e_new_user_code_added_user_code_report", 0x0e, ucr(5, 1, "4321"));
	await N("access_control_0x0f_duplicate_user_code_user_id_byte", 0x0f, "05");
	await N("access_control_0x0f_duplicate_user_code_user_code_report", 0x0f, ucr(5, 1, "4321"));
	await N("access_control_0x10_keypad_temporary_disabled", 0x10);
	await N("access_control_0x21_lock_with_user_code_uid16", 0x21, "00 07");
	await N("access_control_0x21_lock_with_user_code_uid8", 0x21, "07");
	await N("access_control_0x22_unlock_with_user_code_uid16", 0x22, "00 07");
	await N("access_control_0x22_unlock_with_user_code_uid16_300", 0x22, "01 2c");
	await N("access_control_0x00_idle_lock_jammed", 0x00, "0b");
	await N("access_control_0x00_idle_no_param", 0x00);
	await N("access_control_0xfe_unknown_event", 0xfe);
	await gen("notification.report/home_security_0x03_tamper_cover_removed", CC.NotificationCCReport, { notificationType: HS, notificationEvent: 0x03 }, { version: 8 });
	await gen("notification.report/home_security_0x00_idle_tamper", CC.NotificationCCReport, { notificationType: HS, notificationEvent: 0x00, eventParameters: Bytes.from([0x03]) }, { version: 8 });
	await gen("notification.report/power_management_0x0a_replace_battery_soon", CC.NotificationCCReport, { notificationType: 0x08, notificationEvent: 0x0a }, { version: 8 });
	await gen("notification.report/v1_alarm_type_level", CC.NotificationCCReport, { alarmType: 0x15, alarmLevel: 0x01 }, { version: 1 });
	await gen("notification.report/v1_alarm_0x13_keypad_unlock_user_2", CC.NotificationCCReport, { alarmType: 0x13, alarmLevel: 0x02 }, { version: 1 });
	// Real-world shapes zwave-js only reads (it always writes 00 00 00 ff ...)
	await raw("notification.report/raw_v2_with_alarm_bytes_and_keypad_unlock", "7105 13 02 00 ff 06 06 01 02", { version: 4 });
	await raw("notification.report/raw_status_00_disabled", "7105 00 00 00 00 06 01 00", { version: 8 });
	await raw("notification.report/raw_six_byte_payload_reads_as_v1", "7105 00 00 00 ff 06 01", { version: 8 });
	await raw("notification.report/raw_param_length_exceeds_payload", "7105 00 00 00 ff 06 06 03 07", { version: 8 });
	await raw("notification.report/raw_sequence_flag_without_byte", "7105 00 00 00 ff 06 06 81 07", { version: 8 });
	await raw("notification.report/raw_sequence_number_no_params", "7105 00 00 00 ff 06 01 80 11", { version: 8 });
	await raw("notification.report/raw_too_short", "7105 00", { version: 8 });

	await gen("notification.get/v2_type_access_control", CC.NotificationCCGet, { notificationType: AC }, { version: 2 });
	await gen("notification.get/v3_type_and_event", CC.NotificationCCGet, { notificationType: AC, notificationEvent: 0x06 }, { version: 3 });
	await gen("notification.get/v3_type_event_0", CC.NotificationCCGet, { notificationType: AC, notificationEvent: 0x00 }, { version: 3 });
	await gen("notification.get/v3_type_ff_first_pending", CC.NotificationCCGet, { notificationType: 0xff }, { version: 3 });
	await gen("notification.get/v1_alarm_type", CC.NotificationCCGet, { alarmType: 0x15 }, { version: 1 });

	await gen("notification.supported_get/basic", CC.NotificationCCSupportedGet, {}, { version: 8 });
	await gen("notification.supported_report/access_control_only", CC.NotificationCCSupportedReport, { supportsV1Alarm: false, supportedNotificationTypes: [AC] }, { version: 8 });
	await gen("notification.supported_report/access_control_home_security_power", CC.NotificationCCSupportedReport, { supportsV1Alarm: false, supportedNotificationTypes: [AC, HS, 0x08] }, { version: 8 });
	await gen("notification.supported_report/v1_alarm_and_types", CC.NotificationCCSupportedReport, { supportsV1Alarm: true, supportedNotificationTypes: [AC, HS, 0x08, 0x09] }, { version: 8 });
	await gen("notification.supported_report/type_above_8_two_mask_bytes", CC.NotificationCCSupportedReport, { supportsV1Alarm: false, supportedNotificationTypes: [0x01, AC, 0x0e, 0x12] }, { version: 8 });

	await gen("notification.event_supported_get/access_control", CC.NotificationCCEventSupportedGet, { notificationType: AC }, { version: 8 });
	await gen("notification.event_supported_get/home_security", CC.NotificationCCEventSupportedGet, { notificationType: HS }, { version: 8 });
	await gen("notification.event_supported_report/access_control_lock_events", CC.NotificationCCEventSupportedReport, { notificationType: AC, supportedEvents: [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x09, 0x0b] }, { version: 8 });
	await gen("notification.event_supported_report/access_control_full_lock", CC.NotificationCCEventSupportedReport, { notificationType: AC, supportedEvents: [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x09, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x21, 0x22] }, { version: 8 });
	await gen("notification.event_supported_report/access_control_single_event", CC.NotificationCCEventSupportedReport, { notificationType: AC, supportedEvents: [0x06] }, { version: 8 });
	await gen("notification.event_supported_report/access_control_none", CC.NotificationCCEventSupportedReport, { notificationType: AC, supportedEvents: [] }, { version: 8 });
	await gen("notification.event_supported_report/home_security_tamper", CC.NotificationCCEventSupportedReport, { notificationType: HS, supportedEvents: [0x03] }, { version: 8 });
}

// ───────────────────────── Supervision CC (0x6c) ─────────────────────────
{
	const { DoorLockMode, UserIDStatus } = CC;
	const { SupervisionStatus } = await import("@zwave-js/core");
	const lockSet = (mode) => new CC.DoorLockCCOperationSet({ nodeId: NODE_ID, mode });
	const codeSet = (o) => new CC.UserCodeCCSet({ nodeId: NODE_ID, ...o });
	const extSet = (userCodes) => new CC.UserCodeCCExtendedUserCodeSet({ nodeId: NODE_ID, userCodes });

	await gen("supervision.get/door_lock_operation_set_secured_updates_true_session_1", CC.SupervisionCCGet, { sessionId: 1, requestStatusUpdates: true, encapsulated: lockSet(DoorLockMode.Secured) }, { version: 2 });
	await gen("supervision.get/door_lock_operation_set_secured_updates_false_session_1", CC.SupervisionCCGet, { sessionId: 1, requestStatusUpdates: false, encapsulated: lockSet(DoorLockMode.Secured) }, { version: 2 });
	await gen("supervision.get/door_lock_operation_set_unsecured_updates_true_session_63", CC.SupervisionCCGet, { sessionId: 63, requestStatusUpdates: true, encapsulated: lockSet(DoorLockMode.Unsecured) }, { version: 2 });
	await gen("supervision.get/door_lock_operation_set_unsecured_updates_false_session_0", CC.SupervisionCCGet, { sessionId: 0, requestStatusUpdates: false, encapsulated: lockSet(DoorLockMode.Unsecured) }, { version: 2 });
	await gen("supervision.get/door_lock_operation_set_session_64_wraps", CC.SupervisionCCGet, { sessionId: 64, requestStatusUpdates: false, encapsulated: lockSet(DoorLockMode.Secured) }, { version: 2 });
	await gen("supervision.get/user_code_set_updates_false_session_5", CC.SupervisionCCGet, { sessionId: 5, requestStatusUpdates: false, encapsulated: codeSet({ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }) }, { version: 2 });
	await gen("supervision.get/user_code_set_updates_true_session_6", CC.SupervisionCCGet, { sessionId: 6, requestStatusUpdates: true, encapsulated: codeSet({ userId: 20, userIdStatus: UserIDStatus.Enabled, userCode: "0123456789" }) }, { version: 2 });
	await gen("supervision.get/user_code_set_clear_session_7", CC.SupervisionCCGet, { sessionId: 7, requestStatusUpdates: false, encapsulated: codeSet({ userId: 1, userIdStatus: UserIDStatus.Available }) }, { version: 2 });
	await gen("supervision.get/extended_user_code_set_session_8", CC.SupervisionCCGet, { sessionId: 8, requestStatusUpdates: false, encapsulated: extSet([{ userId: 1, userIdStatus: UserIDStatus.Enabled, userCode: "1234" }]) }, { version: 2 });
	await gen("supervision.get/extended_user_code_set_clear_all_session_9", CC.SupervisionCCGet, { sessionId: 9, requestStatusUpdates: false, encapsulated: extSet([{ userId: 0, userIdStatus: UserIDStatus.Available }]) }, { version: 2 });
	// built the way the driver does it
	try {
		const enc = CC.SupervisionCC.encapsulate(lockSet(DoorLockMode.Secured), 33, false);
		const ctx = makeCtx({ 0x6c: 2 });
		const bytes = await enc.serialize(ctx);
		push("supervision.get/via_encapsulate_helper_session_33", bytes[0], bytes[1], 2, "serialize", bytes, { sessionId: 33, requestStatusUpdates: false, encapsulated: "DoorLockCCOperationSet", via: "SupervisionCC.encapsulate(cc, 33, false)" }, await readBack(bytes, ctx));
	} catch (e) {
		skipped.push({ name: "supervision.get/via_encapsulate_helper_session_33", reason: e.message });
	}
	await raw("supervision.get/raw_length_byte_wrong_is_ignored", "6c01 81 09 62 01 ff", { version: 2 });
	await raw("supervision.get/raw_too_short", "6c01 81 00", { version: 2 });

	await gen("supervision.report/no_support", CC.SupervisionCCReport, { sessionId: 1, moreUpdatesFollow: false, status: SupervisionStatus.NoSupport }, { version: 2 });
	await gen("supervision.report/working_5s_more_updates", CC.SupervisionCCReport, { sessionId: 1, moreUpdatesFollow: true, status: SupervisionStatus.Working, duration: sec(5) }, { version: 2 });
	await gen("supervision.report/working_2min_more_updates", CC.SupervisionCCReport, { sessionId: 2, moreUpdatesFollow: true, status: SupervisionStatus.Working, duration: min(2) }, { version: 2 });
	await gen("supervision.report/working_unknown_duration", CC.SupervisionCCReport, { sessionId: 3, moreUpdatesFollow: true, status: SupervisionStatus.Working, duration: Duration.unknown() }, { version: 2 });
	await gen("supervision.report/working_no_more_updates", CC.SupervisionCCReport, { sessionId: 4, moreUpdatesFollow: false, status: SupervisionStatus.Working, duration: sec(1) }, { version: 2 });
	await gen("supervision.report/fail", CC.SupervisionCCReport, { sessionId: 5, moreUpdatesFollow: false, status: SupervisionStatus.Fail }, { version: 2 });
	await gen("supervision.report/success", CC.SupervisionCCReport, { sessionId: 1, moreUpdatesFollow: false, status: SupervisionStatus.Success }, { version: 2 });
	await gen("supervision.report/success_session_63", CC.SupervisionCCReport, { sessionId: 63, moreUpdatesFollow: false, status: SupervisionStatus.Success }, { version: 2 });
	await gen("supervision.report/success_more_updates_flag", CC.SupervisionCCReport, { sessionId: 10, moreUpdatesFollow: true, status: SupervisionStatus.Success }, { version: 2 });
	await gen("supervision.report/v2_success_wake_up_on_demand", CC.SupervisionCCReport, { sessionId: 11, moreUpdatesFollow: false, requestWakeUpOnDemand: true, status: SupervisionStatus.Success }, { version: 2 });
	await raw("supervision.report/raw_success_nonzero_duration", "6c02 01 ff 05", { version: 2 });
	await raw("supervision.report/raw_working_reserved_duration_ff", "6c02 81 01 ff", { version: 2 });
	await raw("supervision.report/raw_two_byte_payload_invalid", "6c02 01 ff", { version: 1 });
}

// ───────────────────────── output ─────────────────────────
const out = {
	generator: {
		"zwave-js": pkgVersion("zwave-js"),
		"@zwave-js/cc": pkgVersion("@zwave-js/cc"),
		"@zwave-js/core": pkgVersion("@zwave-js/core"),
		node: process.version,
	},
	notes: [
		"hex = full CC frame [ccId, ccCommand, ...payload]",
		"origin=serialize: built + serialized by zwave-js, then parsed back; origin=raw: hand-written bytes, only parsed by zwave-js",
		"input = constructor options; fields = zwave-js's parsed property values (its own camelCase names)",
		"invalid=true: zwave-js rejects the frame (CommandClass.parse returned InvalidCC)",
		"version = CC version of the simulated node (the context's getSupportedCCVersion); zwave-js's serialize()/from() for these CCs do not branch on it, the frame form follows from which fields are present",
		"Duration fields are {value, unit} or the string 'unknown' / 'default'; handle arrays are [handle1..handle4]",
		"notification.report: eventParameters = raw hex; eventParametersParsed = zwave-js NotificationCCReport.parseEventParameters() result",
	],
	skipped,
	vectors,
};
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(out, null, "\t") + "\n");
console.log(`wrote ${vectors.length} vectors to ${outFile}`);
const perCC = {};
for (const v of vectors) perCC[v.name.split(".")[0]] = (perCC[v.name.split(".")[0]] ?? 0) + 1;
console.log(perCC, `raw=${vectors.filter((v) => v.origin === "raw").length}`, `invalid=${vectors.filter((v) => v.invalid).length}`);
if (skipped.length) {
	console.log(`skipped ${skipped.length} (zwave-js could not construct):`);
	for (const s of skipped) console.log(`  - ${s.name}: ${s.reason}`);
}
