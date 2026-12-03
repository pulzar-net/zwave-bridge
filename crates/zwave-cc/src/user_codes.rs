//! The entry lists of User Code version 2's extended commands
//! ([`user_code::ExtendedSet`](crate::user_code::ExtendedSet) and
//! [`user_code::ExtendedReport`](crate::user_code::ExtendedReport)), written
//! by hand because they repeat.

use crate::Secret;

/// One user code slot in an extended command.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Entry {
    /// The slot (user id), from 1.
    pub user_id: u16,
    /// The slot's status: 0 available, 1 occupied, 2 disabled, 3 messaging, 4 passage mode.
    pub status: u8,
    /// The code, 4 to 10 ASCII characters; empty for an available slot.
    pub code: Secret,
}

/// Encodes entries for [`user_code::ExtendedSet`](crate::user_code::ExtendedSet):
/// the `count` and `entries` fields.
pub fn encode_entries(entries: &[Entry]) -> (u8, Secret) {
    let mut w = Vec::new();
    for e in entries.iter().take(255) {
        w.extend_from_slice(&e.user_id.to_be_bytes());
        w.push(e.status);
        let code = &e.code.expose()[..e.code.len().min(15)];
        w.push(code.len() as u8);
        w.extend_from_slice(code);
    }
    (entries.len().min(255) as u8, Secret::from(w))
}

/// Encodes an [`user_code::ExtendedReport`](crate::user_code::ExtendedReport)'s
/// `count` and `entries` fields: the entries, then the next occupied user id.
pub fn encode_report(entries: &[Entry], next_user_id: u16) -> (u8, Secret) {
    let (count, body) = encode_entries(entries);
    let mut w = body.expose().to_vec();
    w.extend_from_slice(&next_user_id.to_be_bytes());
    (count, Secret::from(w))
}

/// Decodes `count` entries and what follows them (the next user id of a
/// report, if present). `None` when the bytes end early.
pub fn decode_entries(count: u8, bytes: &[u8]) -> Option<(Vec<Entry>, Option<u16>)> {
    let mut out = Vec::with_capacity(usize::from(count));
    let mut p = bytes;
    for _ in 0..count {
        let (head, rest) = p.split_at_checked(4)?;
        let len = usize::from(head[3] & 0x0f);
        let (code, rest) = rest.split_at_checked(len)?;
        out.push(Entry {
            user_id: u16::from_be_bytes([head[0], head[1]]),
            status: head[2],
            code: Secret::from(code),
        });
        p = rest;
    }
    let next = match p {
        [hi, lo, ..] => Some(u16::from_be_bytes([*hi, *lo])),
        _ => None,
    };
    Some((out, next))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_round_trip() {
        let entries = vec![
            Entry {
                user_id: 1,
                status: 1,
                code: "1234".into(),
            },
            Entry {
                user_id: 300,
                status: 0,
                code: Secret::default(),
            },
        ];
        let (count, body) = encode_report(&entries, 7);
        assert_eq!(count, 2);
        assert_eq!(
            body.expose(),
            [0, 1, 1, 4, b'1', b'2', b'3', b'4', 1, 44, 0, 0, 0, 7]
        );
        assert_eq!(
            decode_entries(count, body.expose()),
            Some((entries, Some(7)))
        );
        // Truncated input is refused, not a panic.
        assert_eq!(decode_entries(2, &[0, 1, 1, 4, b'1']), None);
        assert_eq!(decode_entries(1, &[0, 1, 1]), None);
    }
}
