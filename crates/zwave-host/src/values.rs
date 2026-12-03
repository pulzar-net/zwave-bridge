//! Values: what reports mean, as numbers with units, independent of the
//! command class that carried them.

use crate::NodeId;
use zwave_cc::{
    basic, battery, binary_sensor, binary_switch, configuration, door_lock, meter,
    multilevel_sensor, multilevel_switch, notification, tables, user_code, Command,
};

/// Identifies one value of one node.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ValueId {
    /// The node.
    pub node: NodeId,
    /// The endpoint (0 is the root device).
    pub endpoint: u8,
    /// The command class it belongs to.
    pub cc: u16,
    /// A stable snake-case property: `air_temperature`, `electric_kwh`,
    /// `home_security_motion_sensor_status`, `level`, `current`.
    pub property: String,
}

impl ValueId {
    /// `<cc name>/<property>`, or with an endpoint `<cc name>/<property>/<endpoint>`.
    pub fn key(&self) -> String {
        let cc = zwave_cc::cc_info(self.cc)
            .map(|c| c.name.to_string())
            .unwrap_or_else(|| format!("{:#06x}", self.cc));
        if self.endpoint == 0 {
            format!("{cc}/{}", self.property)
        } else {
            format!("{cc}/{}/{}", self.property, self.endpoint)
        }
    }
}

/// A value.
#[derive(Debug, Clone, PartialEq)]
pub enum ValueKind {
    /// On/off, open/closed, detected/idle.
    Bool(bool),
    /// A measurement.
    Number(f64),
    /// A level, 0 to 99 (0xFF for "on at the last level").
    Level(u8),
    /// A notification state or event: its id and label.
    State {
        /// Event id (0 is idle).
        id: u8,
        /// Its label.
        label: String,
    },
}

/// A value as reported.
#[derive(Debug, Clone, PartialEq)]
pub struct ValueUpdate {
    /// Which value.
    pub id: ValueId,
    /// The value.
    pub value: ValueKind,
    /// The unit symbol, if any.
    pub unit: Option<&'static str>,
    /// A label for people.
    pub label: String,
    /// Whether the value can be set (switches, levels).
    pub writable: bool,
    /// Signal strength of the frame that carried it at the controller, dBm.
    pub rssi: Option<i8>,
    /// For an Access Control notification about a user code (a keypad lock
    /// or unlock, a code added or deleted): the user code slot. The code
    /// itself, which such a notification may carry, is never kept.
    pub user_id: Option<u16>,
}

/// The user code slot an Access Control notification names, if it names
/// one. Locks send the slot as one byte, as two, or as a whole User Code
/// Report (which holds the code: only the slot is read).
pub fn notification_user_id(notification_type: u8, event: u8, params: &[u8]) -> Option<u16> {
    if notification_type != 0x06 || !matches!(event, 0x05 | 0x06 | 0x0d..=0x0f | 0x21 | 0x22) {
        return None;
    }
    match params {
        [0x63, user_code::Report::ID, id, ..] => Some(u16::from(*id)),
        [0x63, user_code::ExtendedReport::ID, _count, hi, lo, ..] => {
            Some(u16::from_be_bytes([*hi, *lo]))
        }
        [id] => Some(u16::from(*id)),
        [hi, lo] => Some(u16::from_be_bytes([*hi, *lo])),
        _ => None,
    }
}

/// The name of a Door Lock mode.
pub fn door_lock_mode_label(mode: u8) -> &'static str {
    match mode {
        0x00 => "Unsecured",
        0x01 => "Unsecured with timeout",
        0x10 => "Inside unsecured",
        0x11 => "Inside unsecured with timeout",
        0x20 => "Outside unsecured",
        0x21 => "Outside unsecured with timeout",
        0xfe => "Unknown",
        0xff => "Secured",
        _ => "Reserved",
    }
}

fn snake(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    out.trim_matches('_').to_string()
}

fn unit_key(unit: &str, label: &str) -> String {
    let s = snake(if unit.is_empty() { label } else { unit });
    if s.is_empty() {
        "value".into()
    } else {
        s
    }
}

