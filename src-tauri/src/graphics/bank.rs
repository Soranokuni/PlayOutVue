//! The store: one SQLite file, one connection behind a mutex.
//!
//! A version is written once and never changed or removed; restoring only moves
//! `current_version`. Every change is one transaction, so a power cut leaves the
//! bank before it or after it.

use super::looks;
use parking_lot::Mutex;
use rusqlite::config::DbConfig;
use rusqlite::{params, Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// `PRAGMA user_version` that this build writes and understands.
pub const SCHEMA_VERSION: i64 = STEPS.len() as i64;
const DB_FILE: &str = "bank.db";
/// Next to the database while it is being moved aside, so that a move that was cut short is finished.
const MOVING_FILE: &str = "bank.db.moving";
pub(super) const BUSY_TIMEOUT: Duration = Duration::from_secs(2);

/// The same list is in the CHECK of `SCHEMA`; a test compares them.
pub const KINDS: [&str; 11] = [
    "logo", "station_id", "crawl", "lower_third", "next_up", "breaking", "countdown", "clock", "tag", "scene", "overlay",
];

pub(super) const MAX_NAME_CHARS: usize = 120;
pub(super) const MAX_TAG_CHARS: usize = 60;
pub(super) const MAX_NOTE_CHARS: usize = 500;
const MAX_TAGS: usize = 20;
const MAX_CONTENT_BYTES: usize = 512 * 1024;

const SCHEMA: &str = "
CREATE TABLE asset(
    sha256     TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    width      INTEGER NOT NULL,
    height     INTEGER NOT NULL,
    has_alpha  INTEGER NOT NULL CHECK(has_alpha IN (0, 1)),
    source     TEXT NOT NULL,
    official   INTEGER NOT NULL CHECK(official IN (0, 1)),
    bytes_path TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE graphic(
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK(kind IN ('logo', 'station_id', 'crawl', 'lower_third', 'next_up',
                        'breaking', 'countdown', 'clock', 'tag', 'scene', 'overlay')),
    name            TEXT NOT NULL,
    template_id     TEXT NOT NULL,
    folder          TEXT NOT NULL,
    tags            TEXT NOT NULL,
    locked          INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0, 1)),
    current_version INTEGER NOT NULL,
    thumb_asset     TEXT REFERENCES asset(sha256),
    created_by      TEXT NOT NULL CHECK(created_by IN ('operator', 'studio', 'mcp', 'ai')),
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    favorite        INTEGER CHECK(favorite BETWEEN 1 AND 4),
    deleted_at      INTEGER,
    FOREIGN KEY(id, current_version) REFERENCES graphic_version(graphic_id, version) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX graphic_favorite ON graphic(favorite) WHERE favorite IS NOT NULL;
CREATE TABLE graphic_version(
    graphic_id TEXT NOT NULL REFERENCES graphic(id),
    version    INTEGER NOT NULL CHECK(version >= 1),
    data_json  TEXT NOT NULL,
    style_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL CHECK(created_by IN ('operator', 'studio', 'mcp', 'ai')),
    note       TEXT NOT NULL,
    PRIMARY KEY(graphic_id, version)
);
CREATE TABLE onair_log(
    at           INTEGER NOT NULL,
    graphic_id   TEXT NOT NULL,
    version      INTEGER,
    layer        INTEGER NOT NULL,
    action       TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    approved_by  TEXT
);
CREATE INDEX onair_log_at ON onair_log(at);
CREATE TRIGGER version_is_final BEFORE UPDATE ON graphic_version
    BEGIN SELECT RAISE(ABORT, 'a version never changes'); END;
CREATE TRIGGER version_stays BEFORE DELETE ON graphic_version
    BEGIN SELECT RAISE(ABORT, 'a version is never removed'); END;
CREATE TRIGGER official_is_final BEFORE UPDATE ON asset WHEN OLD.official = 1
    BEGIN SELECT RAISE(ABORT, 'an official asset never changes'); END;
CREATE TRIGGER official_stays BEFORE DELETE ON asset WHEN OLD.official = 1
    BEGIN SELECT RAISE(ABORT, 'an official asset is never removed'); END;
";

/// The Brand Kit. What it says of a logo is here; the picture itself is an official asset.
const BRAND_SCHEMA: &str = "
CREATE TABLE brand_logo(
    sha256     TEXT PRIMARY KEY REFERENCES asset(sha256),
    name       TEXT NOT NULL,
    medium     TEXT NOT NULL,
    note       TEXT NOT NULL,
    background TEXT NOT NULL CHECK(background IN ('light', 'dark', 'any')),
    min_px     INTEGER NOT NULL CHECK(min_px >= 0),
    sort       INTEGER NOT NULL,
    removed_at INTEGER
);
CREATE TABLE brand_version(
    version    INTEGER PRIMARY KEY CHECK(version >= 1),
    data_json  TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL CHECK(created_by IN ('operator', 'studio', 'mcp', 'ai')),
    note       TEXT NOT NULL
);
CREATE TRIGGER brand_version_is_final BEFORE UPDATE ON brand_version
    BEGIN SELECT RAISE(ABORT, 'a version never changes'); END;
CREATE TRIGGER brand_version_stays BEFORE DELETE ON brand_version
    BEGIN SELECT RAISE(ABORT, 'a version is never removed'); END;
";

/// Step n takes a bank from version n to n + 1, and names the tables that it makes. A step that
/// was released never changes; the next change of the schema is a new one.
const STEPS: [(&str, &[&str]); 2] = [
    (SCHEMA, &["asset", "graphic", "graphic_version", "onair_log"]),
    (BRAND_SCHEMA, &["brand_logo", "brand_version"]),
];

#[derive(Debug)]
pub enum BankError {
    /// The request is not allowed. The text is for the operator.
    Refused(String),
    /// The same, with the stable code that `Refusal` carries to the screen.
    Coded(&'static str, String),
    /// The bank cannot be used now; the next use tries again.
    Unavailable(String),
    /// Written by a newer Aether. Left alone.
    Newer(i64),
    /// Not a bank any more. `open_file` moves it aside.
    Broken(String),
    Sql(rusqlite::Error),
}

pub type Result<T> = std::result::Result<T, BankError>;

pub(super) const OFFICIAL_LOCKED: &str = "official_locked";

impl From<rusqlite::Error> for BankError {
    fn from(error: rusqlite::Error) -> Self {
        // The triggers of `asset` stop every writer, whichever way it came.
        if let rusqlite::Error::SqliteFailure(_, Some(why)) = &error {
            if why.starts_with("an official asset") {
                return Self::Coded(OFFICIAL_LOCKED, why.clone());
            }
        }
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => Self::Broken(error.to_string()),
            _ => Self::Sql(error),
        }
    }
}

impl std::fmt::Display for BankError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(why) => f.write_str(why),
            Self::Coded(code, why) => write!(f, "{code}: {why}"),
            Self::Unavailable(why) => write!(f, "The graphics bank cannot be used now: {why}"),
            Self::Newer(version) => write!(
                f,
                "The graphics bank was written by a newer Aether (schema {version}, this one knows {SCHEMA_VERSION}). It was left as it is."
            ),
            Self::Broken(why) => write!(f, "The graphics bank is damaged: {why}"),
            Self::Sql(why) => write!(f, "The graphics bank answered with an error: {why}"),
        }
    }
}

