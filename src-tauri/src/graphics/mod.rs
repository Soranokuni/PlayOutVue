//! The graphics bank: graphics with versions, their pictures, and a log of what went on air.
//!
//! Nothing on air depends on it. The logo and the rating badge come from
//! `advisory_default_preset.json` and the settings; the bank keeps a copy of that file's
//! history. It opens on first use, always off the UI thread, and with a missing, locked or
//! damaged `bank.db` the channel looks the same. `air` puts its graphics on layers 36 to 38, when an
//! operator takes them.

pub mod air;
#[cfg(test)]
mod air_tests;
mod assets;
mod bank;
pub mod brand;
#[cfg(test)]
mod brand_tests;
mod clients;
mod looks;
mod svg_draws;
#[cfg(test)]
mod tests;
mod upload;
#[cfg(test)]
mod upload_tests;

pub use bank::{BankStatus, Graphic, GraphicContent, GraphicVersion, ListFilter, MetaPatch, OnAirEntry, SaveGraphic};

pub use assets::Asset;
#[cfg(test)]
pub(crate) use bank::KINDS;
pub use upload::{Imported, Refusal, StationLogo};

pub(crate) use bank::{now_ms, Bank, BankError, Result as BankResult};
pub(crate) use clients::{is_hidden, one_line, Seen, StillWanted, KINDS as CLIENT_KINDS, MAX_TEXT_CHARS};

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Runtime};

/// The payload is the id of the graphic, or null when it may be any.
const CHANGED_EVENT: &str = "graphics://bank-changed";
/// The payload is a `StationLogo`.
const STATION_LOGO_EVENT: &str = "graphics://station-logo";

fn bank<R: Runtime>(app: &AppHandle<R>) -> &'static Bank {
    static BANK: OnceLock<Bank> = OnceLock::new();
    BANK.get_or_init(|| {
        let look_file = crate::studio_server::get_preset_storage_path(app);
        Bank::new(look_file.with_file_name("graphics"), look_file)
    })
}

/// `work` gets the bank, away from the UI thread.
pub(crate) async fn run<R: Runtime, T: Send + 'static>(
    app: &AppHandle<R>,
    work: impl FnOnce(&Bank) -> bank::Result<T> + Send + 'static,
) -> Result<T, String> {
    let app = app.clone();
    run_on(move || bank(&app), work).await
}

async fn run_on<T: Send + 'static>(
    bank: impl FnOnce() -> &'static Bank + Send + 'static,
    work: impl FnOnce(&Bank) -> bank::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(bank()))
        .await
        .map_err(|e| format!("The graphics bank stopped working on this: {e}"))?
        .map_err(|e| e.to_string())
}

/// The same for the pictures, whose refusals carry a code.
async fn run_upload<R: Runtime, T: Send + 'static>(
    app: &AppHandle<R>,
    work: impl FnOnce(&Bank) -> Result<T, Refusal> + Send + 'static,
) -> Result<T, Refusal> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || work(bank(&app)))
        .await
        .map_err(|e| upload::refusal("bank_unavailable", format!("The graphics bank stopped working on this: {e}")))?
}

/// Puts the logo of a look next to the pages in `pages`. For a deploy.
pub async fn place_logo_image<R: Runtime>(app: &AppHandle<R>, pages: PathBuf, image: String) -> Result<(), String> {
    run_upload(app, move |bank| upload::place(bank, &pages, &image)).await.map_err(|why| why.detail)
}

/// Tells the screens to read again.
pub(crate) fn changed<R: Runtime>(app: &AppHandle<R>, id: Option<&str>) {
    if let Err(e) = app.emit(CHANGED_EVENT, id) {
        log::warn!("[GraphicsBank] the change was not announced: {e}");
    }
}

pub(crate) async fn change<R: Runtime>(
    app: &AppHandle<R>,
    work: impl FnOnce(&Bank) -> bank::Result<Graphic> + Send + 'static,
) -> Result<Graphic, String> {
    let graphic = run(app, work).await?;
    changed(app, Some(&graphic.id));
    Ok(graphic)
}