fn id_of(node: NodeId, endpoint: u8, cc: u16, property: &str) -> ValueId {
    ValueId {
        node,
        endpoint,
        cc,
        property: property.to_string(),
    }
}

/// The values a command carries. Commands that carry none give an empty list.
pub fn from_command(node: NodeId, endpoint: u8, cmd: &Command) -> Vec<ValueUpdate> {
    let id = |cc: u16, property: &str| ValueId {
        node,
        endpoint,
        cc,
        property: property.to_string(),
    };
    let mut out = Vec::new();
    match cmd {
        Command::Basic(basic::Command::Report(r)) if r.current <= 99 || r.current == 0xff => out
            .push(ValueUpdate {
                id: id(basic::ID, "current"),
                value: ValueKind::Level(r.current),
                unit: None,
                label: "Basic".into(),
                writable: true,
                rssi: None,
                user_id: None,
            }),
        Command::BinarySwitch(binary_switch::Command::Report(r)) if r.current != 0xfe => {
            out.push(ValueUpdate {
                id: id(binary_switch::ID, "current"),
                value: ValueKind::Bool(r.current != 0),
                unit: None,
                label: "Switch".into(),
                writable: true,
                rssi: None,
                user_id: None,
            })
        }
        Command::MultilevelSwitch(multilevel_switch::Command::Report(r)) if r.current != 0xfe => {
            out.push(ValueUpdate {
                id: id(multilevel_switch::ID, "current"),
                value: ValueKind::Level(r.current),
                unit: None,
                label: "Level".into(),
                writable: true,
                rssi: None,
                user_id: None,
            })
        }
        Command::MultilevelSensor(multilevel_sensor::Command::Report(r)) => {
            let t = tables::sensor_type(r.sensor_type);
            let scale = t.and_then(|t| t.scale(r.value.scale));
            let name = t
                .map(|t| t.name.to_string())
                .unwrap_or_else(|| format!("sensor_{}", r.sensor_type));
            out.push(ValueUpdate {
                id: id(multilevel_sensor::ID, &name),
                value: ValueKind::Number(r.value.to_f64()),
                unit: scale.map(|s| s.unit).filter(|u| !u.is_empty()),
                label: t.map(|t| t.label.to_string()).unwrap_or(name),
                writable: false,
                rssi: None,
                user_id: None,
            });
        }
        Command::Meter(meter::Command::Report(r)) => {
            let mut scale = r.value.scale | if r.scale_bit2 { 0x04 } else { 0 };
            if scale == 7 {
                if let Some(s2) = r.scale2 {
                    scale = 8 + s2;
                }
            }
            let t = tables::meter_type(r.meter_type);
            let s = t.and_then(|t| t.scale(scale));
            let tname = t
                .map(|t| t.name.to_string())
                .unwrap_or_else(|| format!("meter_{}", r.meter_type));
            let skey = s
                .map(|s| unit_key(s.unit, s.label))
                .unwrap_or_else(|| format!("scale_{scale}"));
            out.push(ValueUpdate {
                id: id(meter::ID, &format!("{tname}_{skey}")),
                value: ValueKind::Number(r.value.to_f64()),
                unit: s.map(|s| s.unit).filter(|u| !u.is_empty()),
                label: format!(
                    "{} {}",
                    t.map(|t| t.label).unwrap_or("Meter"),
                    s.map(|s| s.label).unwrap_or("")
                )
                .trim()
                .to_string(),
                writable: false,
                rssi: None,
                user_id: None,
            });
        }
        Command::Notification(notification::Command::Report(r)) => {
            if let (Some(ty), Some(event)) = (r.notification_type, r.event) {
                let t = tables::notification_type(ty);
                let tname = t
                    .map(|t| t.name.to_string())
                    .unwrap_or_else(|| format!("notification_{ty}"));
                let ev = t.and_then(|t| t.event(event));
                // Idle (event 0) clears the variable named in the first parameter byte.
                let variable = if event == 0 {
                    r.params
                        .first()
                        .and_then(|&p| t.and_then(|t| t.event(p)))
                        .map(|e| e.variable)
                } else {
                    ev.map(|e| e.variable)
                };
                let (prop, label) = match variable {
                    Some(v) if !v.is_empty() => (
                        format!("{tname}_{}", snake(v)),
                        format!("{} {}", t.map(|t| t.label).unwrap_or(""), v),
                    ),
                    _ => (
                        format!("{tname}_event"),
                        format!("{} event", t.map(|t| t.label).unwrap_or("Notification")),
                    ),
                };
                out.push(ValueUpdate {
                    id: id(notification::ID, &prop),
                    value: ValueKind::State {
                        id: event,
                        label: if event == 0 {
                            "Idle".into()
                        } else {
                            ev.map(|e| e.label.to_string())
                                .unwrap_or_else(|| format!("Event {event}"))
                        },
                    },
                    unit: None,
                    label: label.trim().to_string(),
                    writable: false,
                    rssi: None,
                    user_id: notification_user_id(ty, event, &r.params),
                });
            } else {
                out.push(ValueUpdate {
                    id: id(notification::ID, &format!("alarm_{}", r.v1_alarm_type)),
                    value: ValueKind::Number(f64::from(r.v1_alarm_level)),
                    unit: None,
                    label: format!("Alarm {}", r.v1_alarm_type),
                    writable: false,
                    rssi: None,
                    user_id: None,
                });
            }
        }
        Command::Battery(battery::Command::Report(r)) => {
            out.push(ValueUpdate {
                id: id(battery::ID, "level"),
                value: ValueKind::Number(if r.level == 0xff {
                    0.0
                } else {
                    f64::from(r.level.min(100))
                }),
                unit: Some("%"),
                label: "Battery".into(),
                writable: false,
                rssi: None,
                user_id: None,
            });
            out.push(ValueUpdate {
                id: id(battery::ID, "low"),
                value: ValueKind::Bool(r.level == 0xff),
                unit: None,
                label: "Battery low".into(),
                writable: false,
                rssi: None,
                user_id: None,
            });
        }
        Command::DoorLock(door_lock::Command::OperationReport(r)) => {
            let state = |property: &str, label: &str, id: u8, name: &str| ValueUpdate {
                id: id_of(node, endpoint, door_lock::ID, property),
                value: ValueKind::State {
                    id,
                    label: name.into(),
                },
                unit: None,
                label: label.into(),
                writable: false,
                rssi: None,
                user_id: None,
            };
            // The mode a moving bolt is heading for decides nothing yet: only
            // the current mode says whether the door is locked.
            out.push(ValueUpdate {
                id: id(door_lock::ID, "locked"),
                value: ValueKind::Bool(r.mode == 0xff),
                unit: None,
                label: "Locked".into(),
                writable: true,
                rssi: None,
                user_id: None,
            });
            out.push(state(
                "mode",
                "Lock mode",
                r.mode,
                door_lock_mode_label(r.mode),
            ));
            let bit = |n: u8| (r.door_condition >> n) & 1;
            out.push(state(
                "door",
                "Door",
                bit(0),
                if bit(0) == 0 { "open" } else { "closed" },
            ));
            out.push(state(
                "bolt",
                "Bolt",
                bit(1),
                if bit(1) == 0 { "locked" } else { "unlocked" },
            ));
            out.push(state(
                "latch",
                "Latch",
                bit(2),
                if bit(2) == 0 { "open" } else { "closed" },
            ));
        }
        Command::BinarySensor(binary_sensor::Command::Report(r)) => {
            let name = match r.sensor_type {
                Some(1) => "general_purpose",
                Some(2) => "smoke",
                Some(3) => "co",
                Some(4) => "co2",
                Some(5) => "heat",
                Some(6) => "water",
                Some(7) => "freeze",
                Some(8) => "tamper",
                Some(9) => "aux",
                Some(10) => "door_window",
                Some(11) => "tilt",
                Some(12) => "motion",
                Some(13) => "glass_break",
                _ => "any",
            };
            out.push(ValueUpdate {
                id: id(binary_sensor::ID, name),
                value: ValueKind::Bool(r.value != 0),
                unit: None,
                label: format!("Binary sensor {}", name.replace('_', " ")),
                writable: false,
                rssi: None,
                user_id: None,
            });
        }
        Command::Configuration(configuration::Command::Report(r)) => out.push(ValueUpdate {
            id: id(configuration::ID, &format!("parameter_{}", r.parameter)),
            value: ValueKind::Number(f64::from(r.value)),
            unit: None,
            label: format!("Parameter {}", r.parameter),
            writable: true,
            rssi: None,
            user_id: None,
        }),
        _ => {}
    }
    out
}