pub(super) fn refuse<T>(why: impl Into<String>) -> Result<T> {
    Err(BankError::Refused(why.into()))
}

pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BankStatus {
    /// `ok`, `newer` or `unavailable`.
    pub state: &'static str,
    pub error: Option<String>,
    pub folder: String,
    pub schema_version: i64,
    pub graphics: i64,
    /// Damaged databases that were moved aside, by file name.
    pub broken_copies: Vec<String>,
    /// Why the look on air is not the current one in the bank, if it is not.
    pub look_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Graphic {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub template_id: String,
    pub folder: String,
    pub tags: Vec<String>,
    pub locked: bool,
    pub current_version: i64,
    pub thumb_asset: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub favorite: Option<i64>,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicVersion {
    pub version: i64,
    pub created_at: i64,
    pub created_by: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GraphicContent {
    #[serde(flatten)]
    pub graphic: Graphic,
    /// The version `data` and `style` belong to.
    pub content: GraphicVersion,
    pub data: Value,
    pub style: Value,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListFilter {
    pub kind: Option<String>,
    pub folder: Option<String>,
    pub query: Option<String>,
    pub include_deleted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveGraphic {
    pub id: Option<String>,
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub template_id: String,
    pub data: Value,
    pub style: Value,
    #[serde(default)]
    pub note: String,
    /// Left out: the graphic keeps the one it has.
    pub thumb_asset: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaPatch {
    pub name: Option<String>,
    pub folder: Option<String>,
    pub tags: Option<Vec<String>>,
    /// Left out: no change. `null`: no shortcut.
    #[serde(deserialize_with = "present")]
    pub favorite: Option<Option<i64>>,
    pub locked: Option<bool>,
}

fn present<'de, D: Deserializer<'de>>(de: D) -> std::result::Result<Option<Option<i64>>, D::Error> {
    Option::deserialize(de).map(Some)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnAirEntry {
    pub at: i64,
    pub graphic_id: String,
    pub version: Option<i64>,
    pub layer: i64,
    pub action: String,
    pub requested_by: String,
    pub approved_by: Option<String>,
}

#[derive(Default)]
struct Opened {
    conn: Option<Connection>,
    /// While it is set, the current version of the look may not be what is on air.
    look_error: Option<String>,
}

impl Opened {
    fn note_look(&mut self, error: Option<String>) {
        if let Some(why) = error.as_ref().filter(|_| error != self.look_error) {
            log::warn!("[GraphicsBank] the look on air is not in the bank: {why}");
        }
        self.look_error = error;
    }
}

pub struct Bank {
    pub(super) dir: PathBuf,
    /// The look on air. The bank only follows this file.
    pub(super) look_file: PathBuf,
    opened: Mutex<Opened>,
}

impl Bank {
    pub fn new(dir: PathBuf, look_file: PathBuf) -> Self {
        Self { dir, look_file, opened: Mutex::default() }
    }

    /// Runs `work` on the connection. The first use, and every use after a look that did not get
    /// in, first follows the file of the look. A failure of that is shown in the status and stops
    /// nothing.
    pub(super) fn with<T>(&self, work: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut opened = self.opened.lock();
        if opened.conn.is_none() || opened.look_error.is_some() {
            self.run(&mut opened, |_| Ok(()))?;
            let followed = self.run(&mut opened, |conn| looks::follow_file(conn, &self.look_file, looks::MOVED_NOTE));
            opened.note_look(followed.err().map(|e| e.to_string()));
        }
        self.run(&mut opened, work)
    }

    /// For work that brings the look on air into the bank. The status says whether it is in.
    pub(super) fn with_look<T>(&self, work: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut opened = self.opened.lock();
        let done = self.run(&mut opened, work);
        opened.note_look(done.as_ref().err().map(|e| e.to_string()));
        done
    }

    /// Opens the file first if needed.
    fn run<T>(&self, opened: &mut Opened, work: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut conn = match opened.conn.take() {
            Some(conn) => conn,
            None => self.open_file()?,
        };
        let done = work(&mut conn);
        // After an error of the file itself the next use opens, and checks, it again.
        let lost = match &done {
            Err(BankError::Broken(_)) => true,
            Err(BankError::Sql(e)) => matches!(e.sqlite_error_code(), Some(ErrorCode::SystemIoFailure | ErrorCode::CannotOpen)),
            _ => false,
        };
        if !lost {
            opened.conn = Some(conn);
        }
        done
    }

    fn open_file(&self) -> Result<Connection> {
        let unavailable = |e: std::io::Error| BankError::Unavailable(e.to_string());
        std::fs::create_dir_all(&self.dir).map_err(unavailable)?;
        let file = self.dir.join(DB_FILE);
        finish_moving(&file)
            .map_err(|e| BankError::Unavailable(format!("it is damaged and could not be moved aside: {e}")))?;
        let opened = match open_checked(&file) {
            Err(BankError::Broken(why)) => {
                let aside = set_aside(&file).map_err(|e| {
                    BankError::Unavailable(format!("it is damaged ({why}) and could not be moved aside: {e}"))
                })?;
                log::error!("[GraphicsBank] damaged ({why}); kept as {} and started a new one", aside.display());
                open_checked(&file)
            }
            other => other,
        };
        opened.map_err(|e| match e {
            BankError::Sql(e) => BankError::Unavailable(e.to_string()),
            other => other,
        })
    }

    pub fn status(&self) -> BankStatus {
        let counted = self.with(|conn| {
            Ok(conn.query_row("SELECT count(*) FROM graphic WHERE deleted_at IS NULL", [], |r| r.get::<_, i64>(0))?)
        });
        let prefix = format!("{DB_FILE}.broken-");
        let mut broken_copies: Vec<String> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(&prefix) && !name.ends_with("-wal") && !name.ends_with("-shm"))
            .collect();
        broken_copies.sort();
        BankStatus {
            state: match &counted {
                Ok(_) => "ok",
                Err(BankError::Newer(_)) => "newer",
                Err(_) => "unavailable",
            },
            error: counted.as_ref().err().map(|e| e.to_string()),
            folder: self.dir.to_string_lossy().into_owned(),
            schema_version: SCHEMA_VERSION,
            graphics: counted.unwrap_or(0),
            broken_copies,
            look_error: self.opened.lock().look_error.clone(),
        }
    }

    pub fn list(&self, filter: &ListFilter) -> Result<Vec<Graphic>> {
        let all = self.with(|conn| {
            let mut query = conn.prepare(&format!("SELECT {GRAPHIC_COLUMNS} FROM graphic ORDER BY updated_at DESC, id"))?;
            let rows = query.query_map([], read_graphic)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })?;
        let words: Vec<String> = fold(filter.query.as_deref().unwrap_or("")).split_whitespace().map(str::to_string).collect();
        Ok(all
            .into_iter()
            .filter(|g| filter.include_deleted || g.deleted_at.is_none())
            .filter(|g| filter.kind.as_ref().is_none_or(|kind| *kind == g.kind))
            .filter(|g| filter.folder.as_ref().is_none_or(|folder| *folder == g.folder))
            .filter(|g| {
                let text = fold(&format!("{}\n{}\n{}", g.name, g.folder, g.tags.join("\n")));
                words.iter().all(|word| text.contains(word.as_str()))
            })
            .collect())
    }

    pub fn get(&self, id: &str, version: Option<i64>) -> Result<GraphicContent> {
        self.with(|conn| read_content(conn, id, version))
    }

    pub fn versions(&self, id: &str) -> Result<Vec<GraphicVersion>> {
        self.with(|conn| {
            find(conn, id)?;
            let mut query = conn.prepare(
                "SELECT version, created_at, created_by, note FROM graphic_version WHERE graphic_id = ?1 ORDER BY version DESC",
            )?;
            let rows = query.query_map([id], read_version)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    /// Creates a graphic, or adds a version to the one named by `id`. Content that is already
    /// current makes no version.
    pub fn save(&self, graphic: &SaveGraphic, created_by: &str) -> Result<Graphic> {
        self.save_if(graphic, created_by, |_| Ok(()))
    }

    /// `check` sees the graphic as it is right before the write, or `None` for a new one. Its error
    /// leaves everything as it was.
    pub(super) fn save_if(
        &self,
        graphic: &SaveGraphic,
        created_by: &str,
        check: impl FnOnce(Option<&Graphic>) -> Result<()>,
    ) -> Result<Graphic> {
        if !KINDS.contains(&graphic.kind.as_str()) {
            return refuse(format!("Unknown kind of graphic: {}", graphic.kind));
        }
        let name = check_name(&graphic.name)?;
        let template_id = check_text("template", &graphic.template_id, MAX_NAME_CHARS)?;
        if template_id.is_empty() {
            return refuse("The graphic has no template.");
        }
        let folder = check_text("folder", &graphic.folder, MAX_NAME_CHARS)?;
        let note = check_text("note", &graphic.note, MAX_NOTE_CHARS)?;
        let tags = check_tags(&graphic.tags)?;
        let content = Content::new(&graphic.data, &graphic.style)?;
        self.with(|conn| {
            let tx = write(conn)?;
            if let Some(sha) = &graphic.thumb_asset {
                let known = tx.query_row("SELECT 1 FROM asset WHERE sha256 = ?1", [sha], |_| Ok(())).optional()?;
                if known.is_none() {
                    return refuse("The picture of this graphic is not in the bank.");
                }
            }
            let id = match &graphic.id {
                None => {
                    check(None)?;
                    let id = new_id();
                    let new = NewGraphic { id: &id, kind: &graphic.kind, name: &name, template_id: &template_id, created_by };
                    insert_graphic(&tx, &new, &content, &note)?;
                    id
                }
                Some(id) => {
                    let current = find_editable(&tx, id)?;
                    if id == looks::LOOK_ID {
                        return refuse("The look on air is saved from CG Studio, with Deploy.");
                    }
                    check(Some(&current))?;
                    if current.kind != graphic.kind || current.template_id != template_id {
                        return refuse("The kind and the template of a graphic do not change. Make a new graphic.");
                    }
                    if !content.is_current(&tx, id)? {
                        add_version(&tx, id, &content, created_by, &note)?;
                    }
                    id.clone()
                }
            };
            tx.execute(
                // What the operator saves is theirs from then on, also with the content it had.
                "UPDATE graphic SET name = ?2, folder = ?3, tags = ?4, thumb_asset = coalesce(?5, thumb_asset), updated_at = ?6,
                 created_by = iif(created_by = 'mcp' AND ?7 = 'operator', 'operator', created_by) WHERE id = ?1",
                params![id, name, folder, tags, graphic.thumb_asset, now_ms(), created_by],
            )?;
            let saved = find(&tx, &id)?;
            tx.commit()?;
            Ok(saved)
        })
    }

    pub fn restore(&self, id: &str, version: i64) -> Result<Graphic> {
        self.with(|conn| {
            let tx = write(conn)?;
            find_editable(&tx, id)?;
            read_content(&tx, id, Some(version))?;
            set_current(&tx, id, version)?;
            tx.execute("UPDATE graphic SET created_by = 'operator' WHERE id = ?1 AND created_by = 'mcp'", [id])?;
            let restored = find(&tx, id)?;
            tx.commit()?;
            Ok(restored)
        })
    }

    pub fn duplicate(&self, id: &str) -> Result<Graphic> {
        self.duplicate_as(id, "operator", |_| Ok(()))
    }

    pub(super) fn duplicate_as(&self, id: &str, created_by: &str, check: impl FnOnce(&Graphic) -> Result<()>) -> Result<Graphic> {
        self.with(|conn| {
            let tx = write(conn)?;
            let from = read_content(&tx, id, None)?;
            if from.graphic.deleted_at.is_some() {
                return refuse(DELETED);
            }
            check(&from.graphic)?;
            const SUFFIX: &str = " (αντίγραφο)";
            let room = MAX_NAME_CHARS - SUFFIX.chars().count();
            let name: String = from.graphic.name.chars().take(room).chain(SUFFIX.chars()).collect();
            let copy = new_id();
            let new = NewGraphic {
                id: &copy,
                kind: &from.graphic.kind,
                name: &name,
                template_id: &from.graphic.template_id,
                created_by,
            };
            insert_graphic(&tx, &new, &Content::new(&from.data, &from.style)?, &format!("Αντίγραφο του {id}"))?;
            tx.execute(
                "UPDATE graphic SET (folder, tags, thumb_asset) = (SELECT folder, tags, thumb_asset FROM graphic WHERE id = ?2) WHERE id = ?1",
                params![copy, id],
            )?;
            let made = find(&tx, &copy)?;
            tx.commit()?;
            Ok(made)
        })
    }

    pub fn update_meta(&self, id: &str, patch: &MetaPatch) -> Result<Graphic> {
        let name = patch.name.as_deref().map(check_name).transpose()?;
        let folder = patch.folder.as_deref().map(|f| check_text("folder", f, MAX_NAME_CHARS)).transpose()?;
        let tags = patch.tags.as_deref().map(check_tags).transpose()?;
        if let Some(Some(number)) = patch.favorite {
            if !(1..=4).contains(&number) {
                return refuse("A shortcut is a number from 1 to 4.");
            }
        }
        self.with(|conn| {
            let tx = write(conn)?;
            let current = find(&tx, id)?;
            if current.deleted_at.is_some() {
                return refuse(DELETED);
            }
            if name.is_some() && current.locked && patch.locked != Some(false) {
                return refuse(LOCKED);
            }
            if let Some(favorite) = patch.favorite {
                tx.execute("UPDATE graphic SET favorite = NULL WHERE favorite = ?1", [favorite])?;
                tx.execute("UPDATE graphic SET favorite = ?2 WHERE id = ?1", params![id, favorite])?;
            }
            tx.execute(
                "UPDATE graphic SET name = coalesce(?2, name), folder = coalesce(?3, folder), tags = coalesce(?4, tags),
                    locked = coalesce(?5, locked), updated_at = ?6,
                    created_by = CASE created_by WHEN 'mcp' THEN 'operator' ELSE created_by END WHERE id = ?1",
                params![id, name, folder, tags, patch.locked, now_ms()],
            )?;
            let changed = find(&tx, id)?;
            tx.commit()?;
            Ok(changed)
        })
    }

    /// The graphic is only hidden: its versions stay and `undelete` brings it back.
    pub fn delete(&self, id: &str) -> Result<Graphic> {
        if id == looks::LOOK_ID {
            return refuse("The look on air cannot be deleted.");
        }
        self.with(|conn| {
            let tx = write(conn)?;
            if find(&tx, id)?.locked {
                return refuse(LOCKED);
            }
            tx.execute(
                "UPDATE graphic SET deleted_at = coalesce(deleted_at, ?2), favorite = NULL WHERE id = ?1",
                params![id, now_ms()],
            )?;
            let deleted = find(&tx, id)?;
            tx.commit()?;
            Ok(deleted)
        })
    }

    /// Into the bin, if only programs ever saved it, it was never on air, and the operator has not
    /// made it theirs. `false`: it stays.
    pub fn delete_proposal(&self, id: &str) -> Result<bool> {
        self.with(|conn| {
            Ok(conn.execute(
                "UPDATE graphic SET deleted_at = ?2
                 WHERE id = ?1 AND deleted_at IS NULL AND locked = 0 AND favorite IS NULL AND created_by = 'mcp'
                 AND NOT EXISTS (SELECT 1 FROM graphic_version v WHERE v.graphic_id = graphic.id AND v.created_by <> 'mcp')
                 AND NOT EXISTS (SELECT 1 FROM onair_log l WHERE l.graphic_id = graphic.id)",
                params![id, now_ms()],
            )? > 0)
        })
    }

    /// The operator keeps what a program made: from now on it is theirs.
    pub fn keep_proposal(&self, id: &str) -> Result<()> {
        self.with(|conn| {
            conn.execute("UPDATE graphic SET created_by = 'operator' WHERE id = ?1 AND created_by = 'mcp'", [id])?;
            Ok(())
        })
    }

    pub fn undelete(&self, id: &str) -> Result<Graphic> {
        self.with(|conn| {
            let tx = write(conn)?;
            find(&tx, id)?;
            tx.execute("UPDATE graphic SET deleted_at = NULL WHERE id = ?1", [id])?;
            let back = find(&tx, id)?;
            tx.commit()?;
            Ok(back)
        })
    }

    pub fn log_onair(&self, entry: &OnAirEntry) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO onair_log(at, graphic_id, version, layer, action, requested_by, approved_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![entry.at, entry.graphic_id, entry.version, entry.layer, entry.action, entry.requested_by, entry.approved_by],
            )?;
            Ok(())
        })
    }

    /// Newest first.
    pub fn log(&self, limit: u32) -> Result<Vec<OnAirEntry>> {
        self.with(|conn| {
            let mut query = conn.prepare(
                "SELECT at, graphic_id, version, layer, action, requested_by, approved_by FROM onair_log ORDER BY at DESC, rowid DESC LIMIT ?1",
            )?;
            let rows = query
                .query_map([limit.clamp(1, 1000)], |r| {
                    Ok(OnAirEntry {
                        at: r.get(0)?,
                        graphic_id: r.get(1)?,
                        version: r.get(2)?,
                        layer: r.get(3)?,
                        action: r.get(4)?,
                        requested_by: r.get(5)?,
                        approved_by: r.get(6)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }
}

/// Opens or creates the file. Nothing is written to it before its version is known.
fn open_checked(file: &Path) -> Result<Connection> {
    let mut conn = Connection::open(file)?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    // Without this, closing a newer bank would still move its journal into it.
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    // One transaction: another Aether may be making the bank between two reads.
    let tx = conn.transaction()?;
    schema_of(&tx)?;
    let verdict: String = tx.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
    if verdict != "ok" {
        return Err(BankError::Broken(verdict));
    }
    tx.commit()?;
    if conn.is_readonly("main")? {
        return Err(BankError::Unavailable("the file is read-only".into()));
    }
    use_journal(&conn)?;
    // FULL: what was answered as saved survives a power cut.
    // recursive_triggers: a REPLACE fires the triggers that keep the official pictures.
    conn.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;")?;
    let tx = write(&mut conn)?;
    let there = schema_of(&tx)?;
    if there < STEPS.len() {
        for (step, _) in &STEPS[there..] {
            tx.execute_batch(step)?;
        }
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    tx.commit()?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, false)?;
    Ok(conn)
}

/// SQLite does not wait here by itself when several instances open a new bank at once.
fn use_journal(conn: &Connection) -> Result<()> {
    let from = Instant::now();
    loop {
        match conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())) {
            Err(e) if e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) && from.elapsed() < BUSY_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(10));
            }
            done => return Ok(done?),
        }
    }
}

/// How many of the `STEPS` the file has: 0 for a new, empty one. An error if it is not a bank that
/// this build can use.
fn schema_of(tx: &Transaction<'_>) -> Result<usize> {
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(BankError::Newer(version));
    }
    let mut query = tx.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")?;
    let tables = query.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    let has = |step: &(&str, &[&str])| step.1.iter().all(|name| tables.iter().any(|table| table == name));
    match usize::try_from(version) {
        Ok(0) if tables.is_empty() => Ok(0),
        Ok(there) if there > 0 && STEPS[..there].iter().all(has) => Ok(there),
        _ => Err(BankError::Broken("it does not have the tables of a graphics bank".into())),
    }
}

/// Finishes a move aside that a power cut stopped. Without its journal the database may look
/// sound, so this does not ask whether it is.
fn finish_moving(file: &Path) -> std::io::Result<()> {
    let moving = file.with_file_name(MOVING_FILE);
    if !moving.try_exists()? {
        return Ok(());
    }
    if !file.try_exists()? {
        // Only the mark was left.
        return std::fs::remove_file(moving);
    }
    let aside = set_aside(file)?;
    log::error!("[GraphicsBank] a damaged one was half moved; kept as {} and started a new one", aside.display());
    Ok(())
}

/// Renames the database, with its journal, so that it can still be examined or repaired. All of
/// it or nothing: the journal goes first, because a new database would take the place of the old
/// journal, and it comes back if the rest cannot follow.
fn set_aside(file: &Path) -> std::io::Result<PathBuf> {
    let moving = file.with_file_name(MOVING_FILE);
    let aside = name_aside(file)?;
    std::fs::File::create(&moving)?.sync_all()?;
    let mut moved = Vec::new();
    for end in ["-wal", "-shm", ""] {
        match std::fs::rename(beside(file, end), beside(&aside, end)) {
            Ok(()) => moved.push(end),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !end.is_empty() => {}
            Err(e) => {
                for end in moved {
                    if let Err(e) = std::fs::rename(beside(&aside, end), beside(file, end)) {
                        log::error!("[GraphicsBank] {} was not put back: {e}", beside(&aside, end).display());
                    }
                }
                // Something is still aside: the next opening has to go on with this move.
                if !SIDES.iter().any(|end| beside(&aside, end).exists()) {
                    let _ = std::fs::remove_file(&moving);
                }
                return Err(e);
            }
        }
    }
    // While the mark is there no new database is made, or the next opening would move that one.
    std::fs::remove_file(&moving)?;
    Ok(aside)
}

/// What SQLite keeps next to a database.
const SIDES: [&str; 2] = ["-wal", "-shm"];

fn beside(file: &Path, end: &str) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(end);
    PathBuf::from(name)
}

/// A name that nothing has, or the one that a move which was cut short gave to the journal.
fn name_aside(file: &Path) -> std::io::Result<PathBuf> {
    let prefix = format!("{DB_FILE}.broken-");
    let mut begun: Vec<PathBuf> = Vec::new();
    // Without the mark, a journal alone is what is left of an older copy.
    let folder = file.parent().filter(|_| file.with_file_name(MOVING_FILE).exists());
    for entry in folder.map(std::fs::read_dir).transpose()?.into_iter().flatten() {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if let Some(base) = SIDES.iter().find_map(|end| name.strip_suffix(end)).filter(|base| base.starts_with(&prefix)) {
            begun.push(file.with_file_name(base));
        }
    }
    let overwrites = |aside: &Path| {
        beside(aside, "").exists() || SIDES.iter().any(|end| beside(file, end).exists() && beside(aside, end).exists())
    };
    if let Some(aside) = begun.into_iter().filter(|aside| !overwrites(aside)).max() {
        return Ok(aside);
    }
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let mut aside = file.with_file_name(format!("{prefix}{stamp}"));
    let mut n = 1;
    while ["", "-wal", "-shm"].iter().any(|end| beside(&aside, end).exists()) {
        n += 1;
        aside = file.with_file_name(format!("{prefix}{stamp}-{n}"));
    }
    Ok(aside)
}

const LOCKED: &str = "The graphic is locked. Unlock it first, or work on a copy.";
const DELETED: &str = "The graphic is deleted. Bring it back first.";

/// A transaction that has the right to write from its start, so that reading the last version
/// and adding the next one cannot be interleaved with another writer.
pub(super) fn write(conn: &mut Connection) -> Result<Transaction<'_>> {
    Ok(conn.transaction_with_behavior(TransactionBehavior::Immediate)?)
}

const GRAPHIC_COLUMNS: &str = "id, kind, name, template_id, folder, tags, locked, current_version, thumb_asset, \
    created_by, created_at, updated_at, favorite, deleted_at";

fn read_graphic(r: &rusqlite::Row<'_>) -> rusqlite::Result<Graphic> {
    Ok(Graphic {
        id: r.get(0)?,
        kind: r.get(1)?,
        name: r.get(2)?,
        template_id: r.get(3)?,
        folder: r.get(4)?,
        tags: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
        locked: r.get(6)?,
        current_version: r.get(7)?,
        thumb_asset: r.get(8)?,
        created_by: r.get(9)?,
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
        favorite: r.get(12)?,
        deleted_at: r.get(13)?,
    })
}

pub(super) fn read_version(r: &rusqlite::Row<'_>) -> rusqlite::Result<GraphicVersion> {
    Ok(GraphicVersion { version: r.get(0)?, created_at: r.get(1)?, created_by: r.get(2)?, note: r.get(3)? })
}

pub(super) fn find_opt(conn: &Connection, id: &str) -> Result<Option<Graphic>> {
    let sql = format!("SELECT {GRAPHIC_COLUMNS} FROM graphic WHERE id = ?1");
    Ok(conn.query_row(&sql, [id], read_graphic).optional()?)
}

pub(super) fn find(conn: &Connection, id: &str) -> Result<Graphic> {
    find_opt(conn, id)?.ok_or_else(|| BankError::Refused(format!("There is no graphic {id} in the bank.")))
}

pub(super) fn find_editable(conn: &Connection, id: &str) -> Result<Graphic> {
    let graphic = find(conn, id)?;
    if graphic.deleted_at.is_some() {
        return refuse(DELETED);
    }
    if graphic.locked {
        return refuse(LOCKED);
    }
    Ok(graphic)
}

pub(super) fn read_content(conn: &Connection, id: &str, version: Option<i64>) -> Result<GraphicContent> {
    let graphic = find(conn, id)?;
    let version = version.unwrap_or(graphic.current_version);
    let row = conn
        .query_row(
            "SELECT version, created_at, created_by, note, data_json, style_json FROM graphic_version WHERE graphic_id = ?1 AND version = ?2",
            params![id, version],
            |r| Ok((read_version(r)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?)),
        )
        .optional()?;
    let Some((content, data, style)) = row else {
        return refuse(format!("{} has no version {version}.", graphic.name));
    };
    Ok(GraphicContent { graphic, content, data: parse_stored(&data)?, style: parse_stored(&style)? })
}

fn parse_stored(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|e| BankError::Refused(format!("This version cannot be read: {e}")))
}

/// What a version holds, checked and ready to write.
pub(super) struct Content<'a> {
    data: &'a Value,
    style: &'a Value,
    pub data_json: String,
    pub style_json: String,
}

impl<'a> Content<'a> {
    pub fn new(data: &'a Value, style: &'a Value) -> Result<Self> {
        for (what, value) in [("data", data), ("style", style)] {
            if !value.is_object() {
                return refuse(format!("The {what} of a graphic must be a JSON object."));
            }
            if holds_secret(value) {
                return refuse(format!("The {what} of this graphic holds a key or a password. It was not saved."));
            }
        }
        let (data_json, style_json) = (data.to_string(), style.to_string());
        let bytes = data_json.len() + style_json.len();
        if bytes > MAX_CONTENT_BYTES {
            return refuse(format!("The graphic is too large: {} KB, limit {} KB.", bytes.div_ceil(1024), MAX_CONTENT_BYTES / 1024));
        }
        Ok(Self { data, style, data_json, style_json })
    }

    pub fn matches(&self, data_json: &str, style_json: &str) -> bool {
        let same = |text: &str, value: &Value| serde_json::from_str(text).is_ok_and(|stored| same_json(&stored, value));
        same(data_json, self.data) && same(style_json, self.style)
    }

    /// False also when there is no such graphic.
    pub fn is_current(&self, conn: &Connection, id: &str) -> Result<bool> {
        let current: Option<(String, String)> = conn
            .query_row(
                "SELECT v.data_json, v.style_json FROM graphic g JOIN graphic_version v ON v.graphic_id = g.id AND v.version = g.current_version
                 WHERE g.id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(current.is_some_and(|(data, style)| self.matches(&data, &style)))
    }

    /// Versions of `id` with this same content, newest first.
    pub fn versions_like_this(&self, conn: &Connection, id: &str) -> Result<Vec<i64>> {
        let mut query =
            conn.prepare("SELECT version, data_json, style_json FROM graphic_version WHERE graphic_id = ?1 ORDER BY version DESC")?;
        let mut rows = query.query([id])?;
        let mut like = Vec::new();
        while let Some(row) = rows.next()? {
            if self.matches(row.get_ref(1)?.as_str().unwrap_or(""), row.get_ref(2)?.as_str().unwrap_or("")) {
                like.push(row.get(0)?);
            }
        }
        Ok(like)
    }
}

/// Equality of two JSON values, whatever the order of the keys. The Studio writes 30 where the
/// file has 30.0, and a decimal read twice may differ in its last digit: neither is a change.
pub(super) fn same_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            x == y
                || match (x.as_f64(), y.as_f64()) {
                    _ if !x.is_f64() && !y.is_f64() => false,
                    (Some(x), Some(y)) => (x - y).abs() <= x.abs().max(y.abs()) * f64::EPSILON * 4.0,
                    _ => false,
                }
        }
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same_json(x, y)),
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(key, value)| y.get(key).is_some_and(|other| same_json(value, other)))
        }
        _ => a == b,
    }
}

