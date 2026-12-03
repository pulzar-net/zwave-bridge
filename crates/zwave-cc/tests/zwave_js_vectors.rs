//! Golden vectors from zwave-js: every frame in
//! `fixtures/zwave_js_vectors.json` was built or parsed by zwave-js's
//! command class library (the versions are in the file's `generator`; the
//! script is `tools/zwave-js/gen-vectors.mjs`). For each one this crate must
//! decode the bytes to the values zwave-js read, and, where zwave-js built
//! the frame, encode them back to the same bytes.
//!
//! Regenerate with `cd tools/zwave-js && npm ci && node gen-vectors.mjs`.

use serde_json::{json, Map, Value};
use zwave_cc::{battery, door_lock, notification, supervision, user_code, user_codes, Command};

/// Frames zwave-js rejects that this crate reads anyway: zwave-js checks the
/// values while it parses (a code of 4 to 10 characters, a level up to 100,
/// whole user code entries), this crate reads the layout and leaves the
/// values to its caller (`user_codes::decode_entries` refuses the truncated
/// lists). None of them is a frame this crate would write.
const LENIENT: &[&str] = &[
    "user_code.set/raw_status_not_available",
    "user_code.report/raw_occupied_code_too_short",
    "user_code.report/raw_occupied_no_code",
    "user_code.extended_user_code_set/raw_truncated_entry",
    "user_code.extended_user_code_report/raw_missing_next_user_id",
    "battery.report/raw_v1_level_101_invalid",
    "battery.report/raw_v1_level_254_invalid",
    "notification.report/raw_sequence_flag_without_byte",
    "supervision.get/raw_too_short",
    "supervision.report/raw_two_byte_payload_invalid",
];

fn handles(bits: u8) -> Value {
    json!([bits & 1 != 0, bits & 2 != 0, bits & 4 != 0, bits & 8 != 0])
}

fn timeout(minutes: u8, seconds: u8) -> Value {
    // 0xfe is "no timeout"; zwave-js also drops values out of range.
    if minutes > 253 || seconds > 59 {
        return Value::Null;
    }
    json!(u32::from(minutes) * 60 + u32::from(seconds))
}

/// zwave-js reads a code as text; one that is not printable comes as `{hex}`.
fn code(bytes: &[u8], expected: Option<&Value>) -> Value {
    match expected {
        Some(Value::Object(_)) => json!({ "hex": hex::encode(bytes) }),
        _ => json!(bytes.iter().map(|&b| b as char).collect::<String>()),
    }
}

/// zwave-js drops the padding some locks put after a code.
fn trimmed(code: &[u8]) -> &[u8] {
    let end = code
        .iter()
        .rposition(|b| !matches!(b, 0 | b'\r' | b'\n'))
        .map_or(0, |i| i + 1);
    &code[..end]
}

fn entries(count: u8, raw: &[u8], with_next: bool) -> (Value, Value) {
    let Some((list, next)) = user_codes::decode_entries(count, raw) else {
        return (Value::Null, Value::Null);
    };
    let list: Vec<Value> = list
        .iter()
        .map(|e| {
            json!({
                "userId": e.user_id,
                "userIdStatus": e.status,
                "userCode": e.code.expose().iter().map(|&b| b as char).collect::<String>(),
            })
        })
        .collect();
    let next = if with_next { json!(next) } else { Value::Null };
    (json!(list), next)
}

