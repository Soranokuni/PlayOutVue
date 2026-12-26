use rosc::{OscPacket, OscType};
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Runtime, State};
use tokio::net::UdpSocket;
use tokio::sync::oneshot;

use crate::amcp::{validate_amcp_response, AmcpClient};
use crate::caspar_layers::CasparLayer;

const DEFAULT_CASPAR_OSC_PORT: u16 = 6250;
/// OSC listener bind host. Loopback only: CasparCG runs on this machine
/// (`amcp::CASPAR_AMCP_ADDR`), so no legitimate OSC traffic can come from the LAN.
const OSC_BIND_HOST: &str = "127.0.0.1";

/// Returns true when an OSC datagram source may drive playback state.
/// Only loopback peers are trusted; everything else is dropped before decoding.
pub fn is_trusted_osc_peer(peer: &std::net::SocketAddr) -> bool {
    peer.ip().is_loopback()
}
const CASPAR_ALIAS_DIR: &str = "__sota_caspar";

#[derive(Default)]
pub struct CasparOscListenerState(pub Mutex<CasparOscListenerControl>);

#[derive(Default)]
pub struct CasparOscListenerControl {
    pub port: Option<u16>,
    pub stop_tx: Option<oneshot::Sender<()>>,
    pub task: Option<JoinHandle<()>>,
    pub watchdog_task: Option<JoinHandle<()>>,
}

#[tauri::command]
pub async fn prepare_caspar_media_path(
    path: String,
    media_root: String,
    advertised_root: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        resolve_with_advertised_root(&path, &media_root, advertised_root.as_deref().unwrap_or(""))
    })
    .await
    .map_err(|error| format!("CasparCG path worker failed: {}", error))?
}

/// MEDIA-FALLBACK-HANDOFF AE-1: a path inside the transcoder's advertised
/// root is a registry asset. Its CasparCG path is the part below that root,
/// and the file must exist there under the local media root; otherwise the
/// take fails with a `[media-root]` message instead of the basename, `/media/`
/// and alias guesses below, which used to hide a wrong *Local media path*.
fn resolve_with_advertised_root(path: &str, media_root: &str, advertised_root: &str) -> Result<String, String> {
    if !advertised_root.trim().is_empty() {
        if let Some(strict) = crate::media_root::registry_relative_path(path, media_root, advertised_root) {
            let relative = strict?;
            if is_caspar_safe_path(&relative) {
                return Ok(relative);
            }
            let root = PathBuf::from(media_root.trim());
            let alias_path = ensure_ascii_alias(&root.join(&relative), &root)?;
            let alias_relative = alias_path
                .strip_prefix(&root)
                .map_err(|error| format!("Failed to relativize CasparCG alias path: {}", error))?;
            return Ok(normalize_caspar_path(alias_relative));
        }
    }
    resolve_caspar_media_path(path, media_root)
}