/// Keys and tokens have no place in a look; the bank travels with every copy of the data.
pub(super) fn holds_secret(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(key, value)| {
            let key: String = key.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect();
            let named = ["apikey", "apitoken", "accesstoken", "authtoken", "bearertoken", "authorization", "password", "secretkey", "clientsecret"]
                .iter()
                .any(|secret| key.ends_with(secret));
            (named && value.as_str().is_some_and(|s| !s.is_empty())) || holds_secret(value)
        }),
        Value::Array(items) => items.iter().any(holds_secret),
        Value::String(text) => text.starts_with("sk-ant-"),
        _ => false,
    }
}

pub(super) struct NewGraphic<'a> {
    pub id: &'a str,
    pub kind: &'a str,
    pub name: &'a str,
    pub template_id: &'a str,
    pub created_by: &'a str,
}

/// The graphic with its version 1.
pub(super) fn insert_graphic(tx: &Transaction<'_>, new: &NewGraphic<'_>, content: &Content<'_>, note: &str) -> Result<i64> {
    let now = now_ms();
    tx.execute(
        "INSERT INTO graphic(id, kind, name, template_id, folder, tags, current_version, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, '', '[]', 1, ?5, ?6, ?6)",
        params![new.id, new.kind, new.name, new.template_id, new.created_by, now],
    )?;
    add_version(tx, new.id, content, new.created_by, note)
}

