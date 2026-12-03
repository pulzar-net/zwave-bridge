//! The user code slot of an Access Control notification, against zwave-js:
//! for every Notification Report in the golden vectors
//! (`zwave-cc/tests/fixtures/zwave_js_vectors.json`) the slot read here is
//! the one zwave-js's `parseEventParameters` gives.

use serde_json::Value;
use zwave_cc::{notification, Command};
use zwave_host::values::notification_user_id;

#[test]
fn the_slot_of_a_lock_notification_is_the_one_zwave_js_reads() {
    let file: Value = serde_json::from_str(include_str!(
        "../../zwave-cc/tests/fixtures/zwave_js_vectors.json"
    ))
    .expect("fixture");
    let mut with_slot = 0;
    for v in file["vectors"].as_array().expect("vectors") {
        let name = v["name"].as_str().expect("name");
        if !name.starts_with("notification.report/") || v["invalid"] == true {
            continue;
        }
        let bytes = hex::decode(v["hex"].as_str().expect("hex")).expect("hex");
        let Ok(Command::Notification(notification::Command::Report(r))) = Command::parse(&bytes)
        else {
            panic!("{name}: not a notification report");
        };
        let (Some(ty), Some(event)) = (r.notification_type, r.event) else {
            continue;
        };
        let parsed = &v["fields"]["eventParametersParsed"];
        // zwave-js names it `userId` (a User Code Report or one byte) or
        // `user ID` (the events that carry a 16-bit id).
        let want = parsed
            .get("userId")
            .or_else(|| parsed.get("user ID"))
            .and_then(Value::as_u64);
        let got = notification_user_id(ty, event, &r.params).map(u64::from);
        // zwave-js gives up on two bytes for the keypad events; a 16-bit
        // slot is the only thing they can be, and that is what is read here.
        if name.ends_with("keypad_unlock_two_byte_param") {
            assert_eq!((want, got), (None, Some(7)), "{name}");
            continue;
        }
        assert_eq!(got, want, "{name}");
        with_slot += usize::from(want.is_some());
    }
    assert!(with_slot >= 20, "{with_slot} vectors with a slot");
}
