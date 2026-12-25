//! The looks of CG Studio in the bank.
//!
//! `look-default` is the history of the look on air. The truth for air stays
//! `advisory_default_preset.json`: this module reads that file and never writes it.

use super::assets::sha256;
use super::bank::{
    add_version, find, find_editable, find_opt, insert_graphic, read_content, refuse, same_json, set_current, write, Bank, BankError,
    Content, Graphic, GraphicContent, NewGraphic, Result,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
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
    /// if the bank missed it, nothing else keeps it. True when the history changed.
    ///
    /// Two saves can reach this in the other order than they reached the file, so the file has
    /// the last word on what is current.
    pub fn look_saved(&self, previous: Option<&Value>, preset: &Value) -> Result<bool> {
        self.with_look(|conn| {
            let data = json!({});
            let content = Content::new(&data, preset);
            let late = matches!(read_look(&self.look_file), Ok(Some(on_air)) if !same_json(&on_air, preset));
            let tx = write(conn)?;
            let before = look_state(&tx)?;
            // The bank followed the file before it heard of this save.
            let heard = match (&content, before) {
                (Ok(content), Some((current, _))) if content.is_current(&tx, LOOK_ID)? => Some(current),
                _ => None,
            };
            match previous.map(|previous| Content::new(&data, previous)) {
                Some(Ok(previous)) => settle(&tx, &previous, MOVED_NOTE)?,
                Some(Err(why)) => log::warn!("[GraphicsBank] the look before this one cannot be kept: {why}"),
                None => {}
            }
            match (&content, heard) {
                (_, Some(version)) => set_current(&tx, LOOK_ID, version)?,
                (Ok(content), None) if late => settle(&tx, content, "")?,
                (Ok(content), None) if !content.is_current(&tx, LOOK_ID)? => add_look(&tx, content, "")?,
                _ => {}
            }
            tx.commit()?;
            match content {
                Err(why) if late => log::warn!("[GraphicsBank] a look that was replaced at once cannot be kept: {why}"),
                Err(why) => return Err(why),
                Ok(_) => {}
            }
            follow_file(conn, &self.look_file, "")?;
            Ok(look_state(conn)? != before)
        })
    }

    /// The version whose look goes on air, or why it cannot be restored.
    pub fn look_to_restore(&self, version: i64) -> Result<GraphicContent> {
        self.with(|conn| {
            find_editable(conn, LOOK_ID)?;
            read_content(conn, LOOK_ID, Some(version))
        })
    }

    /// The look of this version went on air, so a lock does not stop this. If another look was
    /// saved in the meantime, the bank follows that one.
    pub fn look_restored(&self, version: i64) -> Result<Graphic> {
        self.with_look(|conn| {
            set_current(conn, LOOK_ID, version)?;
            follow_file(conn, &self.look_file, "")?;
            find(conn, LOOK_ID)
        })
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

/// None on a new installation, where no look was saved yet.
fn read_look(file: &Path) -> Result<Option<Value>> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return refuse(format!("The saved look cannot be read: {e}")),
    };
    serde_json::from_str(&text).map(Some).map_err(|e| BankError::Refused(format!("The saved look is not valid JSON: {e}")))
}

/// Makes the look on air the current version, if it is not.
pub(super) fn follow_file(conn: &mut Connection, file: &Path, note: &str) -> Result<()> {
    let Some(look) = read_look(file)? else { return Ok(()) };
    let data = json!({});
    let content = Content::new(&data, &look)?;
    let tx = write(conn)?;
    settle(&tx, &content, note)?;
    tx.commit()?;
    Ok(())
}

/// Makes this the current look: the newest version that has it, as a restore would, or a new one.
/// A save that the bank hears of adds its version itself.
fn settle(tx: &Transaction<'_>, content: &Content<'_>, note: &str) -> Result<()> {
    if content.is_current(tx, LOOK_ID)? {
        return Ok(());
    }
    match content.versions_like_this(tx, LOOK_ID)?.first() {
        Some(version) => set_current(tx, LOOK_ID, *version),
        None => add_look(tx, content, note),
    }
}

/// A lock does not stop this: the look is already on air, and the bank must not say otherwise.
fn add_look(tx: &Transaction<'_>, content: &Content<'_>, note: &str) -> Result<()> {
    if find_opt(tx, LOOK_ID)?.is_none() {
        insert_look(tx, LOOK_ID, LOOK_NAME, content, note)?;
    } else {
        add_version(tx, LOOK_ID, content, "studio", note)?;
    }
    verify(tx, LOOK_ID, None, content).map(|_| ())
}

/// The current version of the look and its last one.
fn look_state(conn: &Connection) -> Result<Option<(i64, i64)>> {
    let sql = "SELECT current_version, (SELECT max(version) FROM graphic_version WHERE graphic_id = id) FROM graphic WHERE id = ?1";
    Ok(conn.query_row(sql, [LOOK_ID], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
}

fn insert_look(tx: &Transaction<'_>, id: &str, name: &str, content: &Content<'_>, note: &str) -> Result<i64> {
    let new = NewGraphic { id, kind: LOOK_KIND, name, template_id: LOOK_TEMPLATE, created_by: "studio" };
    insert_graphic(tx, &new, content, note)
}

/// Reads the version back. If it is not what was written, the caller drops the transaction, and
/// with it everything it did.
fn verify(tx: &Transaction<'_>, id: &str, version: Option<i64>, content: &Content<'_>) -> Result<Value> {
    let (data, style): (String, String) = tx.query_row(
        "SELECT v.data_json, v.style_json FROM graphic_version v JOIN graphic g ON g.id = v.graphic_id
         WHERE g.id = ?1 AND v.version = coalesce(?2, g.current_version)",
        params![id, version],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let back = read_content(tx, id, version)?.style;
    if !content.matches(&data, &style) {
        return refuse("The look did not come back from the bank as it was written. Nothing was changed.");
    }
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
    let back = verify(&tx, &id, Some(version), &content)?;
    tx.commit()?;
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
