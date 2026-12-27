use serde::{Deserialize, Serialize};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::secrets::Secret;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuntimeSettings {
    pub debug_enabled: bool,
    pub ffmpeg_bin_path: String,
    pub ingestor_api_base_url: String,
    /// *Local media path*: the preview server reads only from the media folders.
    #[serde(default)]
    pub local_media_path: String,
    /// Where Aether 3.x kept its two keys. They live in `secrets.rs` now, and are only here until
    /// they have moved there.
    #[serde(skip_serializing_if = "Option::is_none")]
    ingestor_api_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ai_api_key: Option<String>,
    pub casparcg_executable_path: String,
    pub casparcg_config_filename: String,
    pub caspar_auto_start: bool,
    pub caspar_keep_alive_on_exit: bool,
    pub caspar_auto_relaunch_on_crash: bool,
    /// Ask Windows to relaunch PlayOut after it crashes or hangs (Restart
    /// Manager), and relaunch it ourselves after a fatal main-thread panic.
    pub playout_auto_restart: bool,

    // --- CG Studio AI designer ------------------------------------------
    /// Provider for the CG Studio AI designer. An enum in all but name so
    /// others can follow; only "anthropic" is implemented.
    pub ai_provider: String,
    pub ai_model: String,
    /// Reasoning effort for a restyle. Full asset generation uses one level up.
    pub ai_effort: String,
    /// Soft monthly spend ceiling in US dollars; 0 means no cap. Advisory: it
    /// is compared against the usage the bridge accumulates, not enforced by
    /// the API.
    pub ai_monthly_cap_usd: f64,

    /// `None` until one is chosen on this PC; it then works as `Normal`.
    #[serde(deserialize_with = "known_profile")]
    pub profile: Option<Profile>,
    pub modules: Modules,
}

fn default_ai_provider() -> String {
    "anthropic".to_string()
}

fn default_ai_model() -> String {
    "claude-opus-5".to_string()
}

fn default_ai_effort() -> String {
    "medium".to_string()
}

fn default_casparcg_config_filename() -> String {
    "casparcg.config".to_string()
}

impl Default for RuntimeSettings {
    fn default() -> Self {
        Self {
            debug_enabled: false,
            ffmpeg_bin_path: String::new(),
            ingestor_api_base_url: "http://127.0.0.1:4353".to_string(),
            local_media_path: String::new(),
            ingestor_api_token: None,
            ai_api_key: None,
            casparcg_executable_path: String::new(),
            casparcg_config_filename: default_casparcg_config_filename(),
            caspar_auto_start: false,
            caspar_keep_alive_on_exit: true,
            caspar_auto_relaunch_on_crash: true,
            playout_auto_restart: true,
            ai_provider: default_ai_provider(),
            ai_model: default_ai_model(),
            ai_effort: default_ai_effort(),
            ai_monthly_cap_usd: 0.0,
            profile: None,
            modules: Modules::default(),
        }
    }
}

/// `Debug` is implemented by hand and leaves the two keys out, so that they can never leak
/// through a `{:?}` in a log line or a panic message.
impl std::fmt::Debug for RuntimeSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeSettings")
            .field("debug_enabled", &self.debug_enabled)
            .field("ffmpeg_bin_path", &self.ffmpeg_bin_path)
            .field("ingestor_api_base_url", &self.ingestor_api_base_url)
            .field("local_media_path", &self.local_media_path)
            .field("casparcg_executable_path", &self.casparcg_executable_path)
            .field("casparcg_config_filename", &self.casparcg_config_filename)
            .field("caspar_auto_start", &self.caspar_auto_start)
            .field("caspar_keep_alive_on_exit", &self.caspar_keep_alive_on_exit)
            .field("caspar_auto_relaunch_on_crash", &self.caspar_auto_relaunch_on_crash)
            .field("playout_auto_restart", &self.playout_auto_restart)
            .field("ai_provider", &self.ai_provider)
            .field("ai_model", &self.ai_model)
            .field("ai_effort", &self.ai_effort)
            .field("ai_monthly_cap_usd", &self.ai_monthly_cap_usd)
            .field("profile", &self.profile)
            .field("modules", &self.modules)
            .finish()
    }
}

