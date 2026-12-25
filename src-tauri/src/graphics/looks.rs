//! The looks of CG Studio in the bank.
//!
//! `look-default` is the history of the look on air. The truth for air stays
//! `advisory_default_preset.json`: this module reads that file and never writes it.

use super::assets::sha256;
use super::bank::{
    add_version, find_editable, find_opt, insert_graphic, read_content, refuse, write, Bank, BankError, Content, NewGraphic, Result,
};
use rusqlite::{params, Connection, Transaction};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;

pub const LOOK_ID: &str = "look-default";
const LOOK_NAME: &str = "Σημερινή εμφάνιση";
pub(super) const MOVED_NOTE: &str = "Μεταφορά";
const LOOK_KIND: &str = "logo";
const LOOK_TEMPLATE: &str = "advisory";
/// More than any browser has, and few enough to answer at once.
const MAX_PRESETS: usize = 500;

/// What became of one preset of the Studio, read back from the bank after it was written.
#[derive(Debug, Clone, Serialize)]
pub struct StoredPreset {
    pub id: Option<String>,
    pub version: Option<i64>,
    pub preset: Option<Value>,
    pub error: Option<String>,
}

impl Bank {
    /// The Studio saved a look and its file is written. `previous` is what the file held before:
    /// if this opens the bank, nothing else would keep it.
    ///
    /// Two saves can reach this in the other order than they reached the file, so the file has
    /// the last word on what is current.
    pub fn look_saved(&self, previous: Option<&Value>, preset: &Value) -> Result<bool> {
        let changed = self.with_first(
            |conn| previous.map_or(Ok(()), |previous| record_look(conn, previous, MOVED_NOTE).map(|_| ())),
            |conn| {
                let recorded = record_look(conn, preset, "")?;
                Ok(follow_file(conn, &self.look_file, "")? || recorded)
            },
        )?;
        self.look_is_in();
        Ok(changed)
    }

    /// The version whose look goes on air, or why it cannot be restored.
    pub fn look_to_restore(&self, version: i64) -> Result<Value> {
        self.with(|conn| {
            find_editable(conn, LOOK_ID)?;
            Ok(read_content(conn, LOOK_ID, Some(version))?.style)
        })
    }

    /// If another look was saved in the meantime, the bank follows that one.
    pub fn follow_look(&self) -> Result<bool> {
        self.with(|conn| follow_file(conn, &self.look_file, ""))
    }

    /// Everything a browser had. Content that the bank has seen before, as any version, makes no
    /// new one, so this can be repeated.
    pub fn import_presets(&self, presets: &[Value]) -> Result<Vec<StoredPreset>> {
        if presets.len() > MAX_PRESETS {
            return refuse(format!("Too many presets at once: up to {MAX_PRESETS}."));
        }
        self.with(|conn| presets.iter().map(|preset| store_or_say(conn, preset, false)).collect())
    }

    /// One preset that was just saved in the Studio: it becomes the current version.
    pub fn save_preset(&self, preset: &Value) -> Result<StoredPreset> {
        self.with(|conn| store_or_say(conn, preset, true))
    }
}

/// Copies the look on air into the bank if it is not already the current version. True when it
/// made a version.
pub(super) fn follow_file(conn: &mut Connection, file: &Path, note: &str) -> Result<bool> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        // A new installation: no look was saved yet.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return refuse(format!("The saved look cannot be read: {e}")),
    };
    let preset: Value = serde_json::from_str(&text).map_err(|e| BankError::Refused(format!("The saved look is not valid JSON: {e}")))?;
    record_look(conn, &preset, note)
}

fn record_look(conn: &mut Connection, preset: &Value, note: &str) -> Result<bool> {
    let data = json!({});
    let content = Content::new(&data, preset)?;
    let tx = write(conn)?;
    // A lock does not stop this: the look is already on air, and the bank must not say otherwise.
    if find_opt(&tx, LOOK_ID)?.is_none() {
        insert_look(&tx, LOOK_ID, LOOK_NAME, &content, note)?;
    } else if content.is_current(&tx, LOOK_ID)? {
        return Ok(false);
    } else {
        add_version(&tx, LOOK_ID, &content, "studio", note)?;
    }
    commit_verified(tx, LOOK_ID, None, &content)?;
    Ok(true)
}