/// A picture that came with a request of a program.
pub(crate) async fn picture_for_client<R: Runtime>(
    app: &AppHandle<R>,
    name: String,
    base64: String,
    still_wanted: impl Fn() -> BankResult<()> + Send + 'static,
) -> Result<Imported, String> {
    run_upload(app, move |bank| bank.picture_from_client(&name, &base64, &still_wanted)).await.map_err(|why| why.detail)
}

/// The Brand Kit without what only the screen needs.
pub(crate) async fn brand_for_client<R: Runtime>(app: &AppHandle<R>) -> Result<Value, String> {
    let brand = run_upload(app, |bank| bank.brand()).await.map_err(|why| why.detail)?;
    let logos: Vec<Value> = brand
        .logos
        .iter()
        .map(|logo| json!({ "name": logo.name, "medium": logo.medium, "note": logo.note, "background": logo.background, "minPx": logo.min_px, "width": logo.asset.width, "height": logo.asset.height }))
        .collect();
    Ok(json!({ "version": brand.version, "colors": brand.data.colors, "fonts": brand.data.fonts, "margins": brand.data.positions, "logos": logos }))
}

/// Records a look that the Studio saved. Returns at once and has no result: the bank can neither
/// delay nor fail a deploy.
pub fn look_saved<R: Runtime>(app: &AppHandle<R>, previous: Option<String>, preset: Value) {
    let done = app.clone();
    let app = app.clone();
    record_in_background(move || bank(&app), previous, preset, move |outcome| {
        if let Ok(true) = outcome {
            changed(&done, Some(looks::LOOK_ID));
        }
    });
}

fn record_in_background(
    bank: impl FnOnce() -> &'static Bank + Send + 'static,
    previous: Option<String>,
    preset: Value,
    done: impl FnOnce(bank::Result<bool>) + Send + 'static,
) {
    tauri::async_runtime::spawn_blocking(move || {
        let previous = previous.and_then(|text| serde_json::from_str(&text).ok());
        let outcome = bank().look_saved(previous.as_ref(), &preset);
        if let Err(why) = &outcome {
            log::warn!("[GraphicsBank] the look was saved, but not in the bank: {why}");
        }
        done(outcome);
    });
}

/// `POST /api/bank/import-presets`: `{ presets: [...] }`. The answer has one entry per preset, in
/// the same order, as read back from the database.
pub async fn import_presets<R: Runtime>(app: &AppHandle<R>, body: &str) -> (u16, Value) {
    let presets = match parse_import(body) {
        Ok(presets) => presets,
        Err(why) => return (400, json!({ "success": false, "error": why })),
    };
    let stored = run(app, move |bank| bank.import_presets(&presets)).await;
    if stored.is_ok() {
        changed(app, None);
    }
    answer(stored)
}

/// `POST /api/bank/save-preset`: the preset.
pub async fn save_preset<R: Runtime>(app: &AppHandle<R>, preset: Value) -> (u16, Value) {
    let stored = run(app, move |bank| bank.save_preset(&preset)).await;
    if let Ok(looks::StoredPreset { id: Some(id), .. }) = &stored {
        changed(app, Some(id));
    }
    match stored {
        Ok(looks::StoredPreset { error: Some(why), .. }) => (400, json!({ "success": false, "error": why })),
        other => answer(other),
    }
}

fn parse_import(body: &str) -> Result<Vec<Value>, String> {
    let mut body: Value = serde_json::from_str(body).map_err(|e| format!("Invalid JSON: {e}"))?;
    match body.get_mut("presets").map(Value::take) {
        Some(Value::Array(presets)) => Ok(presets),
        _ => Err("Expected { presets: [...] }".to_string()),
    }
}

