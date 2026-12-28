//! Who may come in, and how much of it. Everything here is decided from the head of a request,
//! before its body is read.

use http::{header, HeaderMap, StatusCode};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Instant;
use tokio::sync::watch;

use crate::secrets::OwnKey;

/// Each one includes those before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    Read,
    /// Saves graphics, and asks for them to go on air. An operator answers.
    Prepare,
    /// Puts graphics on air by itself. Never part of a key.
    Air,
}

const TOKEN_PREFIX: &str = "aether_";
/// How often one client may knock: this many at once, and then so many a second.
const BURST: f64 = 60.0;
const PER_SECOND: f64 = 20.0;

/// The key as the server keeps it: enough to know the token again, not enough to say it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Key {
    hash: [u8; 32],
    may: Permission,
}

impl Key {
    fn of(token: &str, may: Permission) -> Self {
        Self { hash: Sha256::digest(token.as_bytes()).into(), may }
    }

    /// Takes the same time wherever the first difference is.
    fn is(&self, token: &str) -> bool {
        let presented: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        self.hash.iter().zip(presented).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
    }
}

pub struct Door {
    kept: OwnKey,
    key: watch::Sender<Option<Key>>,
    /// Held while the key changes, in Windows and here.
    in_windows: Mutex<InWindows>,
    bucket: Mutex<(f64, Instant)>,
}

#[derive(Clone, Copy, PartialEq)]
enum InWindows {
    /// Nobody has looked yet.
    Unread,
    AsHere,
    /// An old key that Windows did not delete. It must not come in again.
    Leftover,
}

/// One who came in. `is_revoked` ends what is still being done for them.
pub struct Pass {
    pub may: Permission,
    key: watch::Receiver<Option<Key>>,
}

/// The key that somebody came in with. Says at once whether it is still the one, also before
/// `is_revoked` had its turn.
#[derive(Clone)]
pub struct HeldKey(watch::Receiver<Option<Key>>);

impl HeldKey {
    pub fn is_good(&self) -> bool {
        // The door is gone: so is the key.
        self.0.has_changed().is_ok_and(|is_changed| !is_changed)
    }
}

impl std::fmt::Debug for HeldKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HeldKey")
    }
}

impl Pass {
    pub fn key(&self) -> HeldKey {
        HeldKey(self.key.clone())
    }

    pub async fn is_revoked(&mut self) {
        // The door is gone: so is the key.
        let _ = self.key.changed().await;
    }
}

impl Door {
    pub fn new(kept: OwnKey) -> Self {
        Self { kept, key: watch::Sender::new(None), in_windows: Mutex::new(InWindows::Unread), bucket: Mutex::new((BURST, Instant::now())) }
    }

    /// Reads the key that Windows keeps. Before that nobody comes in.
    pub fn open(&self) -> Result<(), String> {
        let mut in_windows = self.in_windows.lock();
        match *in_windows {
            InWindows::Unread => {
                let key = self.kept.read()?.as_deref().and_then(parse);
                self.key.send_replace(key);
                *in_windows = InWindows::AsHere;
                Ok(())
            }
            InWindows::AsHere => Ok(()),
            InWindows::Leftover => self.forget(&mut in_windows),
        }
    }

    fn forget(&self, in_windows: &mut InWindows) -> Result<(), String> {
        let gone = self.kept.delete();
        *in_windows = if gone.is_ok() { InWindows::AsHere } else { InWindows::Leftover };
        gone.map_err(|why| {
            format!(
                "Windows did not delete the old key, so it will work again the next time Aether starts. \
                 Until then nobody comes in. Try Revoke again, or delete it in the Credential Manager of Windows. ({why})"
            )
        })
    }