/// The command's values under zwave-js's property names. `want` is what
/// zwave-js read, for the few places where its form depends on the content.
fn fields(cmd: &Command, want: &Map<String, Value>) -> Option<Value> {
    use Command as C;
    Some(match cmd {
        C::DoorLock(c) => match c {
            door_lock::Command::OperationSet(s) => json!({ "mode": s.mode }),
            door_lock::Command::OperationGet(_)
            | door_lock::Command::ConfigurationGet(_)
            | door_lock::Command::CapabilitiesGet(_) => json!({}),
            door_lock::Command::OperationReport(r) => json!({
                "currentMode": r.mode,
                "outsideHandlesCanOpenDoor": handles(r.outside_handles),
                "insideHandlesCanOpenDoor": handles(r.inside_handles),
                "doorStatus": if r.door_condition & 1 != 0 { "closed" } else { "open" },
                "boltStatus": if r.door_condition & 2 != 0 { "unlocked" } else { "locked" },
                "latchStatus": if r.door_condition & 4 != 0 { "closed" } else { "open" },
                "lockTimeout": timeout(r.timeout_minutes, r.timeout_seconds),
                // zwave-js reads the target only when the duration follows it.
                "targetMode": r.duration.and(r.target_mode),
            }),
            door_lock::Command::ConfigurationSet(door_lock::ConfigurationSet {
                operation_type,
                outside_handles,
                inside_handles,
                timeout_minutes,
                timeout_seconds,
                auto_relock_time,
                hold_and_release_time,
                block_to_block,
                twist_assist,
            })
            | door_lock::Command::ConfigurationReport(door_lock::ConfigurationReport {
                operation_type,
                outside_handles,
                inside_handles,
                timeout_minutes,
                timeout_seconds,
                auto_relock_time,
                hold_and_release_time,
                block_to_block,
                twist_assist,
            }) => json!({
                "operationType": operation_type,
                "outsideHandlesCanOpenDoorConfiguration": handles(*outside_handles),
                "insideHandlesCanOpenDoorConfiguration": handles(*inside_handles),
                // zwave-js gives the timeout only for timed operation.
                "lockTimeoutConfiguration": if *operation_type == 2 {
                    timeout(*timeout_minutes, *timeout_seconds)
                } else {
                    Value::Null
                },
                "autoRelockTime": auto_relock_time,
                "holdAndReleaseTime": hold_and_release_time,
                "twistAssist": twist_assist,
                "blockToBlock": block_to_block,
            }),
            door_lock::Command::CapabilitiesReport(r) => json!({
                "supportedOperationTypes": r.operation_types,
                "supportedDoorLockModes": r.modes,
                "supportedOutsideHandles": handles(r.outside_handles),
                "supportedInsideHandles": handles(r.inside_handles),
                "doorSupported": r.door_components & 1 != 0,
                "boltSupported": r.door_components & 2 != 0,
                "latchSupported": r.door_components & 4 != 0,
                "autoRelockSupported": r.auto_relock,
                "holdAndReleaseSupported": r.hold_and_release,
                "twistAssistSupported": r.twist_assist,
                "blockToBlockSupported": r.block_to_block,
            }),
        },
        C::UserCode(c) => match c {
            user_code::Command::Set(user_code::Set {
                user_id,
                status,
                code: c,
            })
            | user_code::Command::Report(user_code::Report {
                user_id,
                status,
                code: c,
            }) => json!({
                "userId": user_id,
                "userIdStatus": status,
                // An empty slot has no code; what stands in its place
                // (zeros, or nothing) is not compared.
                "userCode": if *status == 0 || *status == 0xfe {
                    want.get("userCode").cloned().unwrap_or(Value::Null)
                } else {
                    code(trimmed(c.expose()), want.get("userCode"))
                },
            }),
            user_code::Command::Get(g) => json!({ "userId": g.user_id }),
            user_code::Command::UsersNumberGet(_)
            | user_code::Command::CapabilitiesGet(_)
            | user_code::Command::KeypadModeGet(_)
            | user_code::Command::AdminCodeGet(_)
            | user_code::Command::ChecksumGet(_) => json!({}),
            user_code::Command::UsersNumberReport(r) => json!({
                "supportedUsers": r.extended_supported_users.unwrap_or(u16::from(r.supported_users)),
            }),
            user_code::Command::CapabilitiesReport(r) => json!({
                "supportsAdminCode": r.admin_code,
                "supportsAdminCodeDeactivation": r.admin_code_deactivation,
                "supportsUserCodeChecksum": r.checksum,
                "supportsMultipleUserCodeReport": r.multiple_report,
                "supportsMultipleUserCodeSet": r.multiple_set,
                "supportedUserIDStatuses": r.statuses,
                "supportedKeypadModes": r.keypad_modes,
                "supportedASCIIChars": r.keys.iter().map(|&k| k as u8 as char).collect::<String>(),
            }),
            user_code::Command::KeypadModeSet(s) => json!({ "keypadMode": s.mode }),
            user_code::Command::KeypadModeReport(s) => json!({ "keypadMode": s.mode }),
            user_code::Command::ExtendedSet(s) => {
                json!({ "userCodes": entries(s.count, s.entries.expose(), false).0 })
            }
            user_code::Command::ExtendedGet(g) => {
                json!({ "userId": g.user_id, "reportMore": g.report_more })
            }
            user_code::Command::ExtendedReport(r) => {
                let (list, next) = entries(r.count, r.entries.expose(), true);
                json!({ "userCodes": list, "nextUserId": next })
            }
            user_code::Command::AdminCodeSet(s) => {
                json!({ "adminCode": code(s.code.expose(), None) })
            }
            user_code::Command::AdminCodeReport(s) => {
                json!({ "adminCode": code(s.code.expose(), None) })
            }
            user_code::Command::ChecksumReport(r) => json!({ "userCodeChecksum": r.checksum }),
        },
        C::Battery(c) => match c {
            battery::Command::Get(_) => json!({}),
            battery::Command::Report(r) => json!({
                "level": r.level,
                "chargingStatus": r.charging_status,
                "rechargeable": r.rechargeable,
                "backup": r.backup,
                "overheating": r.overheating,
                "lowFluid": r.low_fluid,
                // Two bits, "replace now" over "replace soon".
                "rechargeOrReplace": r.replace_recharge.map(|v| if v & 2 != 0 { 2 } else { v }),
                "disconnected": r.disconnected,
                "lowTemperatureStatus": r.low_temperature,
            }),
            _ => return None,
        },
        C::Notification(c) => match c {
            notification::Command::Report(r) => json!({
                "alarmType": r.v1_alarm_type,
                "alarmLevel": r.v1_alarm_level,
                "notificationType": r.notification_type,
                "notificationStatus": r.status,
                "notificationEvent": r.event,
                "eventParameters": if r.params.is_empty() {
                    Value::Null
                } else {
                    json!(hex::encode(&r.params))
                },
                "sequenceNumber": r.sequence_number,
            }),
            // zwave-js keeps the event only for a real notification type.
            notification::Command::Get(g) => json!({
                "alarmType": want.get("alarmType").map(|_| g.v1_alarm_type),
                "notificationType": g.notification_type,
                "notificationEvent": want.get("notificationEvent").and(g.event),
            }),
            notification::Command::SupportedGet(_) => json!({}),
            notification::Command::SupportedReport(r) => json!({
                "supportsV1Alarm": r.v1_alarm,
                "supportedNotificationTypes": r.types,
            }),
            notification::Command::EventSupportedGet(g) => {
                json!({ "notificationType": g.notification_type })
            }
            notification::Command::EventSupportedReport(r) => json!({
                "notificationType": r.notification_type,
                "supportedEvents": r.events,
            }),
            _ => return None,
        },
        C::Supervision(c) => match c {
            supervision::Command::Get(g) => json!({
                "requestStatusUpdates": g.status_updates,
                "sessionId": g.session_id,
                "encapsulated": hex::encode(&g.command),
            }),
            supervision::Command::Report(r) => json!({
                "moreUpdatesFollow": r.more_status_updates,
                "requestWakeUpOnDemand": r.wake_up_request,
                "sessionId": r.session_id,
                "status": r.status,
            }),
        },
        _ => return None,
    })
}