fn resolve_caspar_media_path(path: &str, media_root: &str) -> Result<String, String> {
    let source = PathBuf::from(path.trim());
    if source.as_os_str().is_empty() {
        return Err("Empty CasparCG path".to_string());
    }

    let source_exists = source.exists();
    let source_canonical = if source_exists {
        std::fs::canonicalize(&source).unwrap_or_else(|_| source.clone())
    } else {
        source.clone()
    };

    let media_root_path = PathBuf::from(media_root.trim());
    let media_root_canonical = if media_root_path.as_os_str().is_empty() {
        None
    } else if media_root_path.exists() {
        Some(std::fs::canonicalize(&media_root_path).unwrap_or(media_root_path.clone()))
    } else {
        Some(media_root_path.clone())
    };

    // ── Attempt 1: canonical strip_prefix (the happy path) ──
    if let Some(root) = media_root_canonical.as_ref() {
        if let Ok(relative) = source_canonical.strip_prefix(root) {
            let relative_str = normalize_caspar_path(relative);
            if is_caspar_safe_path(&relative_str) {
                return Ok(relative_str);
            }

            if source_exists {
                let alias_path = ensure_ascii_alias(&source_canonical, root)?;
                let alias_relative = alias_path
                    .strip_prefix(root)
                    .map_err(|error| format!("Failed to relativize CasparCG alias path: {}", error))?;
                return Ok(normalize_caspar_path(alias_relative));
            }
        }
    }

    // ── Attempt 2: case-insensitive, separator-agnostic string strip ──
    // This handles the common failure case where the source path was not
    // canonicalised (file not found, network share, etc.) and therefore
    // strip_prefix on the Path fails even though the media root prefix is
    // present.  We normalise both to forward-slash + lowercase and compare.
    if let Some(root) = media_root_canonical.as_ref().or(media_root_path.exists().then_some(&media_root_path)) {
        if let Some(relative_str) = try_string_strip_prefix(&source, root) {
            if is_caspar_safe_path(&relative_str) {
                return Ok(relative_str);
            }
        }

        // ── Attempt 3: try to locate the file relative to the media root ──
        // If the source path is just a filename or a partial path, try
        // joining it with the media root to see if the file exists there.
        if !source_exists {
            let file_name = source.file_name();
            if let Some(name) = file_name {
                let candidate = media_root_path.join(name);
                if candidate.exists() {
                    let candidate_canonical = std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
                    if let Ok(relative) = candidate_canonical.strip_prefix(
                        media_root_canonical.as_ref().unwrap_or(&media_root_path)
                    ) {
                        let relative_str = normalize_caspar_path(relative);
                        if is_caspar_safe_path(&relative_str) {
                            return Ok(relative_str);
                        }
                    }
                }

                // Also try searching subdirectories one level deep (e.g. videos/)
                if let Ok(entries) = std::fs::read_dir(&media_root_path) {
                    for entry in entries.flatten() {
                        if !entry.path().is_dir() { continue; }
                        let subdir_candidate = entry.path().join(name);
                        if subdir_candidate.exists() {
                            let subdir_canonical = std::fs::canonicalize(&subdir_candidate)
                                .unwrap_or_else(|_| subdir_candidate.clone());
                            if let Ok(relative) = subdir_canonical.strip_prefix(
                                media_root_canonical.as_ref().unwrap_or(&media_root_path)
                            ) {
                                let relative_str = normalize_caspar_path(relative);
                                if is_caspar_safe_path(&relative_str) {
                                    return Ok(relative_str);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ── Attempt 4: if the source path is already a safe relative path, return it ──
    let source_str = normalize_caspar_path(&source_canonical);
    if is_caspar_safe_path(&source_str) && !source_str.contains(':') && !source_str.starts_with('/') {
        // Only return as-is if it's a relative path (no drive letter, no leading /)
        return Ok(source_str);
    }

    // ── Attempt 4b: if the path is inside a /media/ directory, extract relative path ──
    let source_lower = source_str.to_lowercase();
    if let Some(media_idx) = source_lower.rfind("/media/") {
        let relative = &source_str[media_idx + "/media/".len()..];
        let relative_trimmed = relative.trim_start_matches('/');
        if is_caspar_safe_path(relative_trimmed) && !relative_trimmed.is_empty() {
            return Ok(relative_trimmed.to_string());
        }
    }

    // ── Attempt 5: non-ASCII path with existing file → create alias ──
    if !source_exists {
        return Err(format!(
            "CasparCG media file not found at '{}' (media root: '{}'). \
             Verify the file exists and the media path is configured correctly.",
            source_str,
            normalize_caspar_path(&media_root_path)
        ));
    }

    let Some(root) = media_root_canonical.as_ref().or(if !media_root_path.as_os_str().is_empty() { Some(&media_root_path) } else { None }) else {
        return Err(format!(
            "CasparCG cannot safely access path '{}' without a configured media root",
            source_str
        ));
    };

    let alias_path = ensure_ascii_alias(&source_canonical, root)?;
    let alias_relative = alias_path
        .strip_prefix(root)
        .map_err(|error| format!("Failed to relativize CasparCG alias path: {}", error))?;
    Ok(normalize_caspar_path(alias_relative))
}

/// Case-insensitive, separator-agnostic prefix stripping.
/// Normalises both paths to forward slashes and lowercase, then checks if
/// the source starts with the media root.  If so, returns the relative
/// portion (preserving the original casing of the source).
fn try_string_strip_prefix(source: &Path, media_root: &Path) -> Option<String> {
    let source_str = source.to_string_lossy().replace('\\', "/");
    let root_str = media_root.to_string_lossy().replace('\\', "/");

    // Strip Windows verbatim prefix from both
    let source_clean = strip_verbatim_prefix(&source_str);
    let root_clean = strip_verbatim_prefix(&root_str);

    let root_trimmed = root_clean.trim_end_matches('/');

    if root_trimmed.is_empty() {
        return None;
    }

    let source_lower = source_clean.to_lowercase();
    let root_lower = root_trimmed.to_lowercase();

    if source_lower.starts_with(&root_lower) {
        let relative = &source_clean[root_trimmed.len()..];
        let relative_trimmed = relative.trim_start_matches('/');
        if relative_trimmed.is_empty() {
            return None;
        }
        return Some(relative_trimmed.to_string());
    }

    None
}

fn strip_verbatim_prefix(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix("//?/").or_else(|| path.strip_prefix(r"\\?\")) {
        rest
    } else {
        path
    }
}

fn normalize_caspar_path(path: &Path) -> String {
    let mut s = path.to_string_lossy().replace('\\', "/");
    if s.starts_with("//?/") {
        s = s[4..].to_string();
    }
    s
}

fn is_caspar_safe_path(path: &str) -> bool {
    path.is_ascii() && !path.contains('"')
}

/// Audit T2-14: ASCII alias copies used to be fire-and-forget. A copy (when
/// hard-linking across volumes failed) went stale the moment the source was
/// re-exported, and nothing ever deleted aliases whose source was gone. The
/// alias directory now carries a manifest (`aliases.json`) recording the
/// source path, size and mtime of every alias, so a stale copy is replaced
/// at take time and [`gc_stale_aliases`] can remove orphans during a scan.
const ALIAS_MANIFEST_NAME: &str = "aliases.json";

#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
struct AliasEntry {
    source: String,
    size: u64,
    mtime_ms: u64,
}

#[derive(Debug, Default, Serialize, serde::Deserialize)]
struct AliasManifest {
    #[serde(default)]
    entries: std::collections::BTreeMap<String, AliasEntry>,
}

/// Serialises every load→mutate→save of an alias manifest in this process.
fn alias_manifest_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn load_alias_manifest(alias_dir: &Path) -> AliasManifest {
    std::fs::read_to_string(alias_dir.join(ALIAS_MANIFEST_NAME))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_alias_manifest(alias_dir: &Path, manifest: &AliasManifest) {
    if let Ok(json) = serde_json::to_string_pretty(manifest) {
        if let Err(error) = crate::atomic_fs::write_atomic(&alias_dir.join(ALIAS_MANIFEST_NAME), json.as_bytes()) {
            log::warn!("[CasparCG] Failed to persist alias manifest in '{}': {}", alias_dir.display(), error);
        }
    }
}

fn source_fingerprint(source: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(source).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((meta.len(), mtime_ms))
}

fn alias_file_name(source: &Path) -> String {
    let source_name = source
        .file_stem()
        .and_then(|stem| stem.to_str())
        .map(sanitize_ascii_component)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "asset".to_string());
    let extension = source.extension().and_then(|ext| ext.to_str()).unwrap_or_default();
    let hash = stable_hash(&normalize_caspar_path(source));
    if extension.is_empty() {
        format!("{}_{}", source_name, hash)
    } else {
        format!("{}_{}.{}", source_name, hash, extension)
    }
}

fn ensure_ascii_alias(source: &Path, media_root: &Path) -> Result<PathBuf, String> {
    let alias_dir = media_root.join(CASPAR_ALIAS_DIR);
    std::fs::create_dir_all(&alias_dir)
        .map_err(|error| format!("Failed to create CasparCG alias directory '{}': {}", alias_dir.display(), error))?;

    let alias_name = alias_file_name(source);
    let alias_path = alias_dir.join(&alias_name);
    let (size, mtime_ms) = source_fingerprint(source)
        .ok_or_else(|| format!("Cannot stat CasparCG alias source '{}'", source.display()))?;
    let expected = AliasEntry {
        source: normalize_caspar_path(source),
        size,
        mtime_ms,
    };

    let _guard = alias_manifest_lock().lock();
    let mut manifest = load_alias_manifest(&alias_dir);

    if alias_path.exists() {
        match manifest.entries.get(&alias_name) {
            Some(entry) if *entry == expected => return Ok(alias_path),
            Some(_) => {
                // Source changed since the alias was made: the copy is stale.
                log::info!(
                    "[CasparCG] Alias '{}' is stale (source changed); recreating",
                    alias_path.display()
                );
                let _ = std::fs::remove_file(&alias_path);
            }
            None => {
                // Pre-manifest alias. If it is a hard link it is by definition
                // current; a copy may be stale, but we cannot tell, so adopt it
                // and let a future source change trigger the replacement.
                manifest.entries.insert(alias_name.clone(), expected);
                save_alias_manifest(&alias_dir, &manifest);
                return Ok(alias_path);
            }
        }
    }

    match std::fs::hard_link(source, &alias_path) {
        Ok(()) => {}
        Err(hard_link_error) => {
            std::fs::copy(source, &alias_path)
                .map_err(|copy_error| format!(
                    "Failed to create CasparCG alias for '{}' (hard link error: {}; copy error: {})",
                    source.display(),
                    hard_link_error,
                    copy_error
                ))?;
        }
    }
    manifest.entries.insert(alias_name, expected);
    save_alias_manifest(&alias_dir, &manifest);
    Ok(alias_path)
}

/// Remove alias files whose source is gone or has changed, and legacy
/// (pre-manifest) alias files older than 30 days. Returns the number of
/// files removed. Cheap no-op when the media root has no alias directory.
pub fn gc_stale_aliases(media_root: &Path) -> usize {
    let alias_dir = media_root.join(CASPAR_ALIAS_DIR);
    if !alias_dir.is_dir() {
        return 0;
    }
    let _guard = alias_manifest_lock().lock();
    let mut manifest = load_alias_manifest(&alias_dir);
    let mut removed = 0usize;

    let stale: Vec<String> = manifest
        .entries
        .iter()
        .filter(|(_, entry)| {
            let source = PathBuf::from(&entry.source);
            match source_fingerprint(&source) {
                Some((size, mtime_ms)) => size != entry.size || mtime_ms != entry.mtime_ms,
                None => true, // source gone
            }
        })
        .map(|(name, _)| name.clone())
        .collect();
    for name in stale {
        let path = alias_dir.join(&name);
        if !path.exists() || std::fs::remove_file(&path).is_ok() {
            manifest.entries.remove(&name);
            removed += 1;
        }
    }

    // Legacy files never recorded in the manifest.
    const LEGACY_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);
    if let Ok(entries) = std::fs::read_dir(&alias_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
            if name == ALIAS_MANIFEST_NAME || manifest.entries.contains_key(name) || !path.is_file() {
                continue;
            }
            let old_enough = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| SystemTime::now().duration_since(t).ok())
                .map(|age| age > LEGACY_MAX_AGE)
                .unwrap_or(false);
            if old_enough && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }

    save_alias_manifest(&alias_dir, &manifest);
    if removed > 0 {
        log::info!("[CasparCG] Alias GC removed {} stale alias file(s) under '{}'", removed, alias_dir.display());
    }
    removed
}

fn sanitize_ascii_component(value: &str) -> String {
    let mut sanitized = String::with_capacity(value.len());
    let mut previous_was_separator = false;

    for ch in value.chars() {
        let keep = ch.is_ascii_alphanumeric();
        if keep {
            sanitized.push(ch.to_ascii_lowercase());
            previous_was_separator = false;
            continue;
        }

        if !previous_was_separator {
            sanitized.push('_');
            previous_was_separator = true;
        }
    }

    sanitized.trim_matches('_').chars().take(32).collect()
}

fn stable_hash(value: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

#[tauri::command]
pub async fn caspar_send_command(
    cmd: String,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    // Audit T2-2: the untyped passthrough is the widest IPC surface into the
    // on-air server. Only playout/telemetry verbs are accepted here; server
    // control (KILL/RESTART) belongs to the process supervisor.
    if !crate::amcp::is_allowed_passthrough_command(&cmd) {
        let verb = cmd.split_whitespace().next().unwrap_or("");
        return Err(format!(
            "AMCP verb '{}' is not permitted through caspar_send_command",
            verb
        ));
    }
    let resp = client.send(&cmd).await?;
    validate_amcp_response(&resp)?;
    Ok(resp.body)
}

#[tauri::command]
pub async fn configure_caspar_osc_listener<R: Runtime>(
    port: Option<u16>,
    app: AppHandle<R>,
    state: State<'_, CasparOscListenerState>,
    playback: State<'_, CasparPlaybackState>,
) -> Result<u16, String> {
    let target_port = port.unwrap_or(DEFAULT_CASPAR_OSC_PORT);
    if target_port == 0 {
        return Err("OSC port must be greater than 0".to_string());
    }

    {
        let guard = state.0.lock();
        if guard.port == Some(target_port) && guard.task.is_some() {
            return Ok(target_port);
        }
    }

    // Security: CasparCG is always driven over loopback (see amcp.rs
    // CASPAR_AMCP_ADDR), so its OSC feed can only legitimately arrive from
    // this machine. Binding all interfaces would let any LAN host inject
    // fake `/file/time` and `/file/path` messages and drive the on-air
    // advance state machine. Bind loopback only and additionally drop any
    // datagram whose source is not loopback (defence in depth in case the
    // bind address ever becomes configurable).
    //
    // Audit T2-15: bind the new socket *before* tearing down the running
    // listener. If the new port is unavailable the operator gets an error and
    // the on-air feed keeps flowing on the old port instead of being lost.
    let bind_addr = format!("{}:{}", OSC_BIND_HOST, target_port);
    let socket = UdpSocket::bind(&bind_addr)
        .await
        .map_err(|error| format!("Failed to bind CasparCG OSC listener on {}: {}", bind_addr, error))?;
    // An engine spawned while this socket is open must not inherit it, or it
    // keeps the port bound after a PlayOut crash and the relaunch cannot bind.
    crate::proc_util::disinherit_socket(&socket);

    let (existing_port, existing_stop_tx, existing_task, existing_watchdog) = {
        let mut guard = state.0.lock();
        (guard.port.take(), guard.stop_tx.take(), guard.task.take(), guard.watchdog_task.take())
    };

    if let Some(stop_tx) = existing_stop_tx {
        let _ = stop_tx.send(());
    }
    if let Some(task) = existing_task {
        let _ = task.await;
    }
    if let Some(watchdog) = existing_watchdog {
        watchdog.abort();
    }

    let (stop_tx, stop_rx) = oneshot::channel();
    let playback_state = playback.0.clone();
    let watchdog = spawn_playback_watchdog(app.clone(), playback_state.clone());
    let task = tauri::async_runtime::spawn(run_osc_listener(
        app.clone(),
        socket,
        bind_addr.clone(),
        stop_rx,
        playback_state,
    ));

    let mut guard = state.0.lock();
    guard.port = Some(target_port);
    guard.stop_tx = Some(stop_tx);
    guard.task = Some(task);
    guard.watchdog_task = Some(watchdog);

    if existing_port != Some(target_port) {
        app.emit(
            "caspar-osc-status",
            format!("Listening for CasparCG OSC on {}", bind_addr),
        )
        .ok();
    }

    Ok(target_port)
}

async fn run_osc_listener<R: Runtime>(
    app: AppHandle<R>,
    socket: UdpSocket,
    bind_addr: String,
    mut stop_rx: oneshot::Receiver<()>,
    playback_state: Arc<Mutex<PlaybackStateInner>>,
) {
    // Audit T2-15: CasparCG bundles every layer's OSC state per tick; a
    // channel with many layers (or long file paths) exceeds 4 KB and the
    // datagram was truncated into a decode error. UDP datagrams are at most
    // 64 KB, so this buffer can never truncate.
    let mut buffer = vec![0_u8; 65_536];
    let untrusted_osc_drops = std::sync::atomic::AtomicU64::new(0);
    let decode_failures = std::sync::atomic::AtomicU64::new(0);

    loop {
        tokio::select! {
            _ = &mut stop_rx => {
                break;
            }
            received = socket.recv_from(&mut buffer) => {
                let Ok((size, peer)) = received else {
                    continue;
                };

                if !is_trusted_osc_peer(&peer) {
                    let dropped = untrusted_osc_drops.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                    // Rate-limit the log: first drop, then every 1000th.
                    if dropped == 1 || dropped.is_multiple_of(1000) {
                        log::warn!(
                            "[CasparCG] Dropped OSC datagram from untrusted peer {} on {} (total dropped: {})",
                            peer, bind_addr, dropped
                        );
                    }
                    continue;
                }

                match rosc::decoder::decode_udp(&buffer[..size]) {
                    Ok((_remainder, packet)) => {
                        process_decoded_packet(&app, packet, &playback_state);
                        crate::caspar_fork::after_osc_packet(&app, &playback_state, now_ms());
                    }
                    Err(error) => {
                        let failures = decode_failures.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                        // Rate-limited: a malformed sender at 50 Hz would
                        // otherwise fill the log at 50 lines/s.
                        if failures == 1 || failures.is_multiple_of(500) {
                            log::warn!(
                                "[CasparCG] Failed to decode OSC packet on {} ({} bytes, total failures: {}): {}",
                                bind_addr, size, failures, error
                            );
                        }
                    }
                }
            }
        }
    }
}

fn process_decoded_packet<R: Runtime>(
    app: &AppHandle<R>,
    packet: OscPacket,
    playback_state: &Arc<Mutex<PlaybackStateInner>>,
) {
    match packet {
        OscPacket::Message(message) => {
            let address = message.addr;
            let args = message.args;

            if is_program_file_path_address(&address) {
                if let Some(OscType::String(path)) = args.first() {
                    handle_playback_path_osc(app, playback_state, path);
                }
            } else if is_program_file_time_address(&address) {
                let (position_ms, duration_ms) = parse_timing_payload_from_args(&args);
                handle_playback_osc(app, playback_state, position_ms, duration_ms);
            } else if let Some(message) = crate::caspar_fork::parse_fork_osc(
                crate::caspar_layers::PROGRAM_CHANNEL,
                CasparLayer::Video.layer(),
                &address,
                &args,
            ) {
                playback_state.lock().fork.observe(message);
            } else if let Some(message) = crate::caspar_fork::parse_fork_osc(
                crate::caspar_layers::PROGRAM_CHANNEL,
                CasparLayer::Live.layer(),
                &address,
                &args,
            ) {
                crate::caspar_fork::observe_live(app, playback_state, message);
            }
            // PERF-PLAN G1: every message used to be re-emitted to the WebView
            // as `caspar-osc` (thousands a second at 50 Hz, each formatted and
            // JSON-serialised under the webview/listener locks). Nothing has
            // listened since advance authority moved here; the path and time
            // handlers above are the only consumers of OSC.
        }
        OscPacket::Bundle(bundle) => {
            for content in bundle.content {
                process_decoded_packet(app, content, playback_state);
            }
        }
    }
}

fn parse_timing_payload_from_args(args: &[OscType]) -> (Option<u64>, Option<u64>) {
    if args.len() == 4 {
        let position_ms = arg_to_float(&args[2]).map(seconds_to_millis);
        let duration_ms = arg_to_float(&args[3]).map(seconds_to_millis);
        (position_ms, duration_ms)
    } else {
        let seconds = args.iter().filter_map(arg_to_float).collect::<Vec<_>>();
        let position_ms = seconds.first().copied().map(seconds_to_millis);
        let duration_ms = seconds.get(1).copied().map(seconds_to_millis);
        (position_ms, duration_ms)
    }
}

fn normalize_caspar_osc_path(path: &str) -> String {
    let mut p = path.replace('\\', "/").to_lowercase();
    if p.starts_with("//?/") {
        p = p[4..].to_string();
    }
    p = p.trim_matches(|c| c == '/' || c == '"' || c == ' ').to_string();
    if let Some(pos) = p.rfind('.') {
        let ext = &p[pos + 1..];
        if ext.len() >= 3 && ext.len() <= 4 {
            p = p[..pos].to_string();
        }
    }
    p
}

fn is_program_file_path_address(address: &str) -> bool {
    let normalized = address.trim();
    normalized == "/channel/1/stage/layer/10/file/path"
        || normalized == "/channel/1/stage/layer/10/foreground/file/path"
}

fn extract_raw_filename_lower(path_str: &str) -> String {
    let mut cleaned = path_str.replace('\\', "/");
    if let Some(rest) = cleaned.strip_prefix("//?/").or_else(|| cleaned.strip_prefix("\\\\?\\")) {
        cleaned = rest.to_string();
    }
    if cleaned.len() >= 2 && cleaned.chars().nth(1) == Some(':') {
        cleaned = cleaned[2..].to_string();
    }
    let p = std::path::Path::new(&cleaned);
    let filename = p.file_name()
        .and_then(|f| f.to_str())
        .unwrap_or(&cleaned);
    let mut filename_lower = filename.to_lowercase();
    if let Some(pos) = filename_lower.rfind('.') {
        let ext = &filename_lower[pos + 1..];
        if ext.len() >= 3 && ext.len() <= 4 {
            filename_lower = filename_lower[..pos].to_string();
        }
    }
    filename_lower
}

fn handle_playback_path_osc<R: Runtime>(
    app: &AppHandle<R>,
    state: &Arc<Mutex<PlaybackStateInner>>,
    path: &str,
) {
    let mut s = state.lock();
    // Fork mode: tags identify the row on air, so the path-switch advance,
    // the premature-AUTO detector and the foreground confirmation are off.
    if !s.is_playing || s.is_paused || s.fork.is_fork() {
        return;
    }

    let normalized_path = normalize_caspar_osc_path(path);
    let path_norm = extract_raw_filename_lower(path);
    let registered_norm = extract_raw_filename_lower(&s.registered_current_path);
    let matches_registered = !registered_norm.is_empty() && path_norm == registered_norm;
    let was_path_confirmed = s.path_confirmed;

    // Confirm the foreground has switched to the registered clip so /file/time
    // ticks are trusted again. A stale /file/path from the previous clip won't
    // match `registered_current_path`, so the post-take thrash guard stays
    // armed until the new clip is genuinely on air. For same-file subclips
    // the guard was never armed, so this is a no-op.
    if matches_registered {
        s.current_file_path = normalized_path.clone();
        s.path_confirmed = true;
    } else if registered_norm.is_empty() {
        // An initial registration (or a live source without a media path) has
        // no prior foreground identity to fence. Subsequent registrations must
        // receive a matching path before time packets can mutate the state.
        s.current_file_path = normalized_path.clone();
        s.path_confirmed = true;
    }

    let confirmed_uuid = if !was_path_confirmed
        && s.path_confirmed
        && !s.foreground_confirmation_emitted
    {
        s.foreground_confirmation_emitted = true;
        s.current_uuid.clone()
    } else {
        None
    };

    let expected_norm_opt = s.expected_next_path.as_deref().map(extract_raw_filename_lower);
    if let Some(expected_norm) = expected_norm_opt {
        // Guard against same-file transitions (e.g. a subclip that points to
        // the same media file as its parent). When the parent starts playing,
        // the OSC `/file/path` echoes the parent's path — which is identical to
        // the preloaded subclip's `expected_next_path`. Without this guard the
        // path-switch advance fires instantly, skipping the parent and jumping
        // to the subclip. We only fire when the foreground has *actually*
        // switched to a different file than the one the current item was
        // registered with.
        let now_mono = now_ms();

        // The preloaded clip is on air although the current clip is nowhere
        // near its end: CasparCG performed the AUTO transition prematurely.
        // Report it once, operator-visible, and let the gate keep the state
        // machine from acting on it (never re-issue PLAY).
        let outgoing_norm = extract_raw_filename_lower(&s.outgoing_path);
        if !s.premature_switch_flagged
            && is_premature_switch_observation(&path_norm, &expected_norm, &registered_norm, &outgoing_norm, s.path_confirmed)
            && is_premature_auto_switch(now_mono, s.auto_advance_not_before_ms, PREMATURE_SWITCH_MARGIN_MS)
        {
            s.premature_switch_flagged = true;
            let early_by_ms = s.auto_advance_not_before_ms.saturating_sub(now_mono);
            let message = format!(
                "Premature AUTO transition: CasparCG put the preloaded clip '{}' on air {} ms before the current clip '{}' ({:?}) was due to end. The rundown will show the wrong item as ON AIR until the next transition. Cause is usually a LOADBG issued before the current clip rendered its first frame.",
                path_norm, early_by_ms, registered_norm, s.current_uuid
            );
            log::error!("[CasparCG] {}", message);
            if let Some(diagnostics) = tauri::Manager::try_state::<crate::diagnostics::DiagnosticState>(app) {
                diagnostics.push("error", "caspar-playout", message.clone());
            }
            let payload = serde_json::json!({
                "currentUuid": s.current_uuid,
                "observedPath": normalized_path,
                "earlyByMs": early_by_ms,
                "message": message,
            });
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = app_clone.emit("caspar://premature-transition", payload);
            });
        }

        if s.path_confirmed
            && now_mono >= s.auto_advance_not_before_ms
            && path_norm == expected_norm
            && !registered_norm.is_empty()
            && path_norm != registered_norm
            && !s.transition_triggered {
                s.transition_triggered = true;
                s.advance_fired = true; // Sync the advance fired flag to prevent double-trigger
                s.expected_next_path = None; // Clear the expected next path state to avoid deadlock
                // The OSC path switch can be the event which asks the
                // frontend to register the next item. Preserve the observed
                // path so that registration can trust the already-on-air
                // foreground instead of waiting forever for another (possibly
                // one-shot) `/file/path` notification.
                s.observed_transition_path = Some(normalized_path.clone());
                s.current_file_path = normalized_path;

                let advance = PlaybackAdvance {
                    play_generation: s.play_generation,
                    take_id: s.take_id.clone(),
                    rundown_item_id: s.rundown_item_id.clone(),
                    playback_instance_id: s.playback_instance_id.clone(),
                    trim_revision: s.trim_revision,
                    current_uuid: s.current_uuid.clone(),
                    reason: "osc-path-switch".to_string(),
                    observed_position_ms: s.position_ms,
                    expected_duration_ms: s.duration_ms,
                    emitted_at_monotonic_ms: now_mono,
                };
                let app_clone = app.clone();
                drop(s); // release lock before emit
                tauri::async_runtime::spawn(async move {
                    let _ = app_clone.emit("caspar://advance", advance);
                });
                return;
            }
    }

    if let Some(current_uuid) = confirmed_uuid {
        let app_clone = app.clone();
        drop(s);
        tauri::async_runtime::spawn(async move {
            let _ = app_clone.emit("caspar://foreground-confirmed", serde_json::json!({
                "currentUuid": current_uuid,
            }));
        });
    }
}

fn is_program_file_time_address(address: &str) -> bool {
    let normalized = address.trim();
    normalized == "/channel/1/stage/layer/10/file/time"
        || normalized == "/channel/1/stage/layer/10/foreground/file/time"
}

fn seconds_to_millis(seconds: f64) -> u64 {
    (seconds * 1000.0).round() as u64
}

fn arg_to_float(arg: &OscType) -> Option<f64> {
    let seconds = match arg {
        OscType::Float(value) => Some(*value as f64),
        OscType::Double(value) => Some(*value),
        _ => None,
    }?;

    if !seconds.is_finite() || seconds.is_sign_negative() {
        return None;
    }

    Some(seconds)
}

// ---------------------------------------------------------------------------
// OSC-authoritative playback state machine (plan §2.1)
// ---------------------------------------------------------------------------

/// Advance fires when position is within this many ms of duration.
const ADVANCE_THRESHOLD_MS: u64 = 200;
/// Audit T1-4: after a fresh take the state machine ignores `/file/time`
/// samples until one lands in `[trim_in, trim_in + 2500 ms]`. If the first
/// sample that reaches us is already past that window (late registration,
/// a producer whose reported time base differs from the assumed trim_in),
/// the item would never tick or advance. Bound the wait.
const POSITION_RESET_MAX_WAIT_MS: u64 = 3000;
const POSITION_RESET_MAX_IGNORED_SAMPLES: u32 = 25;

/// How much earlier than the monotonic gate a foreground switch to the
/// preloaded clip must happen to be reported as a premature AUTO transition.
/// The gate itself already sits 300 ms before the expected end, so anything
/// more than a second early cannot be a legitimate EOF hand-off.
const PREMATURE_SWITCH_MARGIN_MS: u64 = 1000;

/// True when CasparCG put the *preloaded* clip on air while the current clip
/// still had more than `margin_ms` to run before its advance gate. Observed
/// 2026-09-18: `LOADBG … AUTO` issued before the just-PLAYed (SEEK'd) clip
/// rendered its first frame makes CasparCG's `frame_number()` (= time() -
/// start(), with time() == 0 before the first frame) wrap around, so the AUTO
/// trigger fires on the very next tick and the next clip replaces the one the
/// operator took. Rust owns the advance decision and must never re-issue
/// PLAY, so this is surfaced loudly rather than repaired automatically.
pub fn is_premature_auto_switch(now_mono_ms: u64, gate_ms: u64, margin_ms: u64) -> bool {
    gate_ms != u64::MAX && gate_ms != 0 && now_mono_ms.saturating_add(margin_ms) < gate_ms
}

/// Pure decision: does this foreground `/file/path` show the preloaded clip
/// on air in place of the registered one? All names are normalized
/// basenames. Until the registered clip has been seen on air
/// (`path_confirmed`), a path naming the outgoing clip's file is that clip's
/// tail, even when the clip queued after the next one is cut from the same
/// file. Incident 2026-09-23: A (subclip of X) -> B -> C (another subclip of
/// X) reported a premature switch on every B registration, while CasparCG
/// played A, B and C in order. Paths carry no trim, so the one case left
/// undetectable is C replacing B when both A and C come from the same file.
pub fn is_premature_switch_observation(
    path_norm: &str,
    expected_norm: &str,
    registered_norm: &str,
    outgoing_norm: &str,
    path_confirmed: bool,
) -> bool {
    if registered_norm.is_empty() || path_norm != expected_norm || path_norm == registered_norm {
        return false;
    }
    let is_outgoing_tail = !path_confirmed && !outgoing_norm.is_empty() && path_norm == outgoing_norm;
    !is_outgoing_tail
}

/// Pure decision: give up waiting for an in-window position sample and accept
/// the live position as-is.
pub fn should_abandon_position_reset_wait(now_mono_ms: u64, waiting_since_ms: u64, ignored_samples: u32) -> bool {
    now_mono_ms.saturating_sub(waiting_since_ms) >= POSITION_RESET_MAX_WAIT_MS
        || ignored_samples >= POSITION_RESET_MAX_IGNORED_SAMPLES
}
/// Throttle `caspar://playback-tick` to at most one emission per this interval.
const TICK_THROTTLE_MS: u64 = 100;
/// If no OSC packet arrives for this long while playing, the watchdog emits
/// `caspar://stalled` and arms a deadline fallback (plan §2.1).
const PLAYBACK_WATCHDOG_MS: u64 = 3000;
/// Watchdog tick cadence.
const WATCHDOG_TICK_MS: u64 = 250;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackTick {
    pub position_ms: u64,
    pub duration_ms: u64,
    pub current_uuid: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackAdvance {
    pub play_generation: u64,
    pub take_id: String,
    pub rundown_item_id: String,
    pub playback_instance_id: String,
    pub trim_revision: u64,
    pub current_uuid: Option<String>,
    pub reason: String,
    pub observed_position_ms: u64,
    pub expected_duration_ms: u64,
    pub emitted_at_monotonic_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStalled {
    pub current_uuid: Option<String>,
    pub gap_ms: u64,
}

/// Authoritative playback state, owned by Rust and updated from OSC.
pub struct PlaybackStateInner {
    pub current_uuid: Option<String>,
    pub play_generation: u64,
    pub take_id: String,
    pub rundown_item_id: String,
    pub playback_instance_id: String,
    pub trim_revision: u64,
    pub is_playing: bool,
    pub is_paused: bool,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub expected_out_point_ms: u64,
    pub current_file_path: String,
    pub expected_next_path: Option<String>,
    pub last_osc_at_ms: u64,
    pub last_tick_emit_ms: u64,
    pub advance_fired: bool,
    pub stall_emitted: bool,
    pub transition_triggered: bool,
    /// Previous OSC position, used to detect position stalls (EOF freeze).
    pub last_position_ms: u64,
    /// Consecutive watchdog ticks where the position has not advanced.
    pub position_stalled_ticks: u32,
    /// Whether the position has advanced at least once since playback started.
    pub position_ever_advanced: bool,
    pub registered_current_path: String,
    /// The previously registered clip's path while the new registration is
    /// not yet confirmed on air; its `/file/path` samples are the outgoing
    /// clip's tail, not a transition (see `is_premature_switch_observation`).
    pub outgoing_path: String,
    pub path_confirmed: bool,
    pub trim_in_ms: u64,
    pub trim_out_ms: u64,
    pub awaiting_position_reset: bool,
    /// Monotonic time the reset wait started and how many out-of-window
    /// samples were discarded since (see `should_abandon_position_reset_wait`).
    pub awaiting_reset_since_ms: u64,
    pub awaiting_reset_ignored_samples: u32,
    /// A foreground path observed by the path-switch advance. This bridges the
    /// hand-off where OSC reports the new foreground immediately before the
    /// frontend registers that item as the active playback state.
    pub observed_transition_path: Option<String>,
    /// Ensures the frontend receives at most one physical-foreground
    /// confirmation per registered item.
    pub foreground_confirmation_emitted: bool,
    /// At most one `caspar://foreground-position-confirmed` per registered
    /// item: emitted once a `/file/time` sample inside the post-take reset
    /// window was seen (or the wait was abandoned), i.e. once the new clip has
    /// demonstrably rendered its first frame. The frontend arms the next
    /// `LOADBG … AUTO` only after this.
    pub position_confirmation_emitted: bool,
    /// At most one premature-AUTO-transition report per registered item.
    pub premature_switch_flagged: bool,

    // Native Timing Gate & Progress Validation
    pub started_at_monotonic_ms: u64,
    pub auto_advance_not_before_ms: u64,
    pub accepted_post_take_samples: u8,
    pub last_observed_position_ms: u64,

    /// PlayOut fork: engine mode, event cursor and foreground tag. In fork
    /// mode the engine decides when a clip ends and reports it as an event;
    /// the advance inference below is switched off and only the clock runs.
    /// Not reset by `clear_playback_state`: it describes the engine.
    pub fork: crate::caspar_fork::ForkOscState,
}

impl Default for PlaybackStateInner {
    fn default() -> Self {
        PlaybackStateInner {
            current_uuid: None,
            play_generation: 0,
            take_id: String::new(),
            rundown_item_id: String::new(),
            playback_instance_id: String::new(),
            trim_revision: 0,
            is_playing: false,
            is_paused: false,
            position_ms: 0,
            duration_ms: 0,
            expected_out_point_ms: u64::MAX,
            current_file_path: String::new(),
            expected_next_path: None,
            last_osc_at_ms: 0,
            last_tick_emit_ms: 0,
            advance_fired: false,
            stall_emitted: false,
            transition_triggered: false,
            last_position_ms: 0,
            position_stalled_ticks: 0,
            position_ever_advanced: false,
            registered_current_path: String::new(),
            outgoing_path: String::new(),
            path_confirmed: true,
            trim_in_ms: 0,
            trim_out_ms: 0,
            awaiting_position_reset: false,
            awaiting_reset_since_ms: 0,
            awaiting_reset_ignored_samples: 0,
            observed_transition_path: None,
            foreground_confirmation_emitted: false,
            position_confirmation_emitted: false,
            premature_switch_flagged: false,
            started_at_monotonic_ms: 0,
            auto_advance_not_before_ms: 0,
            accepted_post_take_samples: 0,
            last_observed_position_ms: 0,
            fork: crate::caspar_fork::ForkOscState::default(),
        }
    }
}

/// Tauri-managed wrapper around the authoritative playback state.
#[derive(Clone, Default)]
pub struct CasparPlaybackState(pub Arc<Mutex<PlaybackStateInner>>);

fn now_ms() -> u64 {
    // Wall clock time can jump backwards/forwards because of NTP, DST or an
    // operator changing the workstation clock. Every playback deadline and
    // stale-packet gate must use one process-local monotonic epoch instead.
    static MONOTONIC_EPOCH: OnceLock<Instant> = OnceLock::new();
    MONOTONIC_EPOCH
        .get_or_init(Instant::now)
        .elapsed()
        .as_millis() as u64
}

/// Pure advance decision: exactly one advance per item.
/// Requires: position near end, now_ms >= auto_advance_not_before_ms, and required progress samples.
#[allow(clippy::too_many_arguments)]
pub fn playback_should_advance(
    is_playing: bool,
    is_paused: bool,
    advance_fired: bool,
    expected_out_point_ms: u64,
    position_ms: u64,
    now_monotonic_ms: u64,
    auto_advance_not_before_ms: u64,
    accepted_post_take_samples: u8,
    effective_duration_ms: u64,
) -> bool {
    let min_samples = if effective_duration_ms >= 2000 { 2 } else { 1 };
    is_playing
        && !is_paused
        && !advance_fired
        && position_ms > 0
        && expected_out_point_ms > 0
        && position_ms >= expected_out_point_ms.saturating_sub(ADVANCE_THRESHOLD_MS)
        && now_monotonic_ms >= auto_advance_not_before_ms
        && accepted_post_take_samples >= min_samples
}

/// Update playback state from a program-layer `/file/time` OSC message and emit
/// the throttled tick / single advance events (plan §2.1). Called from the OSC
/// listener loop.
fn handle_playback_osc<R: Runtime>(
    app: &AppHandle<R>,
    state: &Arc<Mutex<PlaybackStateInner>>,
    position_ms: Option<u64>,
    duration_ms: Option<u64>,
) {
    let now = now_ms();
    let mut s = state.lock();
    let mut foreground_confirmed_uuid: Option<String> = None;
    let mut position_confirmed_uuid: Option<String> = None;
    if !s.is_playing || s.is_paused {
        return;
    }

    // Fork mode: the engine advances by itself and reports `onair <tag>`;
    // `/file/time` only drives the UI clock.
    if s.fork.is_fork() {
        if let Some(pos) = position_ms {
            s.position_ms = pos.saturating_sub(s.trim_in_ms);
        }
        if let Some(dur) = duration_ms.filter(|&d| d > 0) {
            s.duration_ms = dur;
        }
        s.last_osc_at_ms = now;
        if now.saturating_sub(s.last_tick_emit_ms) >= TICK_THROTTLE_MS {
            s.last_tick_emit_ms = now;
            let tick = PlaybackTick {
                position_ms: s.position_ms,
                duration_ms: s.duration_ms,
                current_uuid: s.current_uuid.clone(),
            };
            let app_clone = app.clone();
            drop(s);
            tauri::async_runtime::spawn(async move {
                let _ = app_clone.emit("caspar://playback-tick", tick);
            });
        }
        return;
    }

    // Post-take OSC thrash guard: if the foreground path hasn't been confirmed
    // as the registered clip yet, ignore /file/time position updates. These
    // packets belong to the previous clip (still in flight over UDP after a
    // manual take) and would otherwise overwrite the zeroed elapsed timer with
    // the old clip's position (e.g. 5s, 11s…). We still refresh the OSC
    // heartbeat so the watchdog doesn't fire during the brief transition.
    if !s.path_confirmed {
        s.last_osc_at_ms = now;
        return;
    }

    if s.awaiting_position_reset {
        if let Some(pos) = position_ms {
            let start_window_end = s.trim_in_ms.saturating_add(2500);
            if pos >= s.trim_in_ms && pos <= start_window_end {
                s.awaiting_position_reset = false;
                if !s.foreground_confirmation_emitted {
                    s.foreground_confirmation_emitted = true;
                    foreground_confirmed_uuid = s.current_uuid.clone();
                }
                if !s.position_confirmation_emitted {
                    s.position_confirmation_emitted = true;
                    position_confirmed_uuid = s.current_uuid.clone();
                }
            } else {
                s.awaiting_reset_ignored_samples = s.awaiting_reset_ignored_samples.saturating_add(1);
                if should_abandon_position_reset_wait(now, s.awaiting_reset_since_ms, s.awaiting_reset_ignored_samples) {
                    let message = format!(
                        "Position reset window never observed for {:?} (trim_in={} ms, first accepted pos={} ms, ignored={}); accepting live position",
                        s.current_uuid, s.trim_in_ms, pos, s.awaiting_reset_ignored_samples
                    );
                    log::warn!("[CasparCG] {}", message);
                    // Operator-visible too: this is the signature of a clip
                    // that is not where the rundown thinks it is.
                    if let Some(diagnostics) = tauri::Manager::try_state::<crate::diagnostics::DiagnosticState>(app) {
                        diagnostics.push("warn", "caspar-playout", message);
                    }
                    s.awaiting_position_reset = false;
                    if !s.foreground_confirmation_emitted {
                        s.foreground_confirmation_emitted = true;
                        foreground_confirmed_uuid = s.current_uuid.clone();
                    }
                    if !s.position_confirmation_emitted {
                        s.position_confirmation_emitted = true;
                        position_confirmed_uuid = s.current_uuid.clone();
                    }
                    // fall through: this sample is accepted as the live position
                } else {
                    s.last_osc_at_ms = now;
                    return;
                }
            }
        } else {
            s.last_osc_at_ms = now;
            return;
        }
    }

    if let Some(pos) = position_ms {
        let norm_pos = pos.saturating_sub(s.trim_in_ms);
        s.position_ms = norm_pos;
        if norm_pos >= s.last_observed_position_ms.saturating_add(100) {
            s.accepted_post_take_samples = s.accepted_post_take_samples.saturating_add(1);
            s.last_observed_position_ms = norm_pos;
        }
    }
    if let Some(dur) = duration_ms {
        if dur > 0 && (s.expected_out_point_ms == 0 || s.expected_out_point_ms == u64::MAX || (dur as i64 - s.expected_out_point_ms as i64).abs() < 5000) {
            s.duration_ms = dur;
        }
    }
    s.last_osc_at_ms = now;

    // Track position stalls for EOF freeze detection.
    if position_ms.is_some() {
        if s.position_ms > s.last_position_ms + 40 {
            s.position_ever_advanced = true;
            s.position_stalled_ticks = 0;
        } else if s.position_ever_advanced && s.position_ms == s.last_position_ms {
            s.position_stalled_ticks += 1;
        }
        s.last_position_ms = s.position_ms;
    }

    let effective_dur = s.trim_out_ms.saturating_sub(s.trim_in_ms);
    let effective_dur = if effective_dur == 0 { s.expected_out_point_ms } else { effective_dur };

    // Position-based advance check (primary advance mechanism)
    if playback_should_advance(
        s.is_playing,
        s.is_paused,
        s.advance_fired,
        s.expected_out_point_ms,
        s.position_ms,
        now,
        s.auto_advance_not_before_ms,
        s.accepted_post_take_samples,
        effective_dur,
    ) {
        s.advance_fired = true;
        s.transition_triggered = true;
        let advance = PlaybackAdvance {
            play_generation: s.play_generation,
            take_id: s.take_id.clone(),
            rundown_item_id: s.rundown_item_id.clone(),
            playback_instance_id: s.playback_instance_id.clone(),
            trim_revision: s.trim_revision,
            current_uuid: s.current_uuid.clone(),
            reason: "osc-position".to_string(),
            observed_position_ms: s.position_ms,
            expected_duration_ms: s.duration_ms,
            emitted_at_monotonic_ms: now,
        };
        let app_clone = app.clone();
        let confirmation = foreground_confirmed_uuid;
        let position_confirmation = position_confirmed_uuid;
        drop(s);
        tauri::async_runtime::spawn(async move {
            if let Some(current_uuid) = confirmation {
                let _ = app_clone.emit("caspar://foreground-confirmed", serde_json::json!({
                    "currentUuid": current_uuid,
                }));
            }
            if let Some(current_uuid) = position_confirmation {
                let _ = app_clone.emit("caspar://foreground-position-confirmed", serde_json::json!({
                    "currentUuid": current_uuid,
                }));
            }
            let _ = app_clone.emit("caspar://advance", advance);
        });
        return;
    }

    // Throttled tick emission.
    let tick = if now.saturating_sub(s.last_tick_emit_ms) >= TICK_THROTTLE_MS {
        s.last_tick_emit_ms = now;
        Some(PlaybackTick {
            position_ms: s.position_ms,
            duration_ms: s.duration_ms,
            current_uuid: s.current_uuid.clone(),
        })
    } else {
        None
    };
    if foreground_confirmed_uuid.is_some() || position_confirmed_uuid.is_some() || tick.is_some() {
        let app_clone = app.clone();
        let confirmation = foreground_confirmed_uuid;
        let position_confirmation = position_confirmed_uuid;
        tauri::async_runtime::spawn(async move {
            if let Some(current_uuid) = confirmation {
                let _ = app_clone.emit("caspar://foreground-confirmed", serde_json::json!({
                    "currentUuid": current_uuid,
                }));
            }
            if let Some(current_uuid) = position_confirmation {
                let _ = app_clone.emit("caspar://foreground-position-confirmed", serde_json::json!({
                    "currentUuid": current_uuid,
                }));
            }
            if let Some(payload) = tick {
                let _ = app_clone.emit("caspar://playback-tick", payload);
            }
        });
    }
}

/// Spawn the watchdog task that detects OSC stalls and arms a deadline
/// fallback advance so a CasparCG OSC freeze cannot hang the rundown.
pub fn spawn_playback_watchdog<R: Runtime>(
    app: AppHandle<R>,
    state: Arc<Mutex<PlaybackStateInner>>,
) -> JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(WATCHDOG_TICK_MS)).await;
            let now = now_ms();
            let (emit_stall, emit_advance_payload) = {
                let mut s = state.lock();
                // Fork mode: the engine reports stalls (`stalled`) and fails
                // over itself; there is no inferred advance to back up.
                if s.fork.is_fork()
                    || !s.is_playing
                    || s.is_paused
                    || !s.path_confirmed
                    || s.current_uuid.is_none()
                    || s.advance_fired
                {
                    continue;
                }
                let gap = now.saturating_sub(s.last_osc_at_ms);
                let mut stall = false;
                let mut advance_reason = None;
                if gap >= PLAYBACK_WATCHDOG_MS {
                    if !s.stall_emitted {
                        s.stall_emitted = true;
                        stall = true;
                    }
                    let remaining = if s.expected_out_point_ms == u64::MAX {
                        u64::MAX
                    } else {
                        s.expected_out_point_ms.saturating_sub(s.position_ms)
                    };
                    let deadline = if remaining == u64::MAX {
                        u64::MAX
                    } else {
                        s.last_osc_at_ms.saturating_add(remaining)
                    };
                    if deadline != u64::MAX && now >= deadline && now >= s.auto_advance_not_before_ms {
                        s.advance_fired = true;
                        s.transition_triggered = true;
                        advance_reason = Some("watchdog-deadline".to_string());
                    }
                } else if gap >= 1500
                    && s.position_ms > 0
                        && s.expected_out_point_ms > 0
                        && s.expected_out_point_ms != u64::MAX
                        && s.position_ms >= s.expected_out_point_ms.saturating_sub(2000)
                        && now >= s.auto_advance_not_before_ms
                    {
                        s.advance_fired = true;
                        s.transition_triggered = true;
                        advance_reason = Some("eof-watchdog".to_string());
                    }

                if advance_reason.is_none()
                    && s.position_ever_advanced
                    && s.position_stalled_ticks >= 6
                    && s.expected_out_point_ms != u64::MAX
                    && s.position_ms >= s.expected_out_point_ms.saturating_sub(5000)
                    && now >= s.auto_advance_not_before_ms
                {
                    s.advance_fired = true;
                    s.transition_triggered = true;
                    advance_reason = Some("eof-position-stall".to_string());
                } else if advance_reason.is_none()
                    && !s.position_ever_advanced
                    && s.position_stalled_ticks >= 20
                    && s.position_ms == 0
                    && now >= s.auto_advance_not_before_ms
                {
                    s.advance_fired = true;
                    s.transition_triggered = true;
                    advance_reason = Some("frame-0-decode-stall".to_string());
                }

                let payload = advance_reason.map(|reason| PlaybackAdvance {
                    play_generation: s.play_generation,
                    take_id: s.take_id.clone(),
                    rundown_item_id: s.rundown_item_id.clone(),
                    playback_instance_id: s.playback_instance_id.clone(),
                    trim_revision: s.trim_revision,
                    current_uuid: s.current_uuid.clone(),
                    reason,
                    observed_position_ms: s.position_ms,
                    expected_duration_ms: s.duration_ms,
                    emitted_at_monotonic_ms: now,
                });

                (stall, payload)
            };

            if emit_stall {
                let (uuid, gap) = {
                    let s = state.lock();
                    (s.current_uuid.clone(), now_ms().saturating_sub(s.last_osc_at_ms))
                };
                let _ = app.emit(
                    "caspar://stalled",
                    PlaybackStalled {
                        current_uuid: uuid,
                        gap_ms: gap,
                    },
                );
            }
            if let Some(payload) = emit_advance_payload {
                let _ = app.emit("caspar://advance", payload);
            }
        }
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn register_playback_internal(
    s: &mut PlaybackStateInner,
    uuid: String,
    duration_ms: u64,
    expected_out_point_ms: u64,
    current_path: String,
    next_path: Option<String>,
    trim_in_ms: u64,
    play_generation: Option<u64>,
    take_id: Option<String>,
    rundown_item_id: Option<String>,
    playback_instance_id: Option<String>,
    trim_revision: Option<u64>,
    trim_out_ms: Option<u64>,
    is_adopted: Option<bool>,
    elapsed_ms: Option<u64>,
    now_mono: u64,
) -> bool {
    let adopted = is_adopted.unwrap_or(false);
    let initial_elapsed = elapsed_ms.unwrap_or(0);

    s.current_uuid = Some(uuid.clone());
    s.play_generation = play_generation.unwrap_or(0);
    s.take_id = take_id.unwrap_or_default();
    s.rundown_item_id = rundown_item_id.unwrap_or_else(|| uuid.clone());
    s.playback_instance_id = playback_instance_id.unwrap_or_default();
    s.trim_revision = trim_revision.unwrap_or(0);
    s.is_playing = true;
    s.is_paused = false;
    s.duration_ms = duration_ms;
    s.trim_in_ms = trim_in_ms;

    let mut out_point = expected_out_point_ms;
    if out_point == 0 {
        if duration_ms == 0 {
            out_point = u64::MAX;
        } else {
            out_point = duration_ms;
        }
    }
    s.expected_out_point_ms = out_point;
    let t_out = trim_out_ms.unwrap_or_else(|| trim_in_ms.saturating_add(if out_point != u64::MAX { out_point } else { duration_ms }));
    s.trim_out_ms = t_out;

    let normalized_elapsed = if adopted {
        initial_elapsed.saturating_sub(trim_in_ms)
    } else {
        0
    };
    s.position_ms = normalized_elapsed;

    let old_registered = s.registered_current_path.clone();
    let transitioned_before_registration = s
        .observed_transition_path
        .as_deref()
        .map(|observed| {
            extract_raw_filename_lower(observed)
                == extract_raw_filename_lower(&current_path)
        })
        .unwrap_or(false);
    let same_file_transition_before_registration = s.transition_triggered
        && !old_registered.is_empty()
        && extract_raw_filename_lower(&old_registered)
            == extract_raw_filename_lower(&current_path);

    s.path_confirmed = adopted
        || old_registered.is_empty()
        || transitioned_before_registration
        || same_file_transition_before_registration;
    s.outgoing_path = if s.path_confirmed { String::new() } else { old_registered.clone() };

    s.current_file_path = current_path.clone();
    s.registered_current_path = current_path;
    s.expected_next_path = next_path;
    s.last_osc_at_ms = now_mono;
    s.last_tick_emit_ms = 0;
    s.advance_fired = false;
    s.stall_emitted = false;
    s.transition_triggered = false;
    s.last_position_ms = normalized_elapsed;
    s.position_stalled_ticks = 0;
    s.position_ever_advanced = adopted && normalized_elapsed > 0;
    s.awaiting_position_reset = !adopted;
    s.awaiting_reset_since_ms = now_mono;
    s.awaiting_reset_ignored_samples = 0;
    s.observed_transition_path = None;

    let foreground_confirmed_now = adopted
        || (s.path_confirmed && !same_file_transition_before_registration);
    s.foreground_confirmation_emitted = foreground_confirmed_now;
    // An adopted (already running) clip has rendered frames long ago; a fresh
    // registration must wait for the reset-window sample.
    s.position_confirmation_emitted = adopted;
    s.premature_switch_flagged = false;

    // Native Monotonic Timing Gate & Sample Progress Init
    let effective_duration_ms = t_out.saturating_sub(trim_in_ms);
    let effective_duration_ms = if effective_duration_ms == 0 { out_point } else { effective_duration_ms };
    let early_tolerance_ms = if effective_duration_ms >= 2000 { 300 } else { 0 };
    let remaining_duration_ms = if adopted {
        effective_duration_ms.saturating_sub(normalized_elapsed)
    } else {
        effective_duration_ms
    };
    s.started_at_monotonic_ms = now_mono;
    s.auto_advance_not_before_ms = now_mono.saturating_add(remaining_duration_ms.saturating_sub(early_tolerance_ms));
    // Audit T1-4: with an unknown duration (`out_point == u64::MAX`) the
    // arithmetic above armed a gate at u64::MAX, which permanently blocked the
    // path-switch advance and every watchdog fallback -- a LOADBG AUTO
    // transition CasparCG performed was never reported and the rundown
    // desynced. Position-based advance is still impossible without a
    // duration (`playback_should_advance` requires a finite out point), so
    // simply do not gate the other mechanisms.
    if out_point == u64::MAX {
        s.auto_advance_not_before_ms = now_mono;
    }
    s.accepted_post_take_samples = if adopted { 2 } else { 0 };
    s.last_observed_position_ms = normalized_elapsed;

    foreground_confirmed_now
}

/// Register the current item with the Rust state machine; Rust then owns advance.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn caspar_register_playback<R: Runtime>(
    uuid: String,
    duration_ms: u64,
    expected_out_point_ms: u64,
    current_path: String,
    next_path: Option<String>,
    trim_in_ms: u64,
    play_generation: Option<u64>,
    take_id: Option<String>,
    rundown_item_id: Option<String>,
    playback_instance_id: Option<String>,
    trim_revision: Option<u64>,
    trim_out_ms: Option<u64>,
    is_adopted: Option<bool>,
    elapsed_ms: Option<u64>,
    state: State<'_, CasparPlaybackState>,
    app: AppHandle<R>,
) -> Result<(), String> {
    let now = now_ms();
    let mut s = state.0.lock();
    let foreground_confirmed_now = register_playback_internal(
        &mut s,
        uuid,
        duration_ms,
        expected_out_point_ms,
        current_path,
        next_path,
        trim_in_ms,
        play_generation,
        take_id,
        rundown_item_id,
        playback_instance_id,
        trim_revision,
        trim_out_ms,
        is_adopted,
        elapsed_ms,
        now,
    );

    let confirmed_uuid = if foreground_confirmed_now {
        s.current_uuid.clone()
    } else {
        None
    };
    let position_confirmed_now = s.position_confirmation_emitted;
    drop(s);
    if let Some(current_uuid) = confirmed_uuid {
        let _ = app.emit("caspar://foreground-confirmed", serde_json::json!({
            "currentUuid": current_uuid,
        }));
        if position_confirmed_now {
            let _ = app.emit("caspar://foreground-position-confirmed", serde_json::json!({
                "currentUuid": current_uuid,
            }));
        }
    }

    Ok(())
}

/// Toggle the paused state. When paused, the watchdog and OSC EOF advance are
/// suppressed so a frozen producer does not trigger a spurious advance.
#[tauri::command]
pub async fn caspar_set_playback_paused(
    paused: bool,
    state: State<'_, CasparPlaybackState>,
) -> Result<(), String> {
    let mut s = state.0.lock();
    if paused {
        s.is_paused = true;
    } else {
        s.is_paused = false;
        // Resuming: reset the OSC clock so the watchdog doesn't immediately fire
        // based on the stale pre-pause timestamp.
        s.last_osc_at_ms = now_ms();
    }
    Ok(())
}

/// Clear playback state (called by Vue stop()/advance-to-end).
#[tauri::command]
pub async fn caspar_clear_playback(state: State<'_, CasparPlaybackState>) -> Result<(), String> {
    let mut s = state.0.lock();
    clear_playback_state(&mut s);
    Ok(())
}

/// Clear playback only when the caller still owns the registered UUID. A stale
/// frontend dispatch uses this after its token is superseded; it must never
/// clear a newer manual take that has already registered another item.
#[tauri::command]
pub async fn caspar_clear_playback_if_uuid(
    uuid: String,
    state: State<'_, CasparPlaybackState>,
) -> Result<(), String> {
    let mut s = state.0.lock();
    if s.current_uuid.as_deref() == Some(uuid.as_str()) {
        clear_playback_state(&mut s);
    }
    Ok(())
}

fn clear_playback_state(s: &mut PlaybackStateInner) {
    s.current_uuid = None;
    s.play_generation = 0;
    s.take_id.clear();
    s.rundown_item_id.clear();
    s.playback_instance_id.clear();
    s.trim_revision = 0;
    s.is_playing = false;
    s.is_paused = false;
    s.position_ms = 0;
    s.duration_ms = 0;
    s.trim_in_ms = 0;
    s.trim_out_ms = 0;
    s.expected_out_point_ms = u64::MAX;
    s.current_file_path = String::new();
    s.registered_current_path = String::new();
    s.outgoing_path = String::new();
    s.path_confirmed = true;
    s.expected_next_path = None;
    s.last_osc_at_ms = 0;
    s.last_tick_emit_ms = 0;
    s.advance_fired = false;
    s.stall_emitted = false;
    s.transition_triggered = false;
    s.last_position_ms = 0;
    s.position_stalled_ticks = 0;
    s.position_ever_advanced = false;
    s.awaiting_position_reset = false;
    s.observed_transition_path = None;
    s.foreground_confirmation_emitted = false;
    s.position_confirmation_emitted = false;
    s.premature_switch_flagged = false;
    s.started_at_monotonic_ms = 0;
    s.auto_advance_not_before_ms = 0;
    s.accepted_post_take_samples = 0;
    s.last_observed_position_ms = 0;
}

// ---------------------------------------------------------------------------
// Typed AMCP Tauri commands (plan §1.3)
// ---------------------------------------------------------------------------

/// Add a CG template to a layer with a JSON payload (serde-serialized, fixing
/// the broken hand-rolled `escapeJson`).
///
/// The CG commands reject a non-2xx reply. They used to return the body as
/// success, so `CG UPDATE` on a layer emptied by an engine restart (`404`)
/// looked like a live update and the advisory/station-ID template was never
/// re-added.
#[tauri::command]
pub async fn caspar_cg_add(
    channel: u8,
    layer: u16,
    template: String,
    play: bool,
    data: serde_json::Value,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    if !crate::amcp::is_safe_template_name(&template) {
        return Err(format!("CG template name '{}' contains disallowed characters", template));
    }
    let data_str = serde_json::to_string(&data).map_err(|e| format!("CG payload serialize: {}", e))?;
    let cmd = crate::amcp::cg_add_cmd(channel, layer, 1, &template, play, &data_str);
    let resp = client.send(&cmd).await?;
    validate_amcp_response(&resp)?;
    Ok(resp.body)
}

/// Update a CG template's data (live, e.g. crawl text).
#[tauri::command]
pub async fn caspar_cg_update(
    channel: u8,
    layer: u16,
    data: serde_json::Value,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    let data_str = serde_json::to_string(&data).map_err(|e| format!("CG payload serialize: {}", e))?;
    let cmd = crate::amcp::cg_update_cmd(channel, layer, 1, &data_str);
    let resp = client.send(&cmd).await?;
    validate_amcp_response(&resp)?;
    Ok(resp.body)
}

/// Play a previously-added CG template.
#[tauri::command]
pub async fn caspar_cg_play(
    channel: u8,
    layer: u16,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    let cmd = crate::amcp::cg_play_cmd(channel, layer, 1);
    let resp = client.send(&cmd).await?;
    validate_amcp_response(&resp)?;
    Ok(resp.body)
}

/// Stop a CG template.
#[tauri::command]
pub async fn caspar_cg_stop(
    channel: u8,
    layer: u16,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    let cmd = crate::amcp::cg_stop_cmd(channel, layer, 1);
    let resp = client.send(&cmd).await?;
    validate_amcp_response(&resp)?;
    Ok(resp.body)
}

/// Typed image producer: `PLAY <ch>-<layer> "<path>"`.
#[tauri::command]
pub async fn caspar_play_image(
    channel: u8,
    layer: u16,
    path: String,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    let cmd = crate::amcp::play_image_cmd(channel, layer, &path);
    let resp = client.send(&cmd).await?;
    if resp.code >= 400 {
        return Err(format!("CasparCG error {}: {}", resp.code, resp.body));
    }
    Ok(resp.body)
}

/// Targeted clear of a single layer: `CLEAR <ch>-<layer>`.
#[tauri::command]
pub async fn caspar_clear_layer(
    channel: u8,
    layer: u16,
    client: State<'_, AmcpClient>,
) -> Result<String, String> {
    let cmd = crate::amcp::clear_layer_cmd(channel, layer);
    let resp = client.send(&cmd).await?;
    Ok(resp.body)
}

/// Helper used by Rust-side audit logging: assert no MIXER FILL is ever sent to
/// CG template layers 32/33. Returns true if the layer is safe for MIXER.
#[allow(dead_code)]
pub fn mixer_safe_for_layer(layer: u16) -> bool {
    CasparLayer::from_layer(layer)
        .map(|l| l.supports_mixer())
        .unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;


    #[test]
    fn osc_listener_trusts_only_loopback_peers() {
        use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
        assert!(is_trusted_osc_peer(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 6250)));
        assert!(is_trusted_osc_peer(&SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 6250)));
        assert!(!is_trusted_osc_peer(&SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 40)), 6250)));
        assert!(!is_trusted_osc_peer(&SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 7)), 6250)));
        assert!(!is_trusted_osc_peer(&SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 6250)));
    }

    #[test]
    fn position_reset_wait_is_bounded_by_time_and_sample_count() {
        assert!(!should_abandon_position_reset_wait(1_000, 1_000, 0));
        assert!(!should_abandon_position_reset_wait(1_000 + POSITION_RESET_MAX_WAIT_MS - 1, 1_000, 3));
        assert!(should_abandon_position_reset_wait(1_000 + POSITION_RESET_MAX_WAIT_MS, 1_000, 0));
        assert!(should_abandon_position_reset_wait(1_000, 1_000, POSITION_RESET_MAX_IGNORED_SAMPLES));
        // monotonic clock never goes backwards, but never panic if it did
        assert!(!should_abandon_position_reset_wait(500, 1_000, 0));
    }

    #[test]
    fn unknown_duration_registration_does_not_arm_an_infinite_gate() {
        let mut state = PlaybackStateInner::default();
        let now = 250_000;
        register_playback_internal(
            &mut state,
            "live-ish".to_string(),
            0,
            0,
            "C:/Media/unknown.mxf".to_string(),
            Some("C:/Media/next.mp4".to_string()),
            0,
            Some(3),
            Some("take-3".to_string()),
            Some("live-ish".to_string()),
            Some("inst-3".to_string()),
            Some(0),
            None,
            Some(false),
            Some(0),
            now,
        );
        assert_eq!(state.expected_out_point_ms, u64::MAX);
        assert_eq!(state.auto_advance_not_before_ms, now, "gate must not be u64::MAX");
        assert_eq!(state.awaiting_reset_since_ms, now);
        assert_eq!(state.awaiting_reset_ignored_samples, 0);
        // Position-based advance still impossible without a finite out point.
        assert!(!playback_should_advance(
            true, false, false, u64::MAX, 10_000, now + 10_000, state.auto_advance_not_before_ms, 5, u64::MAX
        ));
    }

    #[test]
    fn osc_listener_bind_host_is_loopback() {
        assert_eq!(OSC_BIND_HOST, "127.0.0.1");
    }
    /// Advance fires exactly once near EOF and not before (plan §5 state machine).
    #[test]
    fn advance_fires_once_near_eof() {
        let now = 10_000;
        let not_before = 5_000;
        let samples = 2;
        let eff_dur = 10_000;

        // Mid-playback: no advance.
        assert!(!playback_should_advance(true, false, false, 10_000, 5_000, now, not_before, samples, eff_dur));
        // Just before threshold: no advance.
        assert!(!playback_should_advance(true, false, false, 10_000, 10_000 - ADVANCE_THRESHOLD_MS - 1, now, not_before, samples, eff_dur));
        // Within threshold: advance.
        assert!(playback_should_advance(true, false, false, 10_000, 10_000 - ADVANCE_THRESHOLD_MS, now, not_before, samples, eff_dur));
        // At/over end: advance.
        assert!(playback_should_advance(true, false, false, 10_000, 10_000, now, not_before, samples, eff_dur));

        // Timing gate block: now < not_before → no advance
        assert!(!playback_should_advance(true, false, false, 10_000, 10_000, 4_000, not_before, samples, eff_dur));
        // Insufficient samples block: samples < 2 → no advance for 10s clip
        assert!(!playback_should_advance(true, false, false, 10_000, 10_000, now, not_before, 1, eff_dur));

        // Guard: once fired, never again (exactly one advance per item).
        assert!(!playback_should_advance(true, false, true, 10_000, 10_000, now, not_before, samples, eff_dur));
    }

    #[test]
    fn trim_in_normalization_prevents_immediate_advance() {
        let now = 145_360;
        let not_before = 100_000;
        let samples = 2;

        // Absolute OSC pos 367800ms, trim_in=367800ms → normalized=0 → no advance
        let trim_in: u64 = 367_800;
        let raw_pos: u64 = 367_800;
        let normalized = raw_pos.saturating_sub(trim_in);
        let out_point: u64 = 145_360;
        assert!(!playback_should_advance(true, false, false, out_point, normalized, now, not_before, samples, out_point));

        // Near end: normalized=145200ms → advance fires
        let raw_near_end = trim_in + out_point - 100;
        let normalized_near_end = raw_near_end.saturating_sub(trim_in);
        assert!(playback_should_advance(true, false, false, out_point, normalized_near_end, now, not_before, samples, out_point));
    }

    /// Paused playback never advances (prevents the watchdog from advancing a
    /// frozen producer — the pause-flag fix).
    #[test]
    fn paused_never_advances() {
        assert!(!playback_should_advance(true, true, false, 10_000, 10_000, 10_000, 5_000, 2, 10_000));
    }

    /// No duration (unknown) -> no advance via OSC EOF; the watchdog deadline
    /// handles the fallback path instead (plan §2.1).
    #[test]
    fn unknown_duration_no_osc_advance() {
        assert!(!playback_should_advance(true, false, false, 0, 0, 10_000, 5_000, 2, 0));
    }

    /// mixer_safe_for_layer enforces no MIXER FILL on CG template layers 32/33
    /// (plan §1.1 rule / §5 audit assertion).
    #[test]
    fn mixer_forbidden_on_template_layers() {
        assert!(!mixer_safe_for_layer(CasparLayer::Explanation.layer()));
        assert!(!mixer_safe_for_layer(CasparLayer::Crawl.layer()));
        // Image layers allow MIXER.
        assert!(mixer_safe_for_layer(CasparLayer::StationLogo.layer()));
        assert!(mixer_safe_for_layer(CasparLayer::Rating.layer()));
        assert!(mixer_safe_for_layer(CasparLayer::Tp.layer()));
        // Program/live layers: MIXER is not applied by the CG path.
        assert!(!mixer_safe_for_layer(CasparLayer::Video.layer()));
        assert!(!mixer_safe_for_layer(CasparLayer::Live.layer()));
    }

    /// Verify that is_program_file_time_address only matches layer 10 OSC addresses.
    #[test]
    fn is_program_file_time_address_filters_correctly() {
        // Valid layer 10 addresses
        assert!(is_program_file_time_address("/channel/1/stage/layer/10/file/time"));
        assert!(is_program_file_time_address("/channel/1/stage/layer/10/foreground/file/time"));
        assert!(is_program_file_time_address("  /channel/1/stage/layer/10/file/time  ")); // trim check

        // Invalid addresses (other layers or channel-level)
        assert!(!is_program_file_time_address("/channel/1/foreground/file/time"));
        assert!(!is_program_file_time_address("/channel/1/stage/layer/30/foreground/file/time"));
        assert!(!is_program_file_time_address("/channel/2/stage/layer/10/file/time"));
        assert!(!is_program_file_time_address("/channel/1/stage/layer/10/some/other/path"));
    }

    /// Verify parse_timing_payload_from_args correctly extracts values for 4-argument,
    /// 2-argument, and fallback structures.
    #[test]
    fn parse_timing_payload_from_args_extracts_correctly() {
        use rosc::OscType;

        // 4 arguments: [current_frame, total_frames, current_seconds, total_seconds]
        let args_4 = vec![
            OscType::Int(1127),
            OscType::Int(9246),
            OscType::Float(45.08),
            OscType::Float(369.84),
        ];
        let (pos_4, dur_4) = parse_timing_payload_from_args(&args_4);
        assert_eq!(pos_4, Some(45080));
        assert_eq!(dur_4, Some(369840));

        // 2 arguments: [current_seconds, total_seconds]
        let args_2 = vec![
            OscType::Float(10.5),
            OscType::Float(120.0),
        ];
        let (pos_2, dur_2) = parse_timing_payload_from_args(&args_2);
        assert_eq!(pos_2, Some(10500));
        assert_eq!(dur_2, Some(120000));

        // Fallback or 1 argument
        let args_1 = vec![
            OscType::Float(5.2),
        ];
        let (pos_1, dur_1) = parse_timing_payload_from_args(&args_1);
        assert_eq!(pos_1, Some(5200));
        assert_eq!(dur_1, None);
    }

    #[test]
    fn premature_auto_switch_is_detected_only_well_before_the_gate() {
        // Gate 20 s away: a switch now is premature.
        assert!(is_premature_auto_switch(1_000, 21_000, PREMATURE_SWITCH_MARGIN_MS));
        // Within the margin of the gate: legitimate EOF hand-off.
        assert!(!is_premature_auto_switch(20_500, 21_000, PREMATURE_SWITCH_MARGIN_MS));
        assert!(!is_premature_auto_switch(21_000, 21_000, PREMATURE_SWITCH_MARGIN_MS));
        assert!(!is_premature_auto_switch(25_000, 21_000, PREMATURE_SWITCH_MARGIN_MS));
        // Unknown duration (T1-4: gate disarmed) or never armed: never flag.
        assert!(!is_premature_auto_switch(1_000, u64::MAX, PREMATURE_SWITCH_MARGIN_MS));
        assert!(!is_premature_auto_switch(1_000, 0, PREMATURE_SWITCH_MARGIN_MS));
    }

    #[test]
    fn registration_resets_position_confirmation_and_premature_flag() {
        let now = 5_000_000;
        let mut state = PlaybackStateInner {
            position_confirmation_emitted: true,
            premature_switch_flagged: true,
            ..PlaybackStateInner::default()
        };
        register_playback_internal(
            &mut state,
            "fresh".to_string(),
            60_000,
            60_000,
            "C:/Media/a.mp4".to_string(),
            Some("C:/Media/b.mp4".to_string()),
            2_000,
            Some(1),
            Some("take-1".to_string()),
            Some("fresh".to_string()),
            Some("inst-1".to_string()),
            Some(0),
            Some(62_000),
            Some(false),
            Some(0),
            now,
        );
        assert!(!state.position_confirmation_emitted, "a fresh take must wait for the reset-window sample");
        assert!(!state.premature_switch_flagged);
        assert!(state.awaiting_position_reset);

        // Adopting an already running clip needs no wait.
        register_playback_internal(
            &mut state,
            "adopted".to_string(),
            60_000,
            60_000,
            "C:/Media/b.mp4".to_string(),
            None,
            0,
            Some(2),
            Some("take-2".to_string()),
            Some("adopted".to_string()),
            Some("inst-2".to_string()),
            Some(0),
            Some(60_000),
            Some(true),
            Some(20_000),
            now,
        );
        assert!(state.position_confirmation_emitted);
        assert!(!state.awaiting_position_reset);

        clear_playback_state(&mut state);
        assert!(!state.position_confirmation_emitted);
        assert!(!state.premature_switch_flagged);
    }

    #[test]
    fn premature_switch_ignores_the_outgoing_clip_when_the_clip_after_next_shares_its_file() {
        // 2026-09-23 12:46:16: 3_arias (subclip) -> 1c registered -> 3_arias
        // (another subclip) preloaded next. The outgoing clip's path is not
        // a transition while 1c has not been seen on air.
        assert!(!is_premature_switch_observation("3_arias", "3_arias", "1c", "3_arias", false));
        // 12:40:46: 9b -> 3_arias subclip registered -> 9b subclip next.
        assert!(!is_premature_switch_observation("9b", "9b", "3_arias", "9b", false));
        // Once 1c is confirmed on air, the next clip's file appearing is a
        // real premature AUTO even though A came from the same file.
        assert!(is_premature_switch_observation("3_arias", "3_arias", "1c", "3_arias", true));
    }

    #[test]
    fn premature_switch_still_reports_a_skipped_clip() {
        // 2026-09-23 10:53:15: LOADBG 9b overwrote 1c in the background, and
        // CasparCG cut 3_arias -> 9b. 1c never reached air (not confirmed),
        // and 9b is not the outgoing file.
        assert!(is_premature_switch_observation("9b", "9b", "1c", "3_arias", false));
        // Unrelated paths are never a premature switch.
        assert!(!is_premature_switch_observation("1c", "9b", "1c", "3_arias", false));
        assert!(!is_premature_switch_observation("zz", "9b", "1c", "3_arias", true));
        assert!(!is_premature_switch_observation("9b", "9b", "", "3_arias", true));
    }

    #[test]
    fn registration_remembers_the_outgoing_path_only_until_confirmed() {
        let mut state = PlaybackStateInner {
            registered_current_path: "C:/Media/3_arias.mp4".to_string(),
            ..PlaybackStateInner::default()
        };
        register_playback_internal(
            &mut state,
            "b".to_string(),
            22_120,
            22_120,
            "C:/Media/1c.mp4".to_string(),
            Some("C:/Media/3_arias.mp4".to_string()),
            0,
            Some(1),
            None,
            None,
            None,
            None,
            Some(22_120),
            Some(false),
            None,
            1_000,
        );
        assert!(!state.path_confirmed);
        assert_eq!(state.outgoing_path, "C:/Media/3_arias.mp4");

        // A first registration has nothing outgoing to fence.
        clear_playback_state(&mut state);
        assert!(state.outgoing_path.is_empty());
        register_playback_internal(
            &mut state,
            "a".to_string(),
            22_120,
            22_120,
            "C:/Media/1c.mp4".to_string(),
            None,
            0,
            Some(1),
            None,
            None,
            None,
            None,
            Some(22_120),
            Some(false),
            None,
            1_000,
        );
        assert!(state.path_confirmed);
        assert!(state.outgoing_path.is_empty());
    }

    #[test]
    fn clearing_stale_playback_resets_every_advance_gate() {
        let mut state = PlaybackStateInner {
            current_uuid: Some("old-item".to_string()),
            is_playing: true,
            is_paused: true,
            path_confirmed: false,
            advance_fired: true,
            expected_next_path: Some("next-item".to_string()),
            awaiting_position_reset: true,
            observed_transition_path: Some("old-item".to_string()),
            foreground_confirmation_emitted: true,
            auto_advance_not_before_ms: 99_999,
            accepted_post_take_samples: 2,
            ..PlaybackStateInner::default()
        };

        clear_playback_state(&mut state);

        assert!(state.current_uuid.is_none());
        assert!(!state.is_playing);
        assert!(!state.is_paused);
        assert!(state.path_confirmed);
        assert!(!state.advance_fired);
        assert!(state.expected_next_path.is_none());
        assert!(!state.awaiting_position_reset);
        assert!(state.observed_transition_path.is_none());
        assert!(!state.foreground_confirmation_emitted);
        assert_eq!(state.auto_advance_not_before_ms, 0);
        assert_eq!(state.accepted_post_take_samples, 0);
    }

    #[test]
    fn register_playback_internal_handles_adopted_and_fresh_playback() {
        let mut state = PlaybackStateInner::default();
        let now = 100_000;

        // Fresh playback
        let confirmed = register_playback_internal(
            &mut state,
            "fresh-uuid".to_string(),
            60_000,
            60_000,
            "C:/Media/clip1.mp4".to_string(),
            Some("C:/Media/clip2.mp4".to_string()),
            0,
            Some(1),
            Some("take-1".to_string()),
            Some("fresh-uuid".to_string()),
            Some("inst-1".to_string()),
            Some(0),
            Some(60_000),
            Some(false),
            Some(0),
            now,
        );

        assert!(confirmed);
        assert!(state.is_playing);
        assert!(!state.is_paused);
        assert_eq!(state.position_ms, 0);
        assert!(state.awaiting_position_reset);
        assert_eq!(state.accepted_post_take_samples, 0);
        // 60000ms duration with >=2000ms tolerance is 300ms
        assert_eq!(state.auto_advance_not_before_ms, now + 60_000 - 300);

        // Adopted running playback (e.g. at 20_000ms into a 60_000ms clip)
        let adopted_confirmed = register_playback_internal(
            &mut state,
            "adopted-uuid".to_string(),
            60_000,
            60_000,
            "C:/Media/clip1.mp4".to_string(),
            Some("C:/Media/clip2.mp4".to_string()),
            0,
            Some(2),
            Some("adopt-1".to_string()),
            Some("adopted-uuid".to_string()),
            Some("inst-2".to_string()),
            Some(0),
            Some(60_000),
            Some(true),
            Some(20_000),
            now,
        );

        assert!(adopted_confirmed);
        assert!(state.path_confirmed);
        assert!(!state.awaiting_position_reset);
        assert_eq!(state.position_ms, 20_000);
        assert_eq!(state.last_position_ms, 20_000);
        assert_eq!(state.last_observed_position_ms, 20_000);
        assert!(state.position_ever_advanced);
        assert_eq!(state.accepted_post_take_samples, 2);
        // Remaining duration is 40_000ms; gate should be now + 40_000 - 300
        assert_eq!(state.auto_advance_not_before_ms, now + 40_000 - 300);

        // Adopted running playback with trim (trim_in: 10_000, trim_out: 50_000, raw_elapsed: 25_000)
        let trimmed_adopted = register_playback_internal(
            &mut state,
            "adopted-trimmed-uuid".to_string(),
            60_000,
            40_000,
            "C:/Media/clip2.mp4".to_string(),
            None,
            10_000,
            Some(3),
            Some("adopt-2".to_string()),
            Some("adopted-trimmed-uuid".to_string()),
            Some("inst-3".to_string()),
            Some(0),
            Some(50_000),
            Some(true),
            Some(25_000),
            now,
        );

        assert!(trimmed_adopted);
        // normalized_elapsed = 25_000 - 10_000 = 15_000
        assert_eq!(state.position_ms, 15_000);
        assert_eq!(state.last_position_ms, 15_000);
        assert_eq!(state.last_observed_position_ms, 15_000);
        assert!(state.position_ever_advanced);
        // effective_duration = 50_000 - 10_000 = 40_000
        // remaining_duration = 40_000 - 15_000 = 25_000
        // gate = now + 25_000 - 300
        assert_eq!(state.auto_advance_not_before_ms, now + 25_000 - 300);
    }

    #[test]
    fn test_resolve_caspar_media_path_extracts_media_relative_path() {
        // Path inside a media/ folder with empty media_root
        let path = "C:/CasparCG/media/videos/clip1.mp4";
        let resolved = resolve_caspar_media_path(path, "").unwrap();
        assert_eq!(resolved, "videos/clip1.mp4");

        // Windows backslash path
        let win_path = r"C:\Users\Shado\Downloads\casparcg\media\videos\clip2.mp4";
        let resolved_win = resolve_caspar_media_path(win_path, "").unwrap();
        assert_eq!(resolved_win, "videos/clip2.mp4");

        // Relative path already safe
        let rel_path = "videos/clip3.mp4";
        let resolved_rel = resolve_caspar_media_path(rel_path, "").unwrap();
        assert_eq!(resolved_rel, "videos/clip3.mp4");
    }
    // ── Audit T2-14: alias manifest / GC ─────────────────────────────────────

    fn temp_media_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "playout_alias_{}_{}_{}",
            tag,
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn alias_is_recorded_reused_and_replaced_when_source_changes() {
        let root = temp_media_root("lifecycle");
        let source = root.join("Καλημέρα.mp4");
        std::fs::write(&source, b"v1").unwrap();

        let alias = ensure_ascii_alias(&source, &root).unwrap();
        assert!(alias.exists());
        let manifest = load_alias_manifest(&root.join(CASPAR_ALIAS_DIR));
        assert_eq!(manifest.entries.len(), 1);

        // Same source, unchanged: same alias, no rewrite.
        let again = ensure_ascii_alias(&source, &root).unwrap();
        assert_eq!(again, alias);

        // Source re-exported (different size): alias is refreshed.
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&source, b"version two").unwrap();
        let refreshed = ensure_ascii_alias(&source, &root).unwrap();
        assert_eq!(refreshed, alias, "alias name is path-stable");
        assert_eq!(std::fs::read(&refreshed).unwrap(), b"version two");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn gc_removes_aliases_whose_source_is_gone_or_changed() {
        let root = temp_media_root("gc");
        let keep_src = root.join("Ένα.mp4");
        let gone_src = root.join("Δύο.mp4");
        std::fs::write(&keep_src, b"keep").unwrap();
        std::fs::write(&gone_src, b"gone").unwrap();
        let keep_alias = ensure_ascii_alias(&keep_src, &root).unwrap();
        let gone_alias = ensure_ascii_alias(&gone_src, &root).unwrap();
        // Break the hard link relationship so removing the source does not
        // also make the alias disappear on its own.
        let _ = std::fs::remove_file(&gone_alias);
        std::fs::write(&gone_alias, b"stale copy").unwrap();
        std::fs::remove_file(&gone_src).unwrap();

        // An untracked legacy file that is fresh must survive.
        let alias_dir = root.join(CASPAR_ALIAS_DIR);
        let legacy = alias_dir.join("legacy_123.mp4");
        std::fs::write(&legacy, b"legacy").unwrap();

        assert_eq!(gc_stale_aliases(&root), 1);
        assert!(keep_alias.exists());
        assert!(!gone_alias.exists());
        assert!(legacy.exists());
        let manifest = load_alias_manifest(&alias_dir);
        assert_eq!(manifest.entries.len(), 1);

        // No alias dir → no-op.
        assert_eq!(gc_stale_aliases(&root.join("nowhere")), 0);
        let _ = std::fs::remove_dir_all(&root);
    }
}