fn insert_look(tx: &Transaction<'_>, id: &str, name: &str, content: &Content<'_>, note: &str) -> Result<i64> {
    let new = NewGraphic { id, kind: LOOK_KIND, name, template_id: LOOK_TEMPLATE, created_by: "studio" };
    insert_graphic(tx, &new, content, note)
}

/// Reads the version back and keeps it only if it is what was written. Otherwise the transaction
/// is dropped, and with it everything it did.
fn commit_verified(tx: Transaction<'_>, id: &str, version: Option<i64>, content: &Content<'_>) -> Result<Value> {
    let (data, style): (String, String) = tx.query_row(
        "SELECT v.data_json, v.style_json FROM graphic_version v JOIN graphic g ON g.id = v.graphic_id
         WHERE g.id = ?1 AND v.version = coalesce(?2, g.current_version)",
        params![id, version],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let back = read_content(&tx, id, version)?.style;
    if !content.matches(&data, &style) {
        return refuse("The look did not come back from the bank as it was written. Nothing was changed.");
    }
    tx.commit()?;
    Ok(back)
}

fn store_or_say(conn: &mut Connection, preset: &Value, make_current: bool) -> Result<StoredPreset> {
    match store_preset(conn, preset, make_current) {
        // One preset that cannot be kept does not stop the others.
        Err(BankError::Refused(why)) => Ok(StoredPreset { id: None, version: None, preset: None, error: Some(why) }),
        other => other,
    }
}

fn store_preset(conn: &mut Connection, preset: &Value, make_current: bool) -> Result<StoredPreset> {
    let data = json!({});
    let content = Content::new(&data, preset)?;
    let id = graphic_id_of(preset);
    let note = if make_current { "" } else { MOVED_NOTE };
    let tx = write(conn)?;
    let seen = match find_opt(&tx, &id)? {
        None => Some(insert_look(&tx, &id, &name_of(preset), &content, note)?),
        Some(graphic) => content
            .versions_like_this(&tx, &id)?
            .into_iter()
            .find(|version| !make_current || (*version == graphic.current_version && graphic.deleted_at.is_none())),
    };
    let version = match seen {
        Some(version) => version,
        None => {
            // Saving a preset again brings back one that was deleted here.
            tx.execute("UPDATE graphic SET deleted_at = NULL WHERE id = ?1", [&id])?;
            find_editable(&tx, &id)?;
            add_version(&tx, &id, &content, "studio", note)?
        }
    };
    let back = commit_verified(tx, &id, Some(version), &content)?;
    Ok(StoredPreset { id: Some(id), version: Some(version), preset: Some(back), error: None })
}

/// `look-<preset id>` when the id is plain, otherwise from its hash. The dot keeps the made-up
/// ones apart from the plain ones, and the Studio's own `default` apart from the look on air.
pub(super) fn graphic_id_of(preset: &Value) -> String {
    let plain = |id: &str| !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'));
    match preset.get("id").and_then(Value::as_str) {
        Some("default") => "look-studio.default".to_string(),
        Some(id) if plain(id) => format!("look-{id}"),
        Some(id) if !id.is_empty() => format!("look-id.{}", &sha256(id.as_bytes())[..24]),
        _ => format!("look-content.{}", &sha256(preset.to_string().as_bytes())[..24]),
    }
}

/// The full name stays in the preset itself.
fn name_of(preset: &Value) -> String {
    let name = preset.get("name").and_then(Value::as_str).unwrap_or("");
    let name: String = name.chars().map(|c| if c.is_control() { ' ' } else { c }).collect::<String>().trim().chars().take(120).collect();
    if name.is_empty() {
        "CG Studio".to_string()
    } else {
        name
    }
}
