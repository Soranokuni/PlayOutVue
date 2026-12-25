//! The graphics bank: graphics with versions, their pictures, and a log of what went on air.
//!
//! Nothing on air depends on it. The logo and the rating badge come from
//! `advisory_default_preset.json` and the settings; the bank keeps a copy of that file's
//! history. It opens on first use, always off the UI thread, and with a missing, locked or
//! damaged `bank.db` the channel looks the same.

mod assets;
mod bank;
mod looks;
#[cfg(test)]
mod tests;

pub use bank::{BankStatus, Graphic, GraphicContent, GraphicVersion, ListFilter, MetaPatch, OnAirEntry, SaveGraphic};

use bank::Bank;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Runtime};

/// The payload is the id of the graphic, or null when it may be any.
const CHANGED_EVENT: &str = "graphics://bank-changed";

fn bank<R: Runtime>(app: &AppHandle<R>) -> &'static Bank {
    static BANK: OnceLock<Bank> = OnceLock::new();
    BANK.get_or_init(|| {
        let look_file = crate::studio_server::get_preset_storage_path(app);
        Bank::new(look_file.with_file_name("graphics"), look_file)
    })
}

async fn run<R: Runtime, T: Send + 'static>(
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

/// Tells the screens to read again.
fn changed<R: Runtime>(app: &AppHandle<R>, id: Option<&str>) {
    if let Err(e) = app.emit(CHANGED_EVENT, id) {
        log::warn!("[GraphicsBank] the change was not announced: {e}");
    }
}

async fn change<R: Runtime>(
    app: &AppHandle<R>,
    work: impl FnOnce(&Bank) -> bank::Result<Graphic> + Send + 'static,
) -> Result<Graphic, String> {
    let graphic = run(app, work).await?;
    changed(app, Some(&graphic.id));
    Ok(graphic)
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
    let restored = restore_look(bank(&app), version, |look| {
        let app = app.clone();
        async move { Ok(crate::studio_server::put_preset_on_air(&app, &look).await?.deploy_error()) }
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
