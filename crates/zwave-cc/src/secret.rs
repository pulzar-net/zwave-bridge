//! Bytes that are a credential (a user code) and must not reach a log.

/// Credential bytes, such as a lock's user code. `Debug` prints
/// `<redacted>`, so a command that carries one can be logged without
/// leaking it. Read the bytes on purpose, with [`Secret::expose`].
#[derive(Clone, PartialEq, Eq, Hash, Default)]
pub struct Secret(Vec<u8>);

impl Secret {
    /// The bytes. Never log or publish them.
    pub fn expose(&self) -> &[u8] {
        &self.0
    }

    /// The number of bytes.
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// Whether there are no bytes.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

impl From<Vec<u8>> for Secret {
    fn from(v: Vec<u8>) -> Self {
        Secret(v)
    }
}

impl From<&[u8]> for Secret {
    fn from(v: &[u8]) -> Self {
        Secret(v.to_vec())
    }
}

impl From<&str> for Secret {
    fn from(v: &str) -> Self {
        Secret(v.as_bytes().to_vec())
    }
}

impl std::ops::Deref for Secret {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_never_shows_the_bytes() {
        let s = Secret::from("246810");
        assert_eq!(format!("{s:?}"), "<redacted>");
        let set = crate::user_code::Set {
            user_id: 3,
            status: 1,
            code: s,
        };
        let text = format!("{set:?} {:?}", crate::Command::from(set.clone()));
        assert!(
            !text.contains("246810") && !text.contains("50, 52"),
            "{text}"
        );
        assert!(text.contains("user_id: 3"));
        assert_eq!(set.code.expose(), b"246810");
    }
}