/// How much of this PC Aether may use. The graphics on air are the same in all three.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    Light,
    #[default]
    Normal,
    Full,
}

/// The optional parts of Aether. One that is off opens no port, starts nothing and loads no code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Modules {
    pub studio: bool,
    pub mcp: bool,
    pub scenes3d: bool,
    pub program_preview: bool,
}

impl Default for Modules {
    fn default() -> Self {
        Self { studio: true, mcp: false, scenes3d: false, program_preview: false }
    }
}

/// A profile this version does not know (the file of a newer one) counts as not chosen: it must
/// not make the rest of the file unreadable.
fn known_profile<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Profile>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

/// The settings the Rust side works with, and the only writer of `runtime_config.json`.
pub struct RuntimeSettingsState {
    values: Mutex<RuntimeSettings>,
    path: PathBuf,
    /// Held for a whole change, so that the file and the memory never tell different stories.
    /// Holds the newest `apply_runtime_settings` call that was written.
    writing: Mutex<u64>,
    /// The file could not be read. `Unsaved` until a copy of it is safe.
    unreadable: Mutex<Option<Unreadable>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Unreadable {
    Unsaved { reason: String },
    KeptAs { reason: String, copy: PathBuf },
}

impl Default for RuntimeSettingsState {
    fn default() -> Self {
        Self::open(config_path())
    }
}

impl RuntimeSettings {
    fn key_in_the_file(&mut self, secret: Secret) -> &mut Option<String> {
        match secret {
            Secret::IngestorApiToken => &mut self.ingestor_api_token,
            Secret::AiApiKey => &mut self.ai_api_key,
        }
    }
}

impl RuntimeSettingsState {
    pub(crate) fn open(path: PathBuf) -> Self {
        remove_half_written(&path);
        let (values, unreadable) = match read_settings(&path) {
            Ok(settings) => (settings.unwrap_or_default(), None),
            Err(reason) => {
                log::error!("[Settings] {}", reason);
                let mut settings = RuntimeSettings::default();
                let kept = keep_a_copy(&path, reason, &mut settings);
                (settings, Some(kept))
            }
        };
        Self { values: Mutex::new(values), path, writing: Mutex::new(0), unreadable: Mutex::new(unreadable) }
    }

    pub fn snapshot(&self) -> RuntimeSettings {
        self.values.lock().clone()
    }

    /// The keys that Aether 3.x left in the file.
    pub(crate) fn keys_in_the_file(&self) -> Vec<(Secret, String)> {
        let mut settings = self.snapshot();
        Secret::ALL
            .into_iter()
            .filter_map(|secret| settings.key_in_the_file(secret).take().map(|value| (secret, value)))
            .collect()
    }