    /// A new key. The old one stops working at once. This is the only time that the token is told.
    pub fn new_token(&self, may: Permission) -> Result<String, String> {
        let may = may.min(Permission::Prepare);
        let mut in_windows = self.in_windows.lock();
        let bytes: [u8; 32] = rand::random();
        let token = format!("{TOKEN_PREFIX}{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
        // First out with the old one: a failure below must not leave it working.
        self.key.send_replace(None);
        if let Err(why) = self.kept.write(&format!("{}:{token}", if may == Permission::Read { "read" } else { "prepare" })) {
            // Nor after a restart.
            self.forget(&mut in_windows)?;
            return Err(format!("Windows did not keep the new key. There is no key now. ({why})"));
        }
        *in_windows = InWindows::AsHere;
        self.key.send_replace(Some(Key::of(&token, may)));
        Ok(token)
    }

    /// Nobody comes in any more, also when Windows does not let go of the key.
    pub fn revoke(&self) -> Result<(), String> {
        let mut in_windows = self.in_windows.lock();
        self.key.send_replace(None);
        self.forget(&mut in_windows)
    }

    /// What the key may do, if there is one. Reads it from Windows when nobody has yet.
    pub fn permission(&self) -> Result<Option<Permission>, String> {
        self.open()?;
        Ok(self.key.borrow().map(|key| key.may))
    }

    /// `Host`, `Origin`, token: in this order, so that a page in a browser learns nothing about the key.
    pub fn admit(&self, headers: &HeaderMap, port: u16) -> Result<Pass, StatusCode> {
        let host = only(headers, header::HOST).ok_or(StatusCode::BAD_REQUEST)?;
        if ![format!("127.0.0.1:{port}"), format!("localhost:{port}")].iter().any(|own| own.eq_ignore_ascii_case(host)) {
            return Err(StatusCode::FORBIDDEN);
        }
        // Only browsers send one, and no page has any business here.
        if headers.contains_key(header::ORIGIN) {
            return Err(StatusCode::FORBIDDEN);
        }
        let token = only(headers, header::AUTHORIZATION)
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, token)| token.trim())
            .ok_or(StatusCode::UNAUTHORIZED)?;
        // Look and listen in one: a key that goes right after this is still noticed.
        let mut key = self.key.subscribe();
        let may = key.borrow_and_update().filter(|key| key.is(token)).map(|key| key.may).ok_or(StatusCode::UNAUTHORIZED)?;
        Ok(Pass { may, key })
    }

    /// `false`: too many in a short time.
    pub fn has_room(&self) -> bool {
        self.has_room_at(Instant::now())
    }

    fn has_room_at(&self, now: Instant) -> bool {
        let mut bucket = self.bucket.lock();
        let (left, since) = *bucket;
        let left = (left + now.saturating_duration_since(since).as_secs_f64() * PER_SECOND).min(BURST);
        *bucket = (if left >= 1.0 { left - 1.0 } else { left }, now);
        left >= 1.0
    }
}

/// A header that is there once. Two of them mean that somebody plays tricks.
fn only(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    let mut all = headers.get_all(name).iter();
    let first = all.next()?;
    if all.next().is_some() { None } else { first.to_str().ok() }
}

