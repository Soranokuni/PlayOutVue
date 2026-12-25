//! The keys Aether holds, in Windows Credential Manager under the account that runs it.
//!
//! A key goes in and is used by the Rust side; it never comes back to the window, a log line or a
//! file. The window can ask whether there is one, set a new one, or delete it.
//!
//! Aether 3.x kept them as plain text in two places: `runtime_config.json` and the `settings` of
//! the window's localStorage. Both are moved here. A key leaves its old place only after it was
//! read back from the new one, so an interruption anywhere leaves at least one good copy, and the
//! next start goes on from there.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::runtime_settings::RuntimeSettingsState;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Secret {
    /// PlayoutTranscode `server.api_token`, sent as `X-Api-Token`.
    IngestorApiToken,
    /// The key of the AI designer.
    AiApiKey,
}

impl Secret {
    pub const ALL: [Secret; 2] = [Secret::IngestorApiToken, Secret::AiApiKey];

    /// The name in Credential Manager. scripts/suite-common.ps1 knows it too.
    fn target(self) -> String {
        let name = match self {
            Secret::IngestorApiToken => "ingestorApiToken",
            Secret::AiApiKey => "aiApiKey",
        };
        format!("{}/{}", crate::app_identity::identifier(), name)
    }
}

/// Where keys are kept. The errors never hold the key.
trait Vault: Send + Sync {
    fn read(&self, target: &str) -> Result<Option<String>, String>;
    fn write(&self, target: &str, value: &str) -> Result<(), String>;
    fn delete(&self, target: &str) -> Result<(), String>;
}

/// Both keys travel in an HTTP header: one word of visible ASCII. The limit is far under the
/// 2,560 bytes of Credential Manager.
fn check(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 1024 || !value.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err("This is not a key: it must be one word, without spaces or special letters.".into());
    }
    Ok(())
}

/// Write, read back and compare. Only `Ok` means the key is safe in its new place.
fn write_and_verify(vault: &dyn Vault, target: &str, value: &str) -> Result<(), String> {
    vault.write(target, value)?;
    match vault.read(target)? {
        Some(back) if back == value => Ok(()),
        _ => Err("Windows did not give back the key that was saved.".into()),
    }
}

#[derive(Clone, Default)]
struct Held {
    value: String,
    /// The key works, but is still in its old place: why it could not be moved.
    problem: Option<String>,
}

pub struct SecretsState {
    vault: Box<dyn Vault>,
    held: Mutex<[Held; 2]>,
}

/// What the window may know about a key.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SecretStatus {
    pub exists: bool,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretsStatus {
    pub ingestor_api_token: SecretStatus,
    pub ai_api_key: SecretStatus,
}

impl SecretsState {
    /// Read the keys, and move what Aether 3.x left in the settings file.
    pub fn open(settings: &RuntimeSettingsState) -> Self {
        Self::open_with(Box::new(platform::vault()), settings)
    }

    fn open_with(vault: Box<dyn Vault>, settings: &RuntimeSettingsState) -> Self {
        let state = Self { vault, held: Mutex::default() };
        for secret in Secret::ALL {
            match state.vault.read(&secret.target()) {
                Ok(found) => state.hold(secret, Held { value: found.unwrap_or_default(), problem: None }),
                Err(error) => {
                    log::error!("[Secrets] {:?} could not be read: {}", secret, error);
                    state.hold(secret, Held { value: String::new(), problem: Some(error) });
                }
            }
        }
        for (secret, value) in settings.keys_in_the_file() {
            // The file only holds a key when 3.x wrote it, so it is the newer of the two.
            if state.adopt(secret, &value).is_ok() {
                if let Err(error) = settings.forget_key_in_the_file(secret) {
                    log::error!("[Secrets] {:?} is still in the settings file: {}", secret, error);
                    state.held.lock()[secret as usize].problem = Some(error);
                }
            }
        }
        state
    }

    fn hold(&self, secret: Secret, held: Held) {
        self.held.lock()[secret as usize] = held;
    }