    /// Only for a key that is safe somewhere else. `Err` also when nobody can tell whether the
    /// file holds one: the next start would take it for the newer of the two.
    pub(crate) fn forget_key_in_the_file(&self, secret: Secret) -> Result<(), String> {
        let unseen = matches!(*self.unreadable.lock(), Some(Unreadable::Unsaved { .. }));
        if unseen || self.snapshot().key_in_the_file(secret).is_some() {
            self.change(|settings| {
                *settings.key_in_the_file(secret) = None;
                Ok(())
            })?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn apply_from_window_for_test(&self, sent: &serde_json::Value) {
        self.change(|settings| merge_window_settings(settings, sent)).unwrap();
    }

    /// Change the settings: first the file, then the memory, and neither if the file fails.
    fn change(&self, edit: impl FnOnce(&mut RuntimeSettings) -> Result<(), String>) -> Result<RuntimeSettings, String> {
        let _writing = self.writing.lock();
        self.change_locked(edit)
    }

    /// The same for a call that came with a place in the queue. `Ok(None)`: a newer one was first.
    fn change_in_order(
        &self,
        sequence: u64,
        edit: impl FnOnce(&mut RuntimeSettings) -> Result<(), String>,
    ) -> Result<Option<RuntimeSettings>, String> {
        let mut last = self.writing.lock();
        if sequence < *last {
            return Ok(None);
        }
        let next = self.change_locked(edit)?;
        *last = sequence;
        Ok(Some(next))
    }

    fn change_locked(&self, edit: impl FnOnce(&mut RuntimeSettings) -> Result<(), String>) -> Result<RuntimeSettings, String> {
        let (mut next, unreadable) = self.starting_point()?;
        edit(&mut next)?;
        save_settings(&self.path, &next)?;
        *self.values.lock() = next.clone();
        *self.unreadable.lock() = unreadable;
        Ok(next)
    }

    /// What a change starts from. A file that could not be read before is looked at again: it may
    /// only have been locked, and then it holds the settings of this PC. One that is damaged is
    /// never written over before there is a copy of it.
    fn starting_point(&self) -> Result<(RuntimeSettings, Option<Unreadable>), String> {
        let known = self.unreadable.lock().clone();
        if !matches!(known, Some(Unreadable::Unsaved { .. })) {
            return Ok((self.snapshot(), known));
        }
        let reason = match read_settings(&self.path) {
            Ok(found) => return Ok((found.unwrap_or_else(|| self.snapshot()), None)),
            Err(reason) => reason,
        };
        let mut settings = self.snapshot();
        match keep_a_copy(&self.path, reason, &mut settings) {
            Unreadable::Unsaved { .. } => Err(format!(
                "The settings were not saved: '{}' cannot be read, and no copy of it could be made.",
                self.path.display()
            )),
            kept => Ok((settings, Some(kept))),
        }
    }

    /// What to tell the operator about a settings file that could not be read.
    fn problem(&self) -> Option<String> {
        self.unreadable.lock().as_ref().map(|unreadable| match unreadable {
            Unreadable::Unsaved { reason } => reason.clone(),
            Unreadable::KeptAs { reason, copy } => format!("{} It is kept as '{}'.", reason, copy.display()),
        })
    }
}

/// Order of `apply_runtime_settings` calls.
static APPLY_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// What the window may not write with its settings: these have commands of their own.
const NOT_FROM_THE_WINDOW: [&str; 4] = ["profile", "modules", "ingestorApiToken", "aiApiKey"];

/// Lay the settings of the window over the current ones. What it does not send stays as it is.
fn merge_window_settings(current: &mut RuntimeSettings, sent: &serde_json::Value) -> Result<(), String> {
    let sent = sent.as_object().ok_or("the settings are not an object")?;
    let mut merged = serde_json::to_value(&*current).map_err(|e| e.to_string())?;
    if let Some(fields) = merged.as_object_mut() {
        for (key, value) in sent {
            if !NOT_FROM_THE_WINDOW.contains(&key.as_str()) {
                fields.insert(key.clone(), value.clone());
            }
        }
    }
    *current = serde_json::from_value(merged).map_err(|e| format!("Invalid runtime settings: {}", e))?;
    Ok(())
}

/// PERF-PLAN PR F: the settings file is written with an fsync, and the
/// frontend calls this from a deep watch on every settings change. As a sync
/// command that fsync ran on the main thread; it now runs on the blocking
/// pool. Two calls can then be in flight at once, so each carries a sequence
/// number and one that lost the race to a newer call neither writes nor
/// applies: the newest settings win, on disk and in memory, as before.
#[tauri::command]
pub async fn apply_runtime_settings<R: Runtime>(
    app: AppHandle<R>,
    settings: serde_json::Value,
    diagnostics: State<'_, crate::diagnostics::DiagnosticState>,
) -> Result<(), String> {
    let sequence = APPLY_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let written = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RuntimeSettingsState>();
        let written = state.change_in_order(sequence, |current| merge_window_settings(current, &settings));
        if let (Ok(_), Some(secrets)) = (&written, app.try_state::<crate::secrets::SecretsState>()) {
            secrets.move_out_of_the_file(&state);
        }
        written
    })
        .await
        .map_err(|e| format!("settings save task failed: {}", e))?;
    match written {
        Err(error) => {
            log::error!("{}", error);
            Err(error)
        }
        // Superseded by a newer call, which applies its own settings.
        Ok(None) => Ok(()),
        Ok(Some(settings)) => {
            diagnostics.set_enabled(settings.debug_enabled);
            crate::recovery::sync_auto_restart(settings.playout_auto_restart);
            Ok(())
        }
    }
}

/// The profile and the modules, as the window shows them.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AppProfile {
    pub profile: Profile,
    /// `false` until somebody picks a profile on this PC.
    pub chosen: bool,
    /// What suits this PC. Aether only says it; it never switches by itself.
    pub suggested: Profile,
    pub modules: Modules,
    /// The settings file could not be read at start-up: what happened to it.
    pub problem: Option<String>,
}