/// `prepare:aether_…`: what the key may do is kept with it, so that the two never part.
fn parse(kept: &str) -> Option<Key> {
    let (may, token) = kept.split_once(':')?;
    let may = match may {
        "read" => Permission::Read,
        "prepare" => Permission::Prepare,
        _ => return None,
    };
    (token.len() == TOKEN_PREFIX.len() + 64 && token.starts_with(TOKEN_PREFIX)).then(|| Key::of(token, may))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn head(fields: &[(&'static str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in fields {
            headers.append(*name, value.parse().unwrap());
        }
        headers
    }

    fn door() -> (Door, String) {
        let door = Door::new(OwnKey::in_memory());
        door.open().unwrap();
        let token = door.new_token(Permission::Prepare).unwrap();
        (door, token)
    }

    fn after_a_restart(door: Door) -> Door {
        Door::new(door.kept)
    }

    #[test]
    fn only_the_right_host_without_an_origin_and_with_the_token_comes_in() {
        let (door, token) = door();
        let bearer = format!("Bearer {token}");
        let ask = |fields: &[(&'static str, &str)]| door.admit(&head(fields), 4383).map(|pass| pass.may).map_err(|code| code.as_u16());
        assert_eq!(ask(&[("host", "127.0.0.1:4383"), ("authorization", &bearer)]), Ok(Permission::Prepare));
        assert_eq!(ask(&[("host", "LocalHost:4383"), ("authorization", &format!("bearer {token}"))]), Ok(Permission::Prepare));

        for host in ["evil.example:4383", "127.0.0.1", "127.0.0.1:80", "127.0.0.1.evil.example:4383", "localhost:4383@evil.example", ""] {
            assert_eq!(ask(&[("host", host), ("authorization", &bearer)]), Err(403), "{host}");
        }
        assert_eq!(ask(&[("authorization", &bearer)]), Err(400));
        assert_eq!(ask(&[("host", "127.0.0.1:4383"), ("host", "evil.example"), ("authorization", &bearer)]), Err(400));
        for origin in ["https://evil.example", "http://127.0.0.1:4383", "http://localhost:4383", "null", ""] {
            assert_eq!(ask(&[("host", "127.0.0.1:4383"), ("origin", origin), ("authorization", &bearer)]), Err(403), "{origin}");
        }

        let short = &bearer[..bearer.len() - 1];
        for wrong in ["", "Bearer", "Bearer ", "Basic x", short, &token, &format!("{bearer}0"), &format!("Bearer {}", token.to_uppercase())] {
            assert_eq!(ask(&[("host", "127.0.0.1:4383"), ("authorization", wrong)]), Err(401), "{wrong}");
        }
        assert_eq!(ask(&[("host", "127.0.0.1:4383")]), Err(401));
        assert_eq!(ask(&[("host", "127.0.0.1:4383"), ("authorization", &bearer), ("authorization", "Bearer x")]), Err(401));
    }

    #[tokio::test]
    async fn a_revoked_or_replaced_key_ends_at_once_also_for_those_who_are_in() {
        for replaced in [false, true] {
            let (door, token) = door();
            let headers = head(&[("host", "127.0.0.1:4383"), ("authorization", &format!("Bearer {token}"))]);
            let mut pass = door.admit(&headers, 4383).unwrap();
            assert!(tokio::time::timeout(Duration::from_millis(30), pass.is_revoked()).await.is_err(), "still good");
            let key = pass.key();
            assert!(key.is_good());
            if replaced {
                assert_ne!(door.new_token(Permission::Read).unwrap(), token);
            } else {
                door.revoke().unwrap();
            }
            assert!(!key.is_good() && !pass.key().is_good(), "known at once");
            tokio::time::timeout(Duration::from_millis(30), pass.is_revoked()).await.expect("noticed");
            assert_eq!(door.admit(&headers, 4383).map(|p| p.may).unwrap_err(), 401);
            let door = after_a_restart(door);
            door.open().unwrap();
            assert_eq!(door.admit(&headers, 4383).map(|p| p.may).unwrap_err(), 401, "nor after a restart");
        }
    }

    #[test]
    fn the_key_and_what_it_may_do_survive_a_restart_and_nothing_else_is_a_key() {
        for may in [Permission::Read, Permission::Prepare] {
            let (door, _) = door();
            let token = door.new_token(may).unwrap();
            let door = after_a_restart(door);
            assert_eq!(door.permission(), Ok(Some(may)));
            let headers = head(&[("host", "127.0.0.1:4383"), ("authorization", &format!("Bearer {token}"))]);
            assert_eq!(door.admit(&headers, 4383).unwrap().may, may);
        }
        // No key can take a graphic by itself, whoever asks for it or writes it in Windows.
        let (door, _) = door();
        door.new_token(Permission::Air).unwrap();
        assert_eq!(door.permission(), Ok(Some(Permission::Prepare)));
        let good = format!("aether_{}", "0".repeat(64));
        for odd in [format!("air:{good}"), good.clone(), "prepare:".into(), "prepare:aether_".into(), "prepare:x".into()] {
            assert_eq!(parse(&odd), None, "{odd}");
        }
        assert!(parse(&format!("read:{good}")).is_some());
    }

    #[test]
    fn a_key_that_windows_does_not_keep_does_not_work_and_neither_does_the_old_one() {
        let (kept, fail) = OwnKey::that_can_fail();
        let door = Door::new(kept);
        let old = door.new_token(Permission::Prepare).unwrap();
        let headers = head(&[("host", "127.0.0.1:4383"), ("authorization", &format!("Bearer {old}"))]);
        fail(true, false);
        assert!(door.new_token(Permission::Prepare).unwrap_err().contains("There is no key now"));
        assert!(door.admit(&headers, 4383).is_err());
        let door = after_a_restart(door);
        door.open().unwrap();
        assert!(door.admit(&headers, 4383).is_err(), "nor after a restart");
    }

    #[test]
    fn a_key_that_windows_does_not_let_go_stays_out_and_the_operator_is_told() {
        for revoked in [true, false] {
            let (kept, fail) = OwnKey::that_can_fail();
            let door = Door::new(kept);
            let old = door.new_token(Permission::Prepare).unwrap();
            let headers = head(&[("host", "127.0.0.1:4383"), ("authorization", &format!("Bearer {old}"))]);
            fail(true, true);
            let why = if revoked { door.revoke().unwrap_err() } else { door.new_token(Permission::Read).unwrap_err() };
            assert!(why.contains("the next time Aether starts"), "{why}");
            // The module off and on again.
            assert!(door.open().is_err() && door.permission().is_err() && door.admit(&headers, 4383).is_err());
            fail(false, false);
            door.open().unwrap();
            assert!(door.admit(&headers, 4383).is_err());
            let door = after_a_restart(door);
            assert_eq!(door.permission(), Ok(None), "it is gone from Windows too");
        }
    }

    #[test]
    fn a_flood_is_held_back_and_a_pause_makes_room_again() {
        let (door, _) = door();
        let start = Instant::now();
        assert_eq!((0..200).filter(|_| door.has_room_at(start)).count(), BURST as usize);
        let later = start + Duration::from_secs(1);
        assert_eq!((0..200).filter(|_| door.has_room_at(later)).count(), PER_SECOND as usize);
    }
}
