mod app_identity;
mod atomic_fs;
mod proc_util;
mod scanner;
mod stream;
mod trimmer;
mod audio_peaks;
mod playlist;
mod db;
mod diagnostics;
mod runtime_settings;
mod media_server;
mod media_index;
mod caspar;
mod caspar_layers;
mod caspar_fork;
mod amcp;
mod caspar_config;
mod caspar_config_patch;
mod filesystem;
mod ingestor_api;
mod transcoder_sidecar;
mod caspar_process;
mod secrets;
mod studio_server;
mod ai_designer;
mod graphics;
mod recovery;
mod media_root;
mod fallback_media;
mod preflight;
mod mcp;

use studio_server::{save_studio_default_preset, get_studio_default_preset};

use caspar::{caspar_send_command, configure_caspar_osc_listener, prepare_caspar_media_path, CasparOscListenerState, caspar_cg_add, caspar_cg_update, caspar_cg_play, caspar_cg_stop, caspar_play_image, caspar_clear_layer, caspar_register_playback, caspar_clear_playback, caspar_clear_playback_if_uuid, caspar_set_playback_paused, CasparPlaybackState};
use amcp::AmcpClient;
use caspar_process::{
    caspar_process_adopt, caspar_process_check_port, caspar_process_get_status, caspar_process_restart,
    caspar_process_start, caspar_process_stop, caspar_process_validate_path,
    CasparProcessSupervisor, DEFAULT_AMCP_PORT,
};
use caspar_config::{apply_caspar_decklink_config, caspar_graphics_templates, caspar_test_connection, deploy_caspar_templates, find_default_caspar_config, load_caspar_config, open_advisory_in_editor, open_cg_studio_in_browser, open_template_directory, read_svg_file, save_caspar_config_raw, save_caspar_config_structured};
use diagnostics::{clear_diagnostic_logs, export_diagnostic_logs, get_diagnostic_logs, push_diagnostic_log, redact_path_for_diagnostics, DiagnosticState, init_background_logger};
use tauri::Manager;
use tauri::menu::MenuBuilder;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use runtime_settings::{apply_runtime_settings, get_app_profile, set_app_profile, RuntimeSettingsState};
use scanner::{get_media_probe_status, save_media_trim_profile, scan_media, scan_directory, start_media_probe, warm_media_cache, DbState, MediaProbeState};
use stream::extract_web_stream;
use trimmer::{get_media_preview_info, compute_frame_trim, parse_timecode};
use audio_peaks::{cancel_audio_peaks, get_audio_peaks};
use playlist::{save_playlist, load_playlist};
use filesystem::{browse_filesystem, find_default_logos_dir, get_disk_space, get_file_created_times, get_image_dimensions, list_filesystem_roots, verify_paths_exist};
use ingestor_api::{
    auto_purge_ingestor_recycle_bin, check_ingestor_health, create_ingestor_subclip,
    list_ingestor_assets, list_ingestor_folder_colors, list_ingestor_recycle_bin,
    move_ingestor_asset, purge_ingestor_asset, purge_ingestor_folder, purge_ingestor_recycle_bin,
    rename_ingestor_asset, resolve_ingestor_asset, resolve_ingestor_assets_batch,
    restore_ingestor_asset, restore_ingestor_folder, set_ingestor_folder_color,
    spawn_ingestor_heartbeat, trash_ingestor_asset, trash_ingestor_folder, update_ingestor_rating,
    update_ingestor_tp, update_ingestor_trim,
};
use transcoder_sidecar::verify_playback_ready;
use db::{MediaDb, default_db_path};

/// Return an HTTP URL that streams a local file to <video src="…">
/// No memory pressure — the media_server streams in 64 KB chunks.
///
/// Only for files inside a media folder: the server refuses anything else, and
/// here the operator is told why.
#[tauri::command]
async fn get_media_url<R: tauri::Runtime>(app: tauri::AppHandle<R>, path: String) -> Result<String, String> {
    let asked = path.clone();
    let look = tauri::async_runtime::spawn_blocking(move || {
        let roots = media_root::playback_roots(&app);
        let look = |path: &str| media_server::resolve_in_roots(std::path::Path::new(path.trim()), &roots).map(|_| path.trim().to_string());
        // The transcoder may call the same folder by another name than this PC.
        let found = look(&asked).or_else(|status| {
            media_root::path_on_this_pc(&app, &asked).and_then(|path| look(&path).ok()).ok_or(status)
        });
        (roots, found)
    });
    let (roots, found) = tokio::time::timeout(std::time::Duration::from_secs(5), look)
        .await
        .map_err(|_| "The media folder did not answer within 5 s.".to_string())?
        .map_err(|e| format!("The preview check failed: {}", e))?;
    let folders = roots.join(", ");
    media_server::set_roots(roots);
    match found {
        Ok(path) => Ok(media_server::url_for(&path)),
        Err(404) => Err(format!("File not found on disk: {}", path)),
        Err(_) if folders.is_empty() => Err("Set the local media path in Settings to preview clips.".to_string()),
        Err(_) => Err(format!("No preview: the file is not a media file inside {}.", folders)),
    }
}

