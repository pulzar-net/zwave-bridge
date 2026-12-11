//! Locks: Door Lock operation and User Code slots.
//!
//! A user code is a credential. This module takes one as a [`Secret`],
//! sends it to the lock and forgets it: no code is logged, stored or put in
//! an error, and nothing here returns one. Slots are named by number only.

use crate::controller::{Controller, Inbound, Supervised};
use crate::{Error, NodeId};
use std::time::Duration;
use tracing::{debug, info};
use zwave_cc::{battery, door_lock, supervision, user_code, user_codes, Command, Secret};

/// The Door Lock mode of a locked door.
pub const LOCK_SECURED: u8 = 0xff;
/// The Door Lock mode of an unlocked door.
pub const LOCK_UNSECURED: u8 = 0x00;

/// How long a lock that answered Working is waited on for its final status.
const MOTOR_WAIT: Duration = Duration::from_secs(10);
/// How long the lock's own report of its bolt is waited for before it is asked.
const REPORT_WAIT: Duration = Duration::from_millis(1500);
/// How often a lock without a final status is asked where its bolt is.
const MODE_POLLS: u32 = 4;

/// What a user code slot holds. The code itself is never reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserCodeStatus {
    /// Empty.
    Available,
    /// A code that opens the lock.
    Occupied,
    /// A code that is set but switched off.
    Disabled,
    /// A code that sends a notification and does not open the lock.
    Messaging,
    /// A code that toggles passage mode.
    PassageMode,
    /// The lock has no such slot.
    NotAvailable,
    /// A status this stack does not know.
    Other(u8),
}

impl UserCodeStatus {
    /// From the status byte.
    pub fn from_u8(b: u8) -> Self {
        match b {
            0 => UserCodeStatus::Available,
            1 => UserCodeStatus::Occupied,
            2 => UserCodeStatus::Disabled,
            3 => UserCodeStatus::Messaging,
            4 => UserCodeStatus::PassageMode,
            0xfe => UserCodeStatus::NotAvailable,
            b => UserCodeStatus::Other(b),
        }
    }

    /// A snake-case name.
    pub fn as_str(self) -> &'static str {
        match self {
            UserCodeStatus::Available => "available",
            UserCodeStatus::Occupied => "occupied",
            UserCodeStatus::Disabled => "disabled",
            UserCodeStatus::Messaging => "messaging",
            UserCodeStatus::PassageMode => "passage_mode",
            UserCodeStatus::NotAvailable => "not_available",
            UserCodeStatus::Other(_) => "other",
        }
    }
}

/// Checks a user code: 4 to 10 characters. With `keys` (the lock's User
/// Code version 2 capabilities, from the interview), the code must use
/// only those; otherwise it is ASCII digits only. The error never holds
/// the code.
fn check_code(code: &Secret, keys: Option<&std::collections::BTreeSet<u8>>) -> Result<(), Error> {
    if !(4..=10).contains(&code.len()) {
        return Err(Error::Invalid("a user code is 4 to 10 characters".into()));
    }
    match keys {
        Some(keys) if !code.expose().iter().all(|b| keys.contains(b)) => Err(Error::Invalid(
            "a user code uses a key the lock does not list".into(),
        )),
        None if !code.expose().iter().all(u8::is_ascii_digit) => {
            Err(Error::Invalid("a user code is 4 to 10 digits".into()))
        }
        _ => Ok(()),
    }
}

impl Controller {
    fn lock_support(&self, node: NodeId, endpoint: u8, cc: u16) -> Result<(u8, bool), Error> {
        let found = self
            .with_node(node, |r| {
                r.endpoints
                    .get(&endpoint)
                    .map(|e| (e.version(cc), e.supports(supervision::ID)))
            })
            .ok_or(Error::UnknownNode(node))?;
        match found {
            Some((v, supervised)) if v > 0 => Ok((v, supervised)),
            _ => Err(Error::NoSupport(node)),
        }
    }