    /// Take over a key from an old place. If it cannot be saved it still works until Aether
    /// closes, and the caller leaves the old place as it is.
    fn adopt(&self, secret: Secret, value: &str) -> Result<(), String> {
        let value = value.trim();
        if check(value).is_err() {
            // 3.x dropped such a value too, before it sent anything.
            return Ok(());
        }
        let saved = write_and_verify(&*self.vault, &secret.target(), value);
        if let Err(error) = &saved {
            log::error!("[Secrets] {:?} was not moved: {}", secret, error);
        }
        self.hold(secret, Held { value: value.to_string(), problem: saved.clone().err() });
        saved
    }

    /// A new key from the operator. If it cannot be saved, the previous one stays in use.
    fn set(&self, secret: Secret, value: &str) -> Result<(), String> {
        let value = value.trim();
        check(value)?;
        let before = self.get(secret);
        if let Err(error) = write_and_verify(&*self.vault, &secret.target(), value) {
            // The write may have gone through and only the check failed.
            let _ = if before.is_empty() {
                self.vault.delete(&secret.target())
            } else {
                self.vault.write(&secret.target(), &before)
            };
            return Err(error);
        }
        self.hold(secret, Held { value: value.to_string(), problem: None });
        Ok(())
    }

    fn delete(&self, secret: Secret) -> Result<(), String> {
        self.vault.delete(&secret.target())?;
        self.hold(secret, Held::default());
        Ok(())
    }

    /// The key itself, for the Rust side only. Empty when there is none.
    pub fn get(&self, secret: Secret) -> String {
        self.held.lock()[secret as usize].value.clone()
    }

    fn status(&self) -> SecretsStatus {
        let held = self.held.lock();
        let of = |secret: Secret| {
            let Held { value, problem } = &held[secret as usize];
            SecretStatus { exists: !value.is_empty(), problem: problem.clone() }
        };
        SecretsStatus { ingestor_api_token: of(Secret::IngestorApiToken), ai_api_key: of(Secret::AiApiKey) }
    }
}

/// The key, trimmed. Empty when none is set. It must never reach a log line, a response body or
/// `cgAdvisoryConfig`.
pub fn get<R: Runtime>(app: &AppHandle<R>, secret: Secret) -> String {
    app.try_state::<SecretsState>().map(|s| s.get(secret)).unwrap_or_default()
}

#[tauri::command]
pub fn secrets_status(state: State<'_, SecretsState>) -> SecretsStatus {
    state.status()
}

/// A key the operator typed. The copy 3.x left in the settings file goes too, or the next start
/// would bring the old key back.
#[tauri::command]
pub fn secret_set(
    secret: Secret,
    value: String,
    state: State<'_, SecretsState>,
    settings: State<'_, RuntimeSettingsState>,
) -> Result<SecretsStatus, String> {
    state.set(secret, &value)?;
    settings.forget_key_in_the_file(secret)?;
    Ok(state.status())
}

#[tauri::command]
pub fn secret_delete(
    secret: Secret,
    state: State<'_, SecretsState>,
    settings: State<'_, RuntimeSettingsState>,
) -> Result<SecretsStatus, String> {
    // The old place first: if that fails, nothing was deleted.
    settings.forget_key_in_the_file(secret)?;
    state.delete(secret)?;
    Ok(state.status())
}

/// A key that 3.x left in the window's localStorage. `Err`: keep it there.
#[tauri::command]
pub fn secret_adopt(
    secret: Secret,
    value: String,
    state: State<'_, SecretsState>,
    settings: State<'_, RuntimeSettingsState>,
) -> Result<SecretsStatus, String> {
    state.adopt(secret, &value)?;
    settings.forget_key_in_the_file(secret)?;
    Ok(state.status())
}

#[cfg(windows)]
mod platform {
    use super::Vault;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    pub fn vault() -> CredentialManager {
        CredentialManager
    }

    /// Windows encrypts these for the account that is signed in.
    pub struct CredentialManager;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn last_error(what: &str) -> String {
        // SAFETY: reads the calling thread's error value.
        let code = unsafe { GetLastError() };
        format!("Windows Credential Manager could not {} the key (error {}).", what, code)
    }