/// The command that sets a writable value, if there is one.
pub fn set_command(id: &ValueId, value: &ValueKind) -> Option<Command> {
    let level = |v: &ValueKind| -> Option<u8> {
        Some(match v {
            ValueKind::Bool(b) => {
                if *b {
                    0xff
                } else {
                    0
                }
            }
            ValueKind::Level(l) => *l,
            ValueKind::Number(n) if (0.0..=99.0).contains(n) => *n as u8,
            ValueKind::Number(n) if *n == 255.0 => 0xff,
            _ => return None,
        })
    };
    match (id.cc, id.property.as_str()) {
        (basic::ID, "current") => Some(
            basic::Set {
                value: level(value)?,
            }
            .into(),
        ),
        (binary_switch::ID, "current") => Some(
            binary_switch::Set {
                target: level(value)?.min(1) * 0xff,
                duration: None,
            }
            .into(),
        ),
        (multilevel_switch::ID, "current") => Some(
            multilevel_switch::Set {
                value: level(value)?,
                duration: None,
            }
            .into(),
        ),
        (door_lock::ID, "locked") => Some(
            door_lock::OperationSet {
                mode: if level(value)? == 0 { 0x00 } else { 0xff },
            }
            .into(),
        ),
        _ => None,
    }
}

/// The Get that refreshes a value after it was set.
pub fn get_command(id: &ValueId) -> Option<Command> {
    match id.cc {
        basic::ID => Some(basic::Get {}.into()),
        binary_switch::ID => Some(binary_switch::Get {}.into()),
        multilevel_switch::ID => Some(multilevel_switch::Get {}.into()),
        door_lock::ID => Some(door_lock::OperationGet {}.into()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensor_and_meter_values() {
        let c = Command::parse(&[0x31, 0x05, 0x01, 0x22, 0x00, 0xe1]).unwrap();
        let v = from_command(4, 0, &c);
        assert_eq!(v[0].id.property, "air_temperature");
        assert_eq!(v[0].unit, Some("°C"));
        assert_eq!(v[0].value, ValueKind::Number(22.5));
        assert_eq!(v[0].id.key(), "multilevel_sensor/air_temperature");
        let c = Command::parse(&[0x32, 0x02, 0x21, 0x62, 0x04, 0xd2]).unwrap();
        assert_eq!(from_command(4, 2, &c)[0].id.key(), "meter/electric_kwh/2");
    }

    #[test]
    fn notification_states() {
        let motion = Command::parse(&[0x71, 0x05, 0, 0, 0, 0xff, 0x07, 0x08, 0x00]).unwrap();
        let v = &from_command(3, 0, &motion)[0];
        assert_eq!(v.id.property, "home_security_motion_sensor_status");
        assert_eq!(
            v.value,
            ValueKind::State {
                id: 8,
                label: "Motion detection".into()
            }
        );
        let idle = Command::parse(&[0x71, 0x05, 0, 0, 0, 0xff, 0x07, 0x00, 0x01, 0x08]).unwrap();
        let v = &from_command(3, 0, &idle)[0];
        assert_eq!(v.id.property, "home_security_motion_sensor_status");
        assert!(matches!(v.value, ValueKind::State { id: 0, .. }));
    }

    #[test]
    fn door_lock_values() {
        // Secured, door closed, bolt locked, latch closed, no timeout.
        let c = Command::parse(&[0x62, 0x03, 0xff, 0x00, 0b101, 0xfe, 0xfe]).unwrap();
        let v = from_command(2, 0, &c);
        let get = |p: &str| v.iter().find(|u| u.id.property == p).unwrap();
        assert_eq!(get("locked").value, ValueKind::Bool(true));
        assert!(get("locked").writable);
        assert_eq!(get("locked").id.key(), "door_lock/locked");
        assert_eq!(
            get("mode").value,
            ValueKind::State {
                id: 0xff,
                label: "Secured".into()
            }
        );
        let label = |p: &str| match &get(p).value {
            ValueKind::State { label, .. } => label.clone(),
            other => panic!("{other:?}"),
        };
        assert_eq!(
            (label("door"), label("bolt"), label("latch")),
            ("closed".into(), "locked".into(), "closed".into())
        );
        // Unknown (a jammed bolt) is not locked.
        let c = Command::parse(&[0x62, 0x03, 0xfe, 0x00, 0b010, 0xfe, 0xfe, 0xff, 0x00]).unwrap();
        let v = from_command(2, 0, &c);
        assert_eq!(v[0].value, ValueKind::Bool(false));
        let id = v[0].id.clone();
        assert_eq!(
            set_command(&id, &ValueKind::Bool(true)).unwrap().encode(),
            vec![0x62, 0x01, 0xff]
        );
        assert_eq!(
            set_command(&id, &ValueKind::Bool(false)).unwrap().encode(),
            vec![0x62, 0x01, 0x00]
        );
        assert_eq!(get_command(&id).unwrap().encode(), vec![0x62, 0x02]);
    }

    #[test]
    fn access_control_notifications_name_the_slot_and_never_the_code() {
        // Keypad unlock by slot 3, as one byte.
        let c = Command::parse(&[0x71, 0x05, 0, 0, 0, 0xff, 0x06, 0x06, 0x01, 0x03]).unwrap();
        let v = &from_command(2, 0, &c)[0];
        assert_eq!(v.id.property, "access_control_event");
        assert_eq!(
            v.value,
            ValueKind::State {
                id: 6,
                label: "Keypad unlock operation".into()
            }
        );
        assert_eq!(v.user_id, Some(3));
        // The same as a whole User Code Report: slot 7, occupied, code 246810.
        let mut f = vec![0x71, 0x05, 0, 0, 0, 0xff, 0x06, 0x06, 0x0a];
        f.extend_from_slice(&[0x63, 0x03, 0x07, 0x01]);
        f.extend_from_slice(b"246810");
        let c = Command::parse(&f).unwrap();
        let v = &from_command(2, 0, &c)[0];
        assert_eq!(v.user_id, Some(7));
        assert!(!format!("{v:?}").contains("246810"));
        // A manual unlock names no slot; a jam is a state.
        let c = Command::parse(&[0x71, 0x05, 0, 0, 0, 0xff, 0x06, 0x02, 0x00]).unwrap();
        assert_eq!(from_command(2, 0, &c)[0].user_id, None);
        let c = Command::parse(&[0x71, 0x05, 0, 0, 0, 0xff, 0x06, 0x0b, 0x00]).unwrap();
        let v = &from_command(2, 0, &c)[0];
        assert_eq!(v.id.property, "access_control_lock_state");
        assert_eq!(notification_user_id(0x07, 0x06, &[3]), None);
        assert_eq!(notification_user_id(0x06, 0x22, &[0x01, 0x2c]), Some(300));
        assert_eq!(
            notification_user_id(0x06, 0x06, &[0x63, 0x0d, 1, 0x01, 0x2c, 1, 4, 1, 2, 3, 4]),
            Some(300)
        );
    }

    #[test]
    fn set_commands() {
        let id = ValueId {
            node: 2,
            endpoint: 0,
            cc: 0x25,
            property: "current".into(),
        };
        assert_eq!(
            set_command(&id, &ValueKind::Bool(true)).unwrap().encode(),
            vec![0x25, 0x01, 0xff]
        );
        let id = ValueId {
            node: 2,
            endpoint: 0,
            cc: 0x26,
            property: "current".into(),
        };
        assert_eq!(
            set_command(&id, &ValueKind::Number(42.0)).unwrap().encode(),
            vec![0x26, 0x01, 42]
        );
        let id = ValueId {
            node: 2,
            endpoint: 0,
            cc: 0x31,
            property: "air_temperature".into(),
        };
        assert!(set_command(&id, &ValueKind::Number(1.0)).is_none());
    }
}