fn answer<T: Serialize>(stored: Result<T, String>) -> (u16, Value) {
    match stored {
        Ok(stored) => (200, json!({ "success": true, "stored": stored })),
        Err(why) => (500, json!({ "success": false, "error": why })),
    }
}

#[tauri::command]
pub async fn bank_status<R: Runtime>(app: AppHandle<R>) -> Result<BankStatus, String> {
    run(&app, |bank| Ok(bank.status())).await
}

#[tauri::command]
pub async fn bank_list<R: Runtime>(app: AppHandle<R>, filter: Option<ListFilter>) -> Result<Vec<Graphic>, String> {
    run(&app, move |bank| bank.list(&filter.unwrap_or_default())).await
}

#[tauri::command]
pub async fn bank_get<R: Runtime>(app: AppHandle<R>, id: String, version: Option<i64>) -> Result<GraphicContent, String> {
    run(&app, move |bank| bank.get(&id, version)).await
}

#[tauri::command]
pub async fn bank_save<R: Runtime>(app: AppHandle<R>, graphic: SaveGraphic) -> Result<Graphic, String> {
    change(&app, move |bank| bank.save(&graphic, "operator")).await
}

#[tauri::command]
pub async fn bank_versions<R: Runtime>(app: AppHandle<R>, id: String) -> Result<Vec<GraphicVersion>, String> {
    run(&app, move |bank| bank.versions(&id)).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    /// With a `bank_error`, as the bank had it before.
    pub graphic: Graphic,
    /// Only for the look on air: it is restored, but it did not reach CasparCG.
    pub deploy_error: Option<String>,
    /// Only for the look on air: it is restored, but the bank does not say so yet. Its next use
    /// puts that right.
    pub bank_error: Option<String>,
}

/// Restoring the look on air also saves and deploys it, as the Studio does.
#[tauri::command]
pub async fn bank_restore<R: Runtime>(app: AppHandle<R>, id: String, version: i64) -> Result<Restored, String> {
    if id != looks::LOOK_ID {
        let graphic = change(&app, move |bank| bank.restore(&id, version)).await?;
        return Ok(Restored { graphic, deploy_error: None, bank_error: None });
    }
    let restored = restore_look(bank(&app), version, |mut look| {
        let app = app.clone();
        async move { Ok(crate::studio_server::put_preset_on_air(&app, &mut look).await?.deploy_error()) }
    })
    .await?;
    changed(&app, Some(looks::LOOK_ID));
    Ok(restored)
}