pub(super) fn set_current(conn: &Connection, id: &str, version: i64) -> Result<()> {
    conn.execute("UPDATE graphic SET current_version = ?2, updated_at = ?3 WHERE id = ?1", params![id, version, now_ms()])?;
    Ok(())
}

/// The next version, which becomes the current one. After a restore the next number is still a
/// new one.
pub(super) fn add_version(tx: &Transaction<'_>, id: &str, content: &Content<'_>, created_by: &str, note: &str) -> Result<i64> {
    let version: i64 =
        tx.query_row("SELECT coalesce(max(version), 0) + 1 FROM graphic_version WHERE graphic_id = ?1", [id], |r| r.get(0))?;
    tx.execute(
        "INSERT INTO graphic_version(graphic_id, version, data_json, style_json, created_at, created_by, note) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, version, content.data_json, content.style_json, now_ms(), created_by, note],
    )?;
    set_current(tx, id, version)?;
    Ok(version)
}

fn new_id() -> String {
    let bytes: [u8; 12] = rand::random();
    format!("g-{}", super::assets::hex(&bytes))
}

pub(super) fn check_text(what: &str, text: &str, max: usize) -> Result<String> {
    let text = text.trim();
    if text.chars().count() > max {
        return refuse(format!("The {what} is too long: up to {max} characters."));
    }
    Ok(text.to_string())
}