/// Frames the two read differently, and why. They are malformed or of a
/// form neither writes; each must still not make this crate panic.
const DIFFERENT: &[(&str, &str)] = &[
    (
        "user_code.users_number_report/raw_two_bytes_reads_v1",
        "half of the 16-bit count: zwave-js reads the 8-bit one, this crate rejects the frame",
    ),
    (
        "battery.report/raw_v1_one_trailing_byte",
        "one of the two version 2 bytes: zwave-js ignores it, this crate reads it",
    ),
    (
        "notification.report/raw_six_byte_payload_reads_as_v1",
        "no parameter length byte: zwave-js reads a version 1 alarm, this crate the notification",
    ),
    (
        "supervision.get/raw_length_byte_wrong_is_ignored",
        "zwave-js ignores the length byte, this crate rejects one that is too long",
    ),
];

/// zwave-js properties that are derived from ones compared already.
const DERIVED: &[&str] = &[
    "duration",
    "eventParametersParsed",
    "eventParametersParseLog",
];

#[test]
fn decodes_and_encodes_like_zwave_js() {
    let file: Value =
        serde_json::from_str(include_str!("fixtures/zwave_js_vectors.json")).expect("fixture");
    assert_eq!(file["generator"]["zwave-js"], "15.32.4");
    let vectors = file["vectors"].as_array().expect("vectors");
    assert!(vectors.len() >= 245);
    let mut problems = vec![];
    let mut lenient = vec![];
    let (mut decoded, mut encoded) = (0, 0);
    for v in vectors {
        let name = v["name"].as_str().expect("name");
        let bytes = hex::decode(v["hex"].as_str().expect("hex")).expect("hex");
        let parsed = Command::parse(&bytes);
        if v["invalid"] == true {
            if parsed.is_ok() {
                lenient.push(name);
            }
            continue;
        }
        if DIFFERENT.iter().any(|(n, _)| *n == name) {
            continue;
        }
        let cmd = match parsed {
            Ok(c) => c,
            Err(e) => {
                problems.push(format!("{name}: does not parse: {e}"));
                continue;
            }
        };
        let want = v["fields"].as_object().expect("fields");
        let Some(Value::Object(got)) = fields(&cmd, want) else {
            problems.push(format!("{name}: parsed as {}", cmd.name()));
            continue;
        };
        for (k, g) in &got {
            let w = match (k.as_str(), want.get(k)) {
                ("encapsulated", Some(w)) => w["hex"].clone(),
                // zwave-js leaves the code of an emptied slot out.
                ("userCodes", Some(Value::Array(list))) => Value::Array(
                    list.iter()
                        .cloned()
                        .map(|mut e| {
                            if e.get("userCode").is_none() {
                                e["userCode"] = json!("");
                            }
                            e
                        })
                        .collect(),
                ),
                (_, w) => w.cloned().unwrap_or(Value::Null),
            };
            if *g != w {
                problems.push(format!("{name}: {k}: zwave-js {w}, here {g}"));
            }
        }
        for k in want.keys() {
            if !got.contains_key(k) && !DERIVED.contains(&k.as_str()) {
                problems.push(format!("{name}: {k} is not compared"));
            }
        }
        decoded += 1;
        if v["origin"] == "serialize" {
            let out = cmd.encode();
            if out != bytes {
                problems.push(format!(
                    "{name}: zwave-js wrote {}, here {}",
                    hex::encode(&bytes),
                    hex::encode(&out)
                ));
            }
            encoded += 1;
        }
    }
    assert!(
        problems.is_empty(),
        "{} problems:\n{}",
        problems.len(),
        problems.join("\n")
    );
    assert_eq!(lenient, LENIENT, "frames zwave-js rejects that parse here");
    assert!(
        decoded >= 224 && encoded >= 196,
        "{decoded} decoded, {encoded} encoded"
    );
}