    impl Vault for CredentialManager {
        fn read(&self, target: &str) -> Result<Option<String>, String> {
            let name = wide(target);
            let mut found: *mut CREDENTIALW = std::ptr::null_mut();
            // SAFETY: `name` is null-terminated and outlives the call; `found` receives a block
            // that is freed below.
            if unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) } == 0 {
                // SAFETY: as above, right after the call that failed.
                if unsafe { GetLastError() } == ERROR_NOT_FOUND {
                    return Ok(None);
                }
                return Err(last_error("read"));
            }
            // SAFETY: the call succeeded, so `found` points to a credential whose blob has the
            // size it says. It may be null when the size is 0.
            let bytes = unsafe {
                let credential = &*found;
                let bytes = if credential.CredentialBlob.is_null() {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(credential.CredentialBlob, credential.CredentialBlobSize as usize).to_vec()
                };
                CredFree(found as *const _);
                bytes
            };
            let value = String::from_utf8(bytes).map_err(|_| "The key in Windows Credential Manager is damaged.".to_string())?;
            Ok(Some(value).filter(|v| !v.is_empty()))
        }

        fn write(&self, target: &str, value: &str) -> Result<(), String> {
            let mut name = wide(target);
            let mut user = wide("Aether");
            let mut blob = value.as_bytes().to_vec();
            let credential = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: name.as_mut_ptr(),
                UserName: user.as_mut_ptr(),
                CredentialBlobSize: blob.len() as u32,
                CredentialBlob: blob.as_mut_ptr(),
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                ..Default::default()
            };
            // SAFETY: every pointer in `credential` points to a buffer above that outlives the call.
            if unsafe { CredWriteW(&credential, 0) } == 0 {
                return Err(last_error("save"));
            }
            Ok(())
        }

        fn delete(&self, target: &str) -> Result<(), String> {
            let name = wide(target);
            // SAFETY: `name` is null-terminated and outlives the call.
            if unsafe { CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
                // SAFETY: as above, right after the call that failed.
                if unsafe { GetLastError() } != ERROR_NOT_FOUND {
                    return Err(last_error("delete"));
                }
            }
            Ok(())
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::Vault;

    pub fn vault() -> NoVault {
        NoVault
    }

    /// Aether runs on Windows. Elsewhere it builds for the tests, and keeps no keys.
    pub struct NoVault;

    impl Vault for NoVault {
        fn read(&self, _: &str) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn write(&self, _: &str, _: &str) -> Result<(), String> {
            Err("Keys can only be saved on Windows.".into())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    #[derive(Default)]
    struct Shelf {
        kept: Mutex<HashMap<String, String>>,
        /// Fails to write; keeps something else than it was given; fails to read.
        refuses: Mutex<bool>,
        garbles: Mutex<bool>,
        blind: Mutex<bool>,
    }

    struct Fake(Arc<Shelf>);

    impl Vault for Fake {
        fn read(&self, target: &str) -> Result<Option<String>, String> {
            if *self.0.blind.lock() {
                return Err("cannot read".into());
            }
            Ok(self.0.kept.lock().get(target).cloned())
        }
        fn write(&self, target: &str, value: &str) -> Result<(), String> {
            if *self.0.refuses.lock() {
                return Err("cannot write".into());
            }
            let value = if *self.0.garbles.lock() { "something else" } else { value };
            self.0.kept.lock().insert(target.into(), value.into());
            Ok(())
        }
        fn delete(&self, target: &str) -> Result<(), String> {
            self.0.kept.lock().remove(target);
            Ok(())
        }
    }

    struct Pc {
        shelf: Arc<Shelf>,
        file: PathBuf,
    }

    impl Pc {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("aether_secrets_{}_{}", name, std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self { shelf: Arc::default(), file: dir.join("runtime_config.json") }
        }
        /// The file as Aether 3.x writes it at every start.
        fn run_3x(&self, token: &str, ai: &str) {
            std::fs::write(&self.file, format!(
                r#"{{"debugEnabled":false,"ffmpegBinPath":"","ingestorApiBaseUrl":"http://10.0.0.5:4353","ingestorApiToken":"{token}","aiApiKey":"{ai}","aiEffort":"high"}}"#
            )).unwrap();
        }
        fn start(&self) -> (SecretsState, RuntimeSettingsState) {
            let settings = RuntimeSettingsState::open(self.file.clone());
            (SecretsState::open_with(Box::new(Fake(self.shelf.clone())), &settings), settings)
        }
        fn kept(&self, secret: Secret) -> Option<String> {
            self.shelf.kept.lock().get(&secret.target()).cloned()
        }
        /// Everything on disk, for "no key in plain text".
        fn disk(&self) -> String {
            fn all(dir: &Path) -> String {
                std::fs::read_dir(dir).unwrap().map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap()).collect()
            }
            all(self.file.parent().unwrap())
        }
    }

    const TOKEN: Secret = Secret::IngestorApiToken;
    const AI: Secret = Secret::AiApiKey;

    #[test]
    fn the_keys_of_3x_move_out_of_the_file_and_keep_working() {
        let pc = Pc::new("move");
        pc.run_3x("token-1", "key-1");
        let (secrets, settings) = pc.start();
        assert_eq!((secrets.get(TOKEN), secrets.get(AI)), ("token-1".into(), "key-1".into()));
        assert_eq!((pc.kept(TOKEN), pc.kept(AI)), (Some("token-1".into()), Some("key-1".into())));
        assert!(!pc.disk().contains("token-1") && !pc.disk().contains("key-1"), "{}", pc.disk());
        assert_eq!(settings.snapshot().ai_effort, "high");
        assert_eq!(settings.snapshot().ingestor_api_base_url, "http://10.0.0.5:4353");

        // The second start finds them in their new place, and has nothing to move.
        let (secrets, _) = pc.start();
        assert_eq!((secrets.get(TOKEN), secrets.get(AI)), ("token-1".into(), "key-1".into()));
        assert_eq!(secrets.status().ingestor_api_token, SecretStatus { exists: true, problem: None });
    }

    #[test]
    fn an_interruption_between_the_two_places_is_finished_by_the_next_start() {
        let pc = Pc::new("halfway");
        pc.run_3x("token-1", "key-1");
        // The power went after the first key was saved, before the file was written.
        pc.shelf.kept.lock().insert(TOKEN.target(), "token-1".into());
        let (secrets, _) = pc.start();
        assert_eq!((secrets.get(TOKEN), secrets.get(AI)), ("token-1".into(), "key-1".into()));
        assert!(!pc.disk().contains("token-1") && !pc.disk().contains("key-1"));
    }

    #[test]
    fn a_key_that_cannot_be_saved_stays_where_it_is_works_and_says_so() {
        for fault in ["refuses", "garbles"] {
            let pc = Pc::new(fault);
            pc.run_3x("token-1", "");
            *(if fault == "refuses" { &pc.shelf.refuses } else { &pc.shelf.garbles }).lock() = true;
            let (secrets, settings) = pc.start();
            assert_eq!(secrets.get(TOKEN), "token-1");
            assert!(pc.disk().contains("token-1"));
            let status = secrets.status().ingestor_api_token;
            assert!(status.exists && status.problem.is_some());
            assert!(!status.problem.unwrap().contains("token-1"));

            // The window writes its settings at every start: the key must survive that.
            settings.apply_from_window_for_test(&serde_json::json!({ "aiEffort": "low" }));
            assert!(pc.disk().contains("token-1") && pc.disk().contains("low"));

            // The next start, when Windows answers again, finishes the move.
            *pc.shelf.refuses.lock() = false;
            *pc.shelf.garbles.lock() = false;
            let (secrets, _) = pc.start();
            assert_eq!(secrets.get(TOKEN), "token-1");
            assert_eq!(secrets.status().ingestor_api_token.problem, None);
            assert!(!pc.disk().contains("token-1"));
        }
    }

    #[test]
    fn after_a_return_to_3x_the_key_that_was_typed_there_wins() {
        let pc = Pc::new("return");
        pc.run_3x("token-1", "key-1");
        pc.start();
        // 3.x finds no keys, the operator types one of them again, and later 4 comes back.
        pc.run_3x("token-2", "");
        let (secrets, _) = pc.start();
        assert_eq!(secrets.get(TOKEN), "token-2");
        // An empty field of 3.x is no key; the one that was saved still works.
        assert_eq!(secrets.get(AI), "key-1");
        assert!(!pc.disk().contains("token-2"));
    }

    #[test]
    fn a_file_without_the_fields_and_no_file_at_all_leave_the_saved_keys_alone() {
        let pc = Pc::new("no_fields");
        pc.shelf.kept.lock().insert(TOKEN.target(), "token-1".into());
        let (secrets, _) = pc.start();
        assert_eq!(secrets.get(TOKEN), "token-1");
        assert!(!pc.file.exists());
        std::fs::write(&pc.file, r#"{"aiEffort":"low"}"#).unwrap();
        let (secrets, settings) = pc.start();
        assert_eq!((secrets.get(TOKEN), settings.snapshot().ai_effort), ("token-1".into(), "low".into()));
    }

    #[test]
    fn a_damaged_file_gives_its_keys_too_and_the_copy_of_it_holds_none() {
        let pc = Pc::new("damaged");
        std::fs::write(&pc.file, r#"{"ingestorApiToken": "token-1", "aiEffort": "high", "aiApiKey": "key-ha"#).unwrap();
        let (secrets, _) = pc.start();
        assert_eq!(secrets.get(TOKEN), "token-1");
        // Half a key is not a key.
        assert_eq!(secrets.get(AI), "");
        assert!(pc.disk().contains("aiEffort"), "{}", pc.disk());
        assert!(!pc.disk().contains("token-1") && !pc.disk().contains("key-ha"), "{}", pc.disk());
    }

    #[test]
    fn a_new_key_replaces_the_old_one_only_when_it_was_saved() {
        let pc = Pc::new("set");
        let (secrets, _) = pc.start();
        secrets.set(AI, "  key-1 ").unwrap();
        assert_eq!((secrets.get(AI), pc.kept(AI)), ("key-1".into(), Some("key-1".into())));
        *pc.shelf.refuses.lock() = true;
        assert!(secrets.set(AI, "key-2").is_err());
        assert_eq!((secrets.get(AI), pc.kept(AI)), ("key-1".into(), Some("key-1".into())));
        *pc.shelf.refuses.lock() = false;
        for bad in ["", "   ", "two words", "κλειδί", "a\nb", &"x".repeat(2000)] {
            assert!(secrets.set(AI, bad).is_err());
        }
        assert_eq!(secrets.get(AI), "key-1");
        secrets.delete(AI).unwrap();
        assert_eq!((secrets.get(AI), pc.kept(AI)), (String::new(), None));
        assert!(!secrets.status().ai_api_key.exists);
    }

    #[test]
    fn a_store_that_cannot_be_read_is_told_and_does_not_stop_aether() {
        let pc = Pc::new("blind");
        *pc.shelf.blind.lock() = true;
        let (secrets, _) = pc.start();
        let status = secrets.status().ai_api_key;
        assert!(!status.exists && status.problem.is_some());
    }

    /// What the window gets never holds the key.
    #[test]
    fn the_status_does_not_hold_the_key() {
        let pc = Pc::new("status");
        let (secrets, _) = pc.start();
        secrets.set(TOKEN, "token-1").unwrap();
        let json = serde_json::to_string(&secrets.status()).unwrap();
        assert_eq!(json, r#"{"ingestorApiToken":{"exists":true,"problem":null},"aiApiKey":{"exists":false,"problem":null}}"#);
    }

    /// The real store, with a name nobody else uses.
    #[cfg(windows)]
    #[test]
    fn windows_keeps_gives_back_and_deletes_a_key() {
        let vault = platform::vault();
        let target = format!("aether-test-{}/key", std::process::id());
        assert_eq!(vault.read(&target), Ok(None));
        write_and_verify(&vault, &target, "first").unwrap();
        write_and_verify(&vault, &target, &"k".repeat(1024)).unwrap();
        vault.delete(&target).unwrap();
        assert_eq!(vault.read(&target), Ok(None));
        vault.delete(&target).unwrap();
    }
}