fn check_name(name: &str) -> Result<String> {
    let name = check_text("name", name, MAX_NAME_CHARS)?;
    if name.is_empty() {
        return refuse("The graphic needs a name.");
    }
    Ok(name)
}

/// As the JSON array that the table holds.
fn check_tags(tags: &[String]) -> Result<String> {
    let mut clean: Vec<String> = Vec::new();
    for tag in tags {
        let tag = check_text("tag", tag, MAX_TAG_CHARS)?;
        if !tag.is_empty() && !clean.contains(&tag) {
            clean.push(tag);
        }
    }
    if clean.len() > MAX_TAGS {
        return refuse(format!("Up to {MAX_TAGS} tags."));
    }
    Ok(serde_json::json!(clean).to_string())
}

/// For searching: no case, no accents, and one sigma.
fn fold(text: &str) -> String {
    text.chars()
        .flat_map(char::to_lowercase)
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(|c| match c {
            'ά' => 'α',
            'έ' => 'ε',
            'ή' => 'η',
            'ί' | 'ϊ' | 'ΐ' => 'ι',
            'ό' => 'ο',
            'ύ' | 'ϋ' | 'ΰ' => 'υ',
            'ώ' => 'ω',
            'ς' => 'σ',
            'à'..='å' => 'a',
            'ç' => 'c',
            'è'..='ë' => 'e',
            'ì'..='ï' => 'i',
            'ñ' => 'n',
            'ò'..='ö' => 'o',
            'ù'..='ü' => 'u',
            other => other,
        })
        .collect()
}