/// `put_on_air` writes the file of the look and deploys it; its error means that the file was not
/// written. It goes first: if it fails, the bank still says what is on air, and once it is done
/// an error of the bank no longer changes the outcome.
async fn restore_look<F>(bank: &'static Bank, version: i64, put_on_air: impl FnOnce(Value) -> F) -> Result<Restored, String>
where
    F: std::future::Future<Output = Result<Option<String>, String>>,
{
    let before = run_on(move || bank, move |bank| bank.look_to_restore(version)).await?;
    let deploy_error = put_on_air(before.style).await?;
    let (graphic, bank_error) = match run_on(move || bank, move |bank| bank.look_restored(version)).await {
        Ok(graphic) => (graphic, None),
        Err(why) => (before.graphic, Some(why)),
    };
    Ok(Restored { graphic, deploy_error, bank_error })
}

#[tauri::command]
pub async fn bank_duplicate<R: Runtime>(app: AppHandle<R>, id: String) -> Result<Graphic, String> {
    change(&app, move |bank| bank.duplicate(&id)).await
}

#[tauri::command]
pub async fn bank_update_meta<R: Runtime>(app: AppHandle<R>, id: String, patch: MetaPatch) -> Result<Graphic, String> {
    change(&app, move |bank| bank.update_meta(&id, &patch)).await
}

#[tauri::command]
pub async fn bank_delete<R: Runtime>(app: AppHandle<R>, id: String) -> Result<Graphic, String> {
    change(&app, move |bank| bank.delete(&id)).await
}

#[tauri::command]
pub async fn bank_undelete<R: Runtime>(app: AppHandle<R>, id: String) -> Result<Graphic, String> {
    change(&app, move |bank| bank.undelete(&id)).await
}

#[tauri::command]
pub async fn bank_log<R: Runtime>(app: AppHandle<R>, limit: u32) -> Result<Vec<OnAirEntry>, String> {
    run(&app, move |bank| bank.log(limit)).await
}

/// A picture from a file the operator chose. It goes into the bank and nowhere else.
#[tauri::command]
pub async fn bank_import_asset<R: Runtime>(app: AppHandle<R>, path: String) -> Result<Imported, Refusal> {
    run_upload(&app, move |bank| upload::import_file(bank, Path::new(&path))).await
}

/// The same for a file that was dropped on the window.
#[tauri::command]
pub async fn bank_import_asset_bytes<R: Runtime>(app: AppHandle<R>, name: String, base64: String) -> Result<Imported, Refusal> {
    run_upload(&app, move |bank| upload::import_base64(bank, &name, &base64)).await
}

#[tauri::command]
pub async fn bank_asset_info<R: Runtime>(app: AppHandle<R>, sha256: String) -> Result<Option<Asset>, String> {
    run(&app, move |bank| bank.asset(&sha256)).await
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AssetData {
    pub mime: String,
    pub base64: String,
}

/// The bytes of a picture, for a screen to show.
#[tauri::command]
pub async fn bank_asset_data<R: Runtime>(app: AppHandle<R>, sha256: String) -> Result<AssetData, Refusal> {
    run_upload(&app, move |bank| asset_data(bank, &sha256)).await
}

fn asset_data(bank: &Bank, sha: &str) -> Result<AssetData, Refusal> {
    let Some(asset) = bank.asset(sha)? else {
        return Err(upload::refusal("asset_unknown", "The picture is not in the graphics bank."));
    };
    let bytes = bank.read_asset(sha)?;
    Ok(AssetData { mime: asset.mime, base64: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

/// Makes a picture of the bank the station logo; without one, the logo of the look comes back.
/// The picture reaches CasparCG first, then the choice is saved, then the screens and the page of
/// the logo hear of it: a failure on the way leaves the logo that was there.
#[tauri::command]
pub async fn graphics_set_logo<R: Runtime>(app: AppHandle<R>, sha256: Option<String>) -> Result<StationLogo, Refusal> {
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _turn = ONE_AT_A_TIME.lock().await;
    let pages = crate::caspar_config::graphics_pages_dir(&app).await;
    let logo = run_upload(&app, move |bank| upload::choose(bank, &pages, sha256.as_deref())).await?;
    crate::studio_server::save_station_logo(&app, &logo).map_err(|why| upload::refusal("look_not_saved", why))?;
    app.emit(STATION_LOGO_EVENT, &logo)
        .map_err(|e| upload::refusal("look_not_saved", format!("The logo is saved, but the graphics were not told: {e}")))?;
    Ok(logo)
}

/// Asked before the graphics name a picture: is it where CasparCG will look for it? One that is
/// missing or damaged there is written again.
#[tauri::command]
pub async fn graphics_logo_image<R: Runtime>(app: AppHandle<R>, image: String) -> Result<(), Refusal> {
    in_time(async {
        let pages = crate::caspar_config::graphics_pages_dir(&app).await;
        run_upload(&app, move |bank| upload::place(bank, &pages, &image)).await
    })
    .await
}

/// A take may wait for this, and the folder can be on a share that does not answer.
async fn in_time(look: impl std::future::Future<Output = Result<(), Refusal>>) -> Result<(), Refusal> {
    tokio::time::timeout(crate::caspar_config::TEMPLATE_DIR_LIMIT, look)
        .await
        .unwrap_or_else(|_| Err(upload::refusal("deploy_failed", "The template folder does not answer.")))
}