fn describe_profile(state: &RuntimeSettingsState) -> AppProfile {
    let settings = state.snapshot();
    AppProfile {
        profile: settings.profile.unwrap_or_default(),
        chosen: settings.profile.is_some(),
        suggested: suggest_profile(logical_cores(), memory_gib()),
        modules: settings.modules,
        problem: state.problem(),
    }
}

/// Four cores with two threads each, or under 12 GB, have little to spare next to the engine.
fn suggest_profile(cores: usize, memory_gib: Option<f64>) -> Profile {
    if cores <= 8 || memory_gib.is_some_and(|gib| gib < 12.0) { Profile::Light } else { Profile::Normal }
}

fn logical_cores() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
}

#[cfg(windows)]
fn memory_gib() -> Option<f64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    // SAFETY: `status` is a valid, writable MEMORYSTATUSEX that says its own size.
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return None;
    }
    Some(status.ullTotalPhys as f64 / (1u64 << 30) as f64)
}

#[cfg(not(windows))]
fn memory_gib() -> Option<f64> {
    None
}

#[tauri::command]
pub fn get_app_profile(state: State<'_, RuntimeSettingsState>) -> AppProfile {
    describe_profile(&state)
}

/// Change the profile, the modules or both. What is left out stays as it is.
#[tauri::command]
pub async fn set_app_profile<R: Runtime>(
    app: AppHandle<R>,
    profile: Option<Profile>,
    modules: Option<Modules>,
) -> Result<AppProfile, String> {
    let settings_app = app.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let state = settings_app.state::<RuntimeSettingsState>();
        state.change(|settings| {
            settings.profile = profile.or(settings.profile);
            settings.modules = modules.unwrap_or(settings.modules);
            Ok(())
        })?;
        Ok::<_, String>(describe_profile(&state))
    })
        .await
        .map_err(|e| format!("settings save task failed: {}", e))??;
    crate::studio_server::stop_if_turned_off(&app).await;
    crate::mcp::follow_settings(&app).await;
    Ok(saved)
}

pub fn get_modules<R: Runtime>(app: &AppHandle<R>) -> Modules {
    app.try_state::<RuntimeSettingsState>().map(|s| s.snapshot().modules).unwrap_or_default()
}

pub fn get_ingestor_api_base_url<R: Runtime>(app: &AppHandle<R>) -> String {
    app.try_state::<RuntimeSettingsState>()
        .map(|s| s.snapshot().ingestor_api_base_url)
        .unwrap_or_else(|| RuntimeSettings::default().ingestor_api_base_url)
}