    /// Asks a lock for its state (Door Lock Operation Get). The report also
    /// arrives as values: `door_lock/locked`, `mode`, `door`, `bolt`, `latch`.
    pub async fn door_lock_state(
        &self,
        node: NodeId,
        endpoint: u8,
    ) -> Result<door_lock::OperationReport, Error> {
        self.lock_support(node, endpoint, door_lock::ID)?;
        self.req(node, endpoint, door_lock::OperationGet {}, |c| match c {
            Command::DoorLock(door_lock::Command::OperationReport(r)) => Some(r.clone()),
            _ => None,
        })
        .await
    }

    /// Locks ([`LOCK_SECURED`]) or unlocks ([`LOCK_UNSECURED`]) a door, or
    /// sets another Door Lock mode, and returns the lock's state once the
    /// bolt is there.
    ///
    /// The command goes out with Supervision where the lock has it, so a
    /// lock that refuses or jams gives [`Error::Failed`]. Either way the
    /// state is read back, and a bolt that did not reach the mode gives
    /// [`Error::Failed`] too.
    pub async fn set_door_lock(
        &self,
        node: NodeId,
        endpoint: u8,
        mode: u8,
    ) -> Result<door_lock::OperationReport, Error> {
        let (_, supervised) = self.lock_support(node, endpoint, door_lock::ID)?;
        let set: Command = door_lock::OperationSet { mode }.into();
        // The timed modes fall back on their own, so only the two plain
        // modes are checked against what the bolt reports.
        let checked = matches!(mode, LOCK_SECURED | LOCK_UNSECURED);
        // A lock reports its bolt to the lifeline when it moves. Listen for
        // that from before the command: asking at once would cross the
        // lock's own reports on the air.
        let (_g, mut reports) = self.subscribe(node, move |i| {
            matches!(i, Inbound::Command { endpoint: ep, command: Command::DoorLock(door_lock::Command::OperationReport(_)), .. } if *ep == endpoint)
        });
        let mut polls = MODE_POLLS;
        if supervised {
            match self
                .supervise(node, endpoint, &set, Some(MOTOR_WAIT))
                .await?
            {
                Supervised::Success => polls = 1,
                Supervised::Working => {}
            }
        } else {
            self.send(node, endpoint, &set).await?;
        }
        let settle = tokio::time::Instant::now() + REPORT_WAIT;
        while let Ok(Some(Inbound::Command {
            command: Command::DoorLock(door_lock::Command::OperationReport(r)),
            ..
        })) = tokio::time::timeout_at(settle, reports.recv()).await
        {
            if !checked || r.mode == mode {
                info!(node, mode, "door lock mode set");
                return Ok(r);
            }
        }
        drop(_g);
        for poll in 1..=polls {
            let r = self.door_lock_state(node, endpoint).await?;
            if !checked || r.mode == mode {
                info!(node, mode, "door lock mode set");
                return Ok(r);
            }
            if poll < polls {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
        debug!(node, mode, "the bolt did not reach the mode");
        Err(Error::Failed(node))
    }

    /// The number of user code slots the lock has, from the interview.
    pub fn user_code_slots(&self, node: NodeId) -> Option<u16> {
        self.with_node(node, |r| r.root().caps.user_codes).flatten()
    }

    fn check_slot(&self, node: NodeId, slot: u16, version: u8) -> Result<(), Error> {
        let max = self.user_code_slots(node);
        if slot == 0 || max.is_some_and(|m| slot > m) || (slot > 255 && version < 2) {
            return Err(Error::Invalid(format!(
                "user code slot {slot} is out of range{}",
                max.map(|m| format!(" (1 to {m})")).unwrap_or_default()
            )));
        }
        Ok(())
    }

    /// The command that writes one slot: the Set of version 1 for a
    /// version 1 lock, the extended one from version 2 on and for slots
    /// past 255. zwave-js chooses the same way, so a lock gets the frames
    /// it has met before.
    fn user_code_set(version: u8, slot: u16, status: u8, code: Secret) -> Command {
        match u8::try_from(slot) {
            Ok(user_id) if version < 2 => user_code::Set {
                user_id,
                status,
                code,
            }
            .into(),
            _ => {
                let (count, entries) = user_codes::encode_entries(&[user_codes::Entry {
                    user_id: slot,
                    status,
                    code,
                }]);
                user_code::ExtendedSet { count, entries }.into()
            }
        }
    }

    /// Sets the code of a slot (occupied, enabled). `code` is 4 to 10
    /// characters: ASCII digits, or where the lock lists other keys in its
    /// User Code version 2 capabilities, one of those. A lock that refuses
    /// it, for one because another slot holds the same code, gives
    /// [`Error::Failed`].
    ///
    /// With Supervision the lock's own verdict is the answer. Without it the
    /// slot is read back and compared.
    pub async fn set_user_code(&self, node: NodeId, slot: u16, code: &Secret) -> Result<(), Error> {
        let (version, supervised) = self.lock_support(node, 0, user_code::ID)?;
        self.check_slot(node, slot, version)?;
        let keys = (version >= 2)
            .then(|| self.with_node(node, |r| r.root().caps.user_code_keys.clone()))
            .flatten()
            .flatten();
        check_code(code, keys.as_ref())?;
        let set = Self::user_code_set(version, slot, 1, code.clone());
        if supervised {
            self.supervise(node, 0, &set, Some(MOTOR_WAIT)).await?;
        } else {
            self.send(node, 0, &set).await?;
            let (status, stored) = self.user_code_report(node, slot).await?;
            if status != 1 || without_padding(stored.expose()) != code.expose() {
                debug!(node, slot, "the lock did not store the user code");
                return Err(Error::Failed(node));
            }
        }
        info!(node, slot, "user code set");
        Ok(())
    }

    /// Clears a slot, or every slot with `slot` 0.
    pub async fn clear_user_code(&self, node: NodeId, slot: u16) -> Result<(), Error> {
        let (version, supervised) = self.lock_support(node, 0, user_code::ID)?;
        if slot != 0 {
            self.check_slot(node, slot, version)?;
        }
        // An empty slot is written with a code of four zero bytes in
        // version 1, and with no code in the extended form.
        let empty = if version < 2 && slot <= 255 {
            Secret::from(vec![0u8; 4])
        } else {
            Secret::default()
        };
        let set = Self::user_code_set(version, slot, 0, empty);
        if supervised {
            self.supervise(node, 0, &set, Some(MOTOR_WAIT)).await?;
        } else {
            self.send(node, 0, &set).await?;
            if slot != 0 && self.user_code_report(node, slot).await?.0 != 0 {
                debug!(node, slot, "the lock did not clear the user code");
                return Err(Error::Failed(node));
            }
        }
        info!(node, slot, "user code cleared");
        Ok(())
    }

    /// What a slot holds. The code is read from the lock and dropped here.
    pub async fn user_code_status(&self, node: NodeId, slot: u16) -> Result<UserCodeStatus, Error> {
        let (version, _) = self.lock_support(node, 0, user_code::ID)?;
        self.check_slot(node, slot, version)?;
        let (status, _code) = self.user_code_report(node, slot).await?;
        Ok(UserCodeStatus::from_u8(status))
    }

    async fn user_code_report(&self, node: NodeId, slot: u16) -> Result<(u8, Secret), Error> {
        match u8::try_from(slot) {
            Ok(user_id) => {
                self.req(node, 0, user_code::Get { user_id }, move |c| match c {
                    Command::UserCode(user_code::Command::Report(r)) if r.user_id == user_id => {
                        Some((r.status, r.code.clone()))
                    }
                    _ => None,
                })
                .await
            }
            Err(_) => {
                let get = user_code::ExtendedGet {
                    user_id: slot,
                    report_more: false,
                };
                self.req(node, 0, get, move |c| match c {
                    Command::UserCode(user_code::Command::ExtendedReport(r)) => {
                        let (entries, _) = user_codes::decode_entries(r.count, r.entries.expose())?;
                        entries
                            .into_iter()
                            .find(|e| e.user_id == slot)
                            .map(|e| (e.status, e.code))
                    }
                    _ => None,
                })
                .await
            }
        }
    }

    /// Asks a node for its battery level, 0 to 100 (0 when it reports
    /// "low"). The report also arrives as the `battery/level` value.
    pub async fn battery_level(&self, node: NodeId) -> Result<u8, Error> {
        self.lock_support(node, 0, battery::ID)?;
        self.req(node, 0, battery::Get {}, |c| match c {
            Command::Battery(battery::Command::Report(r)) => {
                Some(if r.level == 0xff { 0 } else { r.level.min(100) })
            }
            _ => None,
        })
        .await
    }
}

/// A code as a lock reports it, without the zero bytes or line ends some
/// locks pad it with (zwave-js drops the same).
fn without_padding(code: &[u8]) -> &[u8] {
    let end = code
        .iter()
        .rposition(|b| !matches!(b, 0 | b'\r' | b'\n'))
        .map_or(0, |i| i + 1);
    &code[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn padding_after_a_reported_code_is_dropped() {
        assert_eq!(without_padding(b"1234\0\0\0\0\0\0"), b"1234");
        assert_eq!(without_padding(b"1234\r\n"), b"1234");
        assert_eq!(without_padding(b"1204"), b"1204");
        assert_eq!(without_padding(&[0, 0, 0, 0]), b"");
    }

    #[test]
    fn codes_are_checked_without_being_quoted() {
        assert!(check_code(&"1234".into(), None).is_ok());
        assert!(check_code(&"1234567890".into(), None).is_ok());
        for bad in ["123", "12345678901", "12a4", ""] {
            let e = check_code(&bad.into(), None).unwrap_err().to_string();
            assert!(!e.contains(bad) || bad.is_empty(), "{e}");
        }
    }

    #[test]
    fn a_version_2_lock_s_keys_replace_the_digits_only_check() {
        let keys: std::collections::BTreeSet<u8> =
            ('0'..='9').chain(['*', '#']).map(|c| c as u8).collect();
        assert!(check_code(&"12*#".into(), Some(&keys)).is_ok());
        let e = check_code(&"12a4".into(), Some(&keys))
            .unwrap_err()
            .to_string();
        assert!(!e.contains("12a4"), "{e}");
        // Without reported keys, only digits are accepted even for a code
        // that would be valid elsewhere.
        assert!(check_code(&"12*#".into(), None).is_err());
    }

    #[test]
    fn version_2_and_slots_past_255_use_the_extended_set() {
        let c = Controller::user_code_set(1, 3, 1, "2468".into());
        assert_eq!(c.encode(), [0x63, 0x01, 3, 1, b'2', b'4', b'6', b'8']);
        // The same frames zwave-js sends a version 2 lock (see the vectors
        // user_code.extended_user_code_set/*).
        let c = Controller::user_code_set(2, 1, 1, "1234".into());
        assert_eq!(hex::encode(c.encode()), "630b010001010431323334");
        let c = Controller::user_code_set(2, 7, 0, Secret::default());
        assert_eq!(hex::encode(c.encode()), "630b0100070000");
        let c = Controller::user_code_set(2, 300, 1, "2468".into());
        assert_eq!(
            c.encode(),
            [0x63, 0x0b, 1, 0x01, 0x2c, 1, 4, b'2', b'4', b'6', b'8']
        );
        assert!(!format!("{c:?}").contains("50, 52"));
    }
}