/// Startup-time error reporting that is safe in a `windows_subsystem = "windows"`
/// binary: `eprintln!` panics if stderr is a closed pipe, which would abort
/// the on-air app on a harmless warning. Writes to the log facade (once the
/// plugin is up) and best-effort to stderr.
/// PERF F-16: the main window is created hidden (`visible: false` in
/// tauri.conf.json) so the operator never sees a white, unstyled frame while
/// the bundle parses. The frontend calls `frontend_ready` after its first DOM
/// commit; `MAIN_WINDOW_REVEAL_FALLBACK` guarantees the window still appears
/// if that call never arrives (frontend crash before mount, dev-server hiccup).
const MAIN_WINDOW_REVEAL_FALLBACK: std::time::Duration = std::time::Duration::from_secs(4);

fn reveal_main_window(app: &tauri::AppHandle, reason: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        return;
    }
    if let Err(error) = window.show() {
        log::warn!("Failed to show main window ({}): {}", reason, error);
        return;
    }
    let _ = window.set_focus();
    log::info!("Main window revealed ({})", reason);
}

#[tauri::command]
fn frontend_ready(app: tauri::AppHandle) {
    reveal_main_window(&app, "frontend mounted");
}

fn startup_error(message: &str) {
    log::error!("{}", message);
    use std::io::Write as _;
    let _ = writeln!(std::io::stderr(), "[PlayOut] {}", message);
}