/// The configured AI designer settings, without the key.
pub fn get_ai_config<R: Runtime>(app: &AppHandle<R>) -> (String, String, String, f64) {
    app.try_state::<RuntimeSettingsState>()
        .map(|s| {
            let snap = s.snapshot();
            (snap.ai_provider, snap.ai_model, snap.ai_effort, snap.ai_monthly_cap_usd)
        })
        .unwrap_or_else(|| {
            (default_ai_provider(), default_ai_model(), default_ai_effort(), 0.0)
        })
}

/// Where the AI designer keeps this month's running cost.
pub fn ai_spend_path() -> PathBuf {
    config_path().with_file_name("ai_spend.json")
}

fn config_path() -> PathBuf {
    dirs_next::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(crate::app_identity::identifier())
        .join("runtime_config.json")
}

/// `Ok(None)` when there is no file yet. A file that is there but cannot be read is an error, and
/// not the same thing: it is somebody's settings.
fn read_settings(path: &Path) -> Result<Option<RuntimeSettings>, String> {
    let mut content = std::fs::read(path);
    // An antivirus or a backup may hold the file for a moment while Windows starts.
    for _ in 0..5 {
        match &content {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                std::thread::sleep(std::time::Duration::from_millis(100));
                content = std::fs::read(path);
            }
            _ => break,
        }
    }
    let bytes = match content {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("The settings file could not be read ({}).", e)),
    };
    serde_json::from_slice(&as_utf8(bytes))
        .map(Some)
        // Only where and what kind: the text of the error could quote a key.
        .map_err(|e| format!("The settings file is damaged ({:?} error in line {}).", e.classify(), e.line()))
}

/// Notepad may put a byte order mark in front, and `>` in Windows PowerShell writes UTF-16.
fn as_utf8(bytes: Vec<u8>) -> Vec<u8> {
    let wide = |of: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = bytes[2..].as_chunks::<2>().0.iter().map(|pair| of(*pair)).collect();
        String::from_utf16_lossy(&units).into_bytes()
    };
    match bytes.as_slice() {
        [0xEF, 0xBB, 0xBF, text @ ..] => text.to_vec(),
        [0xFF, 0xFE, ..] => wide(u16::from_le_bytes),
        [0xFE, 0xFF, ..] => wide(u16::from_be_bytes),
        _ => bytes,
    }
}

/// `write_atomic` leaves `<name>.<pid>.<n>.tmp` behind when the power goes before the rename. One
/// from 3.x holds the keys, and nobody reads it. A new one may belong to an Aether that is writing.
fn remove_half_written(path: &Path) {
    let Some(prefix) = path.file_name().map(|name| format!("{}.", name.to_string_lossy())) else { return };
    let Some(files) = path.parent().and_then(|dir| std::fs::read_dir(dir).ok()) else { return };
    for file in files.flatten() {
        let name = file.file_name().to_string_lossy().into_owned();
        let old = || file.metadata().and_then(|m| m.modified()).ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age.as_secs() > 60);
        if name.starts_with(&prefix) && name.ends_with(".tmp") && old() {
            let _ = std::fs::remove_file(file.path());
        }
    }
}

/// Copy the unreadable file aside. The keys do not go into the copy, but into `settings`, from
/// where they move to their new place.
fn keep_a_copy(path: &Path, reason: String, settings: &mut RuntimeSettings) -> Unreadable {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%3f");
    let copy = path.with_file_name(format!("runtime_config.unreadable-{}.json", stamp));
    let kept = std::fs::read(path).and_then(|bytes| {
        let (without_keys, keys) = take_keys_out(&as_utf8(bytes));
        crate::atomic_fs::write_atomic(&copy, &without_keys)?;
        Ok(keys)
    });
    match kept {
        Ok(keys) => {
            for (secret, value) in keys {
                settings.key_in_the_file(secret).get_or_insert(value);
            }
            Unreadable::KeptAs { reason, copy }
        }
        Err(error) => {
            log::error!("[Settings] No copy of the unreadable settings file: {}", error);
            Unreadable::Unsaved { reason }
        }
    }
}