/// Audit T1-6: capture every panic into a crash report file and the log
/// before the default hook runs. With `panic = "unwind"` the process keeps
/// running for panics inside spawned tasks; for a panic on the main thread
/// this still guarantees a post-mortem artefact exists.
fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let report = format!(
            "PlayOut panic\ntime: {}\nthread: {}\nlocation: {}\nmessage: {}\n\nbacktrace:\n{}\n",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0),
            thread.name().unwrap_or("<unnamed>"),
            info.location().map(|l| l.to_string()).unwrap_or_default(),
            info.payload()
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| info.payload().downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "<non-string panic payload>".to_string()),
            std::backtrace::Backtrace::force_capture()
        );
        log::error!("{}", report);
        diagnostics::push_caspar_process_log("PANIC", &report);
        // With `panic = "unwind"` a panic in a spawned task is contained, but
        // one on the main thread takes the event loop and the process down.
        // Start a replacement first; it waits for this process to exit.
        if thread.name() == Some("main") && recovery::auto_restart_allowed() {
            recovery::spawn_replacement("fatal panic on the main thread");
        }
        if let Some(mut dir) = dirs_next::data_dir() {
            dir.push(crate::app_identity::identifier());
            dir.push("crash-reports");
            let _ = std::fs::create_dir_all(&dir);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let _ = std::fs::write(dir.join(format!("panic-{}.txt", stamp)), report.as_bytes());
        }
        default_hook(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_panic_hook();

    // An automatic relaunch waits for the instance it replaces to exit, so
    // the two never hold the instance lock (and with it CasparCG) at once.
    let args: Vec<String> = std::env::args().collect();
    let recovered_launch = args.iter().any(|a| a == recovery::RECOVERED_FLAG);
    if !recovery::wait_for_predecessor(args.iter().cloned()) {
        startup_error("Relaunch cancelled: the previous PlayOut instance is still running");
        return;
    }

    // Start the local media streaming server (async, random port, no memory overhead)
    let _media_server_runtime = match tokio::runtime::Runtime::new() {
        Ok(rt) => {
            if let Err(error) = rt.block_on(media_server::start()) {
                startup_error(&format!("Media server disabled: {}", error));
                None
            } else {
                Some(rt)
            }
        }
        Err(error) => {
            startup_error(&format!("Failed to start bootstrap runtime for media server: {}", error));
            None
        }
    };

    // Open (or create) the SQLite media metadata cache
    let db_path = default_db_path();
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let media_db = match MediaDb::open(&db_path) {
        Ok(db) => db,
        Err(error) => {
            startup_error(&format!("Media DB open failed: {}. Using in-memory fallback.", error));
            match MediaDb::open(std::path::Path::new(":memory:")) {
                Ok(memory_db) => memory_db,
                Err(memory_error) => {
                    startup_error(&format!("In-memory media DB fallback failed: {}. Media cache disabled.", memory_error));
                    MediaDb::disabled(format!("Media cache unavailable: {}; fallback failed: {}", error, memory_error))
                }
            }
        }
    };
    let settings_state = RuntimeSettingsState::default();
    let secrets_state = secrets::SecretsState::open(&settings_state);
    let debug_enabled = settings_state.snapshot().debug_enabled;
    let diagnostics = DiagnosticState::default();
    diagnostics.set_enabled(debug_enabled);
    let recovery_state = recovery::RecoveryState::boot(recovered_launch);
    recovery::set_crash_loop(recovery_state.crash_loop());
    recovery::sync_auto_restart(settings_state.snapshot().playout_auto_restart);
    let supervisor = CasparProcessSupervisor::new(DEFAULT_AMCP_PORT);
    let amcp_client = AmcpClient::new();
    if !supervisor.is_primary() {
        amcp_client.set_read_only(true);
    }

    let mut context = tauri::generate_context!();
    if app_identity::has_profile() {
        context.config_mut().identifier = app_identity::identifier().to_string();
        // A test instance must not be mistaken for the one on air.
        for window in &mut context.config_mut().app.windows {
            window.title = format!("{} [{}]", window.title, app_identity::identifier());
        }
    }

    let app = match tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // Audit T1-7: the plugin default rotates at 40 KB with KeepOne, i.e.
        // ~80 KB of history on a 24/7 broadcast host. Keep 10 x 50 MiB.
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .max_file_size(50 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(10))
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        .manage(diagnostics)
        .manage(settings_state)
        .manage(secrets_state)
        .manage(mcp::McpState::default())
        .manage(DbState(media_db))
        .manage(MediaProbeState::default())
        .manage(CasparOscListenerState::default())
        .manage(CasparPlaybackState::default())
        .manage(supervisor)
        .manage(amcp_client)
        .manage(recovery_state)
        .invoke_handler(tauri::generate_handler![
            scan_media,
            scan_directory,
            warm_media_cache,
            start_media_probe,
            get_media_probe_status,
            save_media_trim_profile,
            apply_runtime_settings,
            get_app_profile,
            set_app_profile,
            secrets::secrets_status,
            secrets::secret_set,
            secrets::secret_delete,
            secrets::secret_adopt,
            get_diagnostic_logs,
            clear_diagnostic_logs,
            export_diagnostic_logs,
            push_diagnostic_log,
            redact_path_for_diagnostics,
            extract_web_stream,
            get_media_preview_info,
            compute_frame_trim,
            parse_timecode,
            get_audio_peaks,
            cancel_audio_peaks,
            get_media_url,
            save_playlist,
            load_playlist,
            caspar_send_command,
            configure_caspar_osc_listener,
            prepare_caspar_media_path,
            caspar_cg_add,
            caspar_cg_update,
            caspar_cg_play,
            caspar_cg_stop,
            caspar_play_image,
            caspar_clear_layer,
            caspar_register_playback,
            caspar_clear_playback,
            caspar_clear_playback_if_uuid,
            caspar_set_playback_paused,
            caspar_fork::caspar_fork_probe,
            caspar_fork::caspar_fork_events,
            caspar_fork::caspar_fork_item,
            caspar_fork::caspar_fork_queue_clear,
            caspar_fork::caspar_fork_queue_remove,
            caspar_fork::caspar_fork_onair,
            caspar_fork::caspar_fork_fallback,
            caspar_fork::caspar_fork_fallback_list,
            caspar_fork::caspar_engine_detect,
            caspar_fork::caspar_engine_state,
            caspar_fork::caspar_engine_asrun,
            media_root::media_root_status,
            media_root::fix_caspar_media_path,
            fallback_media::check_local_media_path,
            fallback_media::fallback_self_test,
            preflight::preflight_rows,
            find_default_caspar_config,
            load_caspar_config,
            save_caspar_config_raw,
            save_caspar_config_structured,
            apply_caspar_decklink_config,
            deploy_caspar_templates,
            caspar_graphics_templates,
            open_cg_studio_in_browser,
            open_advisory_in_editor,
            open_template_directory,
            read_svg_file,
            caspar_test_connection,
            list_filesystem_roots,
            browse_filesystem,
            verify_paths_exist,
            get_file_created_times,
            get_disk_space,
            find_default_logos_dir,
            get_image_dimensions,
            resolve_ingestor_asset,
            resolve_ingestor_assets_batch,
            move_ingestor_asset,
            rename_ingestor_asset,
            update_ingestor_trim,
            update_ingestor_rating,
            update_ingestor_tp,
            create_ingestor_subclip,
            purge_ingestor_asset,
            list_ingestor_assets,
            check_ingestor_health,
            list_ingestor_folder_colors,
            set_ingestor_folder_color,
            trash_ingestor_asset,
            trash_ingestor_folder,
            restore_ingestor_asset,
            restore_ingestor_folder,
            list_ingestor_recycle_bin,
            purge_ingestor_recycle_bin,
            purge_ingestor_folder,
            auto_purge_ingestor_recycle_bin,
            verify_playback_ready,
            caspar_process_get_status,
            caspar_process_adopt,
            caspar_process_start,
            caspar_process_stop,
            caspar_process_restart,
            caspar_process_validate_path,
            caspar_process_check_port,
            save_studio_default_preset,
            get_studio_default_preset,
            graphics::bank_status,
            graphics::bank_list,
            graphics::bank_get,
            graphics::bank_save,
            graphics::bank_versions,
            graphics::bank_restore,
            graphics::bank_duplicate,
            graphics::bank_update_meta,
            graphics::bank_delete,
            graphics::bank_undelete,
            graphics::bank_log,
            graphics::bank_import_asset,
            graphics::bank_import_asset_bytes,
            graphics::bank_asset_info,
            graphics::bank_asset_data,
            graphics::graphics_set_logo,
            graphics::graphics_logo_image,
            graphics::brand::brand_get,
            graphics::brand::brand_set,
            graphics::brand::brand_versions,
            graphics::brand::brand_restore,
            graphics::brand::brand_import,
            graphics::brand::brand_export,
            graphics::brand::brand_logo_remove,
            graphics::air::graphics_take,
            graphics::air::graphics_down,
            graphics::air::graphics_all_down,
            graphics::air::graphics_cancel,
            graphics::air::graphics_on_air,
            graphics::air::graphics_reconcile,
            graphics::air::graphics_seen,
            mcp::mcp_status,
            mcp::window::mcp_answer,
            mcp::desk::mcp_requests,
            mcp::desk::mcp_approve,
            mcp::desk::mcp_put_aside,
            mcp::desk::mcp_bring_back,
            mcp::mcp_retry,
            mcp::mcp_new_token,
            mcp::mcp_revoke,
            frontend_ready,
            recovery::recovery_boot_info,
            recovery::recovery_ack_previous,
            recovery::recovery_checkpoint_update,
            recovery::recovery_note,
            recovery::recovery_history,
            recovery::recovery_ui_pong,
            recovery::recovery_live_playback
        ])
        .setup(|app| {
            init_background_logger();
            let app_handle = app.handle().clone();
            spawn_ingestor_heartbeat(app_handle);

            let recovery = app.state::<recovery::RecoveryState>().inner().clone();
            recovery.spawn_writer(app.handle().clone());
            // Release builds only: in `tauri dev` a devtools breakpoint would
            // read as a hung UI and be reloaded.
            if cfg!(not(debug_assertions)) {
                recovery.spawn_ui_watchdog(app.handle().clone());
            }

            if runtime_settings::get_modules(app.handle()).mcp {
                let mcp_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move { mcp::follow_settings(&mcp_handle).await });
            }

            let reveal_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(MAIN_WINDOW_REVEAL_FALLBACK).await;
                reveal_main_window(&reveal_handle, "fallback timeout");
            });

            let tray_menu = MenuBuilder::new(app)
                .text("tray_show", "Show Window")
                .text("tray_hide", "Hide Window")
                .separator()
                .text("tray_exit", "Exit")
                .build()?;

            let app_handle = app.handle().clone();
            TrayIconBuilder::with_id("playout-main")
                .tooltip("PlayOut")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| {
                    let Some(window) = app.get_webview_window("main") else {
                        return;
                    };

                    match event.id().as_ref() {
                        "tray_show" => {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                        "tray_hide" => {
                            let _ = window.minimize();
                        }
                        "tray_exit" => {
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(move |_tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .build(context)
    {
        Ok(app) => app,
        Err(error) => {
            startup_error(&format!("error while running tauri application: {}", error));
            return;
        }
    };

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            // Journal a clean exit and leave a final checkpoint: a relaunch
            // then knows this was deliberate and where the channel was.
            if let (Some(recovery), Some(playback)) = (
                handle.try_state::<recovery::RecoveryState>(),
                handle.try_state::<CasparPlaybackState>(),
            ) {
                recovery.mark_exit(&playback);
            }
        }
    });
}