/// The keys inside a file that is no longer valid JSON, and the file without them. A key that was
/// cut off by the end of the file is removed too, but it is of no use.
fn take_keys_out(bytes: &[u8]) -> (Vec<u8>, Vec<(Secret, String)>) {
    static KEYS: std::sync::LazyLock<regex::bytes::Regex> = std::sync::LazyLock::new(|| {
        regex::bytes::Regex::new(r#"(?s-u)("(ingestorApiToken|aiApiKey)"\s*:\s*)("(?:[^"\\]|\\.)*("?))"#).expect("valid pattern")
    });
    let mut keys = Vec::new();
    let clean = KEYS.replace_all(bytes, |found: &regex::bytes::Captures| {
        let secret = if &found[2] == b"aiApiKey" { Secret::AiApiKey } else { Secret::IngestorApiToken };
        if let Ok(value) = serde_json::from_slice::<String>(&found[3]) {
            if !value.is_empty() {
                keys.push((secret, value));
            }
        }
        [&found[1], b"\"\"".as_slice()].concat()
    });
    (clean.into_owned(), keys)
}

fn save_settings(path: &Path, settings: &RuntimeSettings) -> Result<(), String> {
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Failed to serialise runtime settings: {}", e))?;
    crate::atomic_fs::write_atomic(path, json.as_bytes())
        .map_err(|e| format!("Failed to persist runtime settings to '{}': {}", path.display(), e))
}

pub fn resolve_tool_path<R: Runtime>(app: Option<&AppHandle<R>>, state: Option<&RuntimeSettingsState>, name: &str) -> String {
    let configured_bin = state
        .map(|runtime| runtime.snapshot().ffmpeg_bin_path)
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut candidates: Vec<PathBuf> = Vec::new();

    if !configured_bin.is_empty() {
        candidates.push(PathBuf::from(&configured_bin).join(name));
    }

    if let Some(app) = app {
        if let Ok(dir) = app.path().executable_dir() {
            candidates.push(dir.join("Requirements").join("ffmpeg").join("bin").join(name));
            candidates.push(dir.join("ffmpeg").join("bin").join(name));
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("Requirements").join("ffmpeg").join("bin").join(name));
            candidates.push(dir.join("ffmpeg").join("bin").join(name));
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("Requirements").join("ffmpeg").join("bin").join(name));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("Requirements").join("ffmpeg").join("bin").join(name));
        }
    }

    candidates
        .into_iter()
        .find(|path| path.exists())
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| name.trim_end_matches(".exe").to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aether_settings_{}_{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("runtime_config.json")
    }

    fn on_disk(path: &Path) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    fn copies(path: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("runtime_config.unreadable-"))
            .collect()
    }

    /// What Aether 3.x writes.
    fn file_of_3x() -> serde_json::Value {
        json!({
            "debugEnabled": false, "ffmpegBinPath": "", "ingestorApiBaseUrl": "http://10.0.0.5:4353",
            "ingestorApiToken": "token-1", "casparcgExecutablePath": "D:/engine/casparcg.exe",
            "casparcgConfigFilename": "casparcg.config", "casparAutoStart": true,
            "casparKeepAliveOnExit": true, "casparAutoRelaunchOnCrash": true, "playoutAutoRestart": true,
            "aiProvider": "anthropic", "aiApiKey": "key-1", "aiModel": "m", "aiEffort": "high",
            "aiMonthlyCapUsd": 5.0
        })
    }

    #[test]
    fn an_older_apply_that_finishes_late_does_not_overwrite_a_newer_one() {
        let path = temp_file("order");
        let state = RuntimeSettingsState::open(path.clone());
        let set = |model: &'static str| move |s: &mut RuntimeSettings| { s.ai_model = model.to_string(); Ok(()) };
        // Call 2 reaches the blocking pool first, call 1 after it.
        assert!(state.change_in_order(2, set("newer")).unwrap().is_some());
        assert!(state.change_in_order(1, set("older")).unwrap().is_none());
        assert_eq!(state.snapshot().ai_model, "newer");
        assert_eq!(on_disk(&path)["aiModel"], "newer");
    }

    #[test]
    fn a_failed_write_changes_nothing_and_does_not_claim_the_sequence() {
        let path = temp_file("fail");
        // A folder where the file should be: every write fails.
        std::fs::create_dir(&path).unwrap();
        let state = RuntimeSettingsState {
            values: Mutex::new(RuntimeSettings::default()),
            path: path.clone(),
            writing: Mutex::new(0),
            unreadable: Mutex::new(None),
        };
        let set = |s: &mut RuntimeSettings| { s.debug_enabled = true; Ok(()) };
        assert!(state.change_in_order(2, set).is_err());
        assert!(!state.snapshot().debug_enabled);
        std::fs::remove_dir(&path).unwrap();
        // The older call may still write, since nothing newer reached disk.
        assert!(state.change_in_order(1, set).unwrap().is_some());
    }

    #[test]
    fn a_file_of_3x_opens_with_everything_that_worked_and_nothing_new() {
        let path = temp_file("upgrade");
        std::fs::write(&path, file_of_3x().to_string()).unwrap();
        let state = RuntimeSettingsState::open(path.clone());
        let settings = state.snapshot();
        assert_eq!(settings.ingestor_api_base_url, "http://10.0.0.5:4353");
        assert_eq!(settings.ingestor_api_token.as_deref(), Some("token-1"));
        assert!(settings.caspar_auto_start);
        let profile = describe_profile(&state);
        assert_eq!((profile.profile, profile.chosen, profile.problem), (Profile::Normal, false, None));
        assert_eq!(profile.modules, Modules { studio: true, mcp: false, scenes3d: false, program_preview: false });
        assert!(copies(&path).is_empty());
    }

    #[test]
    fn a_file_without_some_fields_or_with_a_mark_in_front_still_opens() {
        let path = temp_file("partial");
        std::fs::write(&path, "\u{feff}{\"ingestorApiBaseUrl\":\"http://10.0.0.5:4353\"}").unwrap();
        let state = RuntimeSettingsState::open(path);
        assert_eq!(state.problem(), None);
        assert_eq!(state.snapshot().ingestor_api_base_url, "http://10.0.0.5:4353");
        assert!(state.snapshot().caspar_keep_alive_on_exit);
    }

    #[test]
    fn a_profile_of_a_newer_version_does_not_spoil_the_file() {
        let path = temp_file("newer");
        let mut file = file_of_3x();
        file["profile"] = json!("turbo");
        file["modules"] = json!({ "studio": false, "hologram": true });
        std::fs::write(&path, file.to_string()).unwrap();
        let state = RuntimeSettingsState::open(path);
        assert_eq!(state.problem(), None);
        assert_eq!(state.snapshot().profile, None);
        assert!(!state.snapshot().modules.studio);
        assert_eq!(state.snapshot().ingestor_api_token.as_deref(), Some("token-1"));
    }

    #[test]
    fn a_damaged_file_is_kept_and_reported_before_anything_is_written() {
        let path = temp_file("damaged");
        let damaged = r#"{"debugEnabled": false, "ingestorApiToken": "secret-1", "aiEff"#;
        let copied = damaged.replace("secret-1", "");
        std::fs::write(&path, damaged).unwrap();
        let state = RuntimeSettingsState::open(path.clone());

        let kept = copies(&path);
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read_to_string(&kept[0]).unwrap(), copied);
        let problem = describe_profile(&state).problem.unwrap();
        assert!(problem.contains(&kept[0].display().to_string()), "{problem}");
        assert!(!problem.contains("secret-1"));

        // The window sends its settings at every start: they are saved, and the copy stays.
        state.change(|s| merge_window_settings(s, &file_of_3x())).unwrap();
        assert_eq!(on_disk(&path)["ingestorApiBaseUrl"], "http://10.0.0.5:4353");
        assert_eq!(std::fs::read_to_string(&kept[0]).unwrap(), copied);
        assert_eq!(copies(&path).len(), 1);
    }

    #[test]
    fn a_damaged_file_with_no_copy_is_not_written_over() {
        let path = temp_file("no_copy");
        let state = RuntimeSettingsState {
            values: Mutex::new(RuntimeSettings::default()),
            path: path.clone(),
            writing: Mutex::new(0),
            unreadable: Mutex::new(Some(Unreadable::Unsaved { reason: "locked".into() })),
        };
        // A folder in its place: it can be neither read nor copied.
        std::fs::create_dir(&path).unwrap();
        assert!(state.change(|_| Ok(())).is_err());
        assert!(path.is_dir());
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "{").unwrap();
        state.change(|_| Ok(())).unwrap();
        assert_eq!(std::fs::read_to_string(&copies(&path)[0]).unwrap(), "{");
        assert_eq!(on_disk(&path)["casparcgConfigFilename"], "casparcg.config");
    }

    #[cfg(windows)]
    #[test]
    fn a_file_that_was_only_locked_keeps_what_it_says() {
        use std::os::windows::fs::OpenOptionsExt;
        let path = temp_file("locked");
        let mut file = file_of_3x();
        file["profile"] = json!("light");
        file["modules"] = json!({ "studio": false });
        std::fs::write(&path, file.to_string()).unwrap();
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        let state = RuntimeSettingsState::open(path.clone());
        assert!(state.problem().is_some());
        assert!(state.change(|s| merge_window_settings(s, &json!({ "aiEffort": "low" }))).is_err());

        drop(lock);
        state.change(|s| merge_window_settings(s, &json!({ "aiEffort": "low" }))).unwrap();
        assert_eq!(state.problem(), None);
        assert!(copies(&path).is_empty());
        for settings in [state.snapshot(), RuntimeSettingsState::open(path).snapshot()] {
            assert_eq!((settings.profile, settings.modules.studio), (Some(Profile::Light), false));
            assert_eq!((settings.ai_effort.as_str(), settings.caspar_auto_start), ("low", true));
        }
    }

    #[test]
    fn the_window_cannot_change_the_profile_with_its_settings_or_empty_what_it_leaves_out() {
        let path = temp_file("merge");
        let state = RuntimeSettingsState::open(path.clone());
        state
            .change(|s| {
                s.profile = Some(Profile::Light);
                s.modules.studio = false;
                s.casparcg_executable_path = "D:/engine/casparcg.exe".into();
                Ok(())
            })
            .unwrap();
        state
            .change(|s| merge_window_settings(s, &json!({ "aiEffort": "low", "profile": "full", "modules": { "mcp": true } })))
            .unwrap();
        let reopened = RuntimeSettingsState::open(path).snapshot();
        assert_eq!(reopened.profile, Some(Profile::Light));
        assert_eq!(reopened.modules, Modules { studio: false, ..Modules::default() });
        assert_eq!(reopened.ai_effort, "low");
        assert_eq!(reopened.casparcg_executable_path, "D:/engine/casparcg.exe");
    }

    #[test]
    fn a_wrong_type_from_the_window_changes_nothing() {
        let state = RuntimeSettingsState::open(temp_file("wrong_type"));
        assert!(state.change(|s| merge_window_settings(s, &json!({ "debugEnabled": "yes" }))).is_err());
        assert!(state.change(|s| merge_window_settings(s, &json!([]))).is_err());
        assert!(!state.snapshot().debug_enabled);
    }

    #[test]
    fn a_small_pc_is_offered_the_light_profile() {
        assert_eq!(suggest_profile(8, Some(32.0)), Profile::Light);
        assert_eq!(suggest_profile(16, Some(8.0)), Profile::Light);
        assert_eq!(suggest_profile(16, Some(32.0)), Profile::Normal);
        assert_eq!(suggest_profile(16, None), Profile::Normal);
        assert!(memory_gib().is_none_or(|gib| gib > 0.5));
    }
}
