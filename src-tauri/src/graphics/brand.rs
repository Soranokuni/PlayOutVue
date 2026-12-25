//! The Brand Kit: the official logos of the station, its colours, fonts and safe positions.
//!
//! It is data of the station and lives in the bank, never in the repo. Nothing on air reads it, and
//! an empty one changes nothing. It travels as a plain folder, `kit.json` and `logos/<file>`.
//!
//! The folder can be on a stick or a share that does not answer. It is read whole before the bank
//! is asked for anything, and written after the bank has answered, so the bank never waits for it.

use super::assets::{read_asset_row, sha256, Asset, ASSET_COLUMNS};
use super::bank::{
    check_text, holds_secret, now_ms, read_version, write, Bank, BankError, GraphicVersion, MAX_NAME_CHARS, MAX_NOTE_CHARS, MAX_TAG_CHARS,
};
use super::upload::{
    check_picture, is_device, read_file, refusal, refuse, without_plain_doctype, Imported, Refusal, Result, MAX_RASTER_BYTES, MAX_SVG_BYTES, PNG_MIME,
    SVG_MIME,
};
use super::{bank, run_upload};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Runtime};

/// The families in `templates-src/advisory/css/fonts.css`. CasparCG has no others to draw with; a
/// test compares them.
pub const FONT_FAMILIES: [&str; 4] = ["Inter", "Montserrat", "Roboto", "Roboto Mono"];

pub(super) const MAX_LOGOS: usize = 100;
/// All the logos together, in the bank as in a folder, so that every kit can be exported and
/// imported again.
pub(super) const MAX_KIT_BYTES: u64 = 100 * 1024 * 1024;
const MAX_COLORS: usize = 64;
const MAX_FONTS: usize = 20;
const MAX_POSITIONS: usize = 20;
const MAX_MIN_PX: u32 = 4096;
const MAX_FILE_NAME_CHARS: usize = 200;

const KIT_FILE: &str = "kit.json";
const LOGOS_FOLDER: &str = "logos";
const KIT_FORMAT: u32 = 1;
/// What a system leaves in a folder by itself.
const SYSTEM_FILES: [&str; 3] = ["desktop.ini", "thumbs.db", ".ds_store"];
/// Enough for the largest kit from a slow stick.
const FOLDER_LIMIT: Duration = Duration::from_secs(30);

// --- what a kit holds -----------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Color {
    pub name: String,
    /// `#rrggbb`
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Font {
    pub family: String,
    pub role: String,
}

/// Distances from the edges of the picture, in percent of its side.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Positions {
    pub action_pct: f64,
    pub title_pct: f64,
    /// Others that the station uses. Their names end in `_pct` too.
    #[serde(flatten)]
    pub more: BTreeMap<String, f64>,
}

impl Default for Positions {
    /// The safe areas of EBU R 95.
    fn default() -> Self {
        Self { action_pct: 3.5, title_pct: 5.0, more: BTreeMap::new() }
    }
}

/// `data_json` of a version.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BrandData {
    pub colors: Vec<Color>,
    pub fonts: Vec<Font>,
    pub positions: Positions,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Background {
    Light,
    Dark,
    #[default]
    Any,
}

impl Background {
    fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
            Self::Any => "any",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrandLogo {
    #[serde(flatten)]
    pub asset: Asset,
    pub name: String,
    /// Where it is used, in the words of the station.
    pub medium: String,
    pub note: String,
    /// The background it is made for: `light`, `dark` or `any`.
    pub background: String,
    /// It is not to be shown narrower than this. 0: nothing is said.
    pub min_px: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Brand {
    /// 0 until the first `brand_set` or import: `data` is then the default.
    pub version: i64,
    pub data: BrandData,
    pub logos: Vec<BrandLogo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrandImported {
    pub brand: Brand,
    /// The logos of this folder, with what an upload would warn about.
    pub imported: Vec<Imported>,
}

/// A text of the kit. It ends up on one line of a screen.
fn text(code: &'static str, what: &str, text: &str, max: usize) -> Result<String> {
    let plain: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    check_text(what, &plain, max).map_err(|why| refusal(code, why.to_string()))
}

fn required(what: &str, value: &str, max: usize) -> Result<String> {
    let value = text("brand_data", what, value, max)?;
    if value.is_empty() {
        return refuse("brand_data", format!("The {what} is empty."));
    }
    Ok(value)
}

fn percent(name: &str, value: f64) -> Result<f64> {
    if !(0.0..=50.0).contains(&value) {
        return refuse("brand_data", format!("{name} must be from 0 to 50 %."));
    }
    // So that it is the same number however often it is written and read.
    Ok((value * 100.0).round() / 100.0)
}

impl BrandData {
    fn from_json(value: Value) -> Result<Self> {
        if holds_secret(&value) {
            return refuse("brand_data", "The brand kit holds a key or a password. It was not saved.");
        }
        if !value.is_object() {
            return refuse("brand_data", "The data of a brand kit must be a JSON object.");
        }
        let data: Self = serde_json::from_value(value).map_err(|e| refusal("brand_data", format!("This is not the data of a brand kit: {e}")))?;
        data.checked()
    }

    fn checked(self) -> Result<Self> {
        if self.colors.len() > MAX_COLORS || self.fonts.len() > MAX_FONTS || self.positions.more.len() > MAX_POSITIONS {
            return refuse("brand_data", format!("Up to {MAX_COLORS} colours, {MAX_FONTS} fonts and {MAX_POSITIONS} positions."));
        }
        let color = |color: Color| {
            let digits = color.value.trim().strip_prefix('#').unwrap_or_default();
            if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
                return refuse("brand_data", "A colour is written as #rrggbb.");
            }
            Ok(Color { name: required("name of a colour", &color.name, MAX_TAG_CHARS)?, value: format!("#{}", digits.to_ascii_lowercase()) })
        };
        let font = |font: Font| {
            if !FONT_FAMILIES.contains(&font.family.as_str()) {
                return refuse("brand_data", format!("Aether has the fonts {}, and no other.", FONT_FAMILIES.join(", ")));
            }
            Ok(Font { role: required("role of a font", &font.role, MAX_TAG_CHARS)?, family: font.family })
        };
        let position = |(name, value): (String, f64)| {
            let plain = name.len() <= MAX_TAG_CHARS && name.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'));
            if !plain || !name.ends_with("_pct") {
                return refuse("brand_data", "The name of a position has small latin letters and ends in _pct.");
            }
            let value = percent(&name, value)?;
            Ok((name, value))
        };
        Ok(Self {
            colors: self.colors.into_iter().map(color).collect::<Result<_>>()?,
            fonts: self.fonts.into_iter().map(font).collect::<Result<_>>()?,
            positions: Positions {
                action_pct: percent("action_pct", self.positions.action_pct)?,
                title_pct: percent("title_pct", self.positions.title_pct)?,
                more: self.positions.more.into_iter().map(position).collect::<Result<_>>()?,
            },
        })
    }
}

// --- the bank -------------------------------------------------------------------

impl Bank {
    pub(super) fn brand(&self) -> Result<Brand> {
        Ok(self.with(|conn| read_brand(conn))?)
    }

    /// Newest first.
    pub(super) fn brand_versions(&self) -> Result<Vec<GraphicVersion>> {
        Ok(self.with(|conn| {
            let mut query = conn.prepare("SELECT version, created_at, created_by, note FROM brand_version ORDER BY version DESC")?;
            let rows = query.query_map([], read_version)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })?)
    }

    /// Data that is already current makes no version.
    pub(super) fn set_brand(&self, data: Value, note: &str, created_by: &str) -> Result<Brand> {
        let data = BrandData::from_json(data)?;
        let note = text("brand_data", "note", note, MAX_NOTE_CHARS)?;
        Ok(self.with(|conn| {
            let tx = write(conn)?;
            add_data(&tx, &data, created_by, &note)?;
            let brand = read_brand(&tx)?;
            tx.commit()?;
            Ok(brand)
        })?)
    }

    /// The data of an old version, as a new one.
    pub(super) fn restore_brand(&self, version: i64, created_by: &str) -> Result<Brand> {
        Ok(self.with(|conn| {
            let tx = write(conn)?;
            let Some(data) = read_data(&tx, Some(version))? else {
                return Err(BankError::Coded("brand_version_unknown", format!("The brand kit has no version {version}.")));
            };
            add_data(&tx, &data.1, created_by, &format!("Επαναφορά της έκδοσης {version}"))?;
            let brand = read_brand(&tx)?;
            tx.commit()?;
            Ok(brand)
        })?)
    }

    /// Takes a logo out of the kit. The picture stays, official as it is, and an import brings the
    /// logo back.
    pub(super) fn remove_brand_logo(&self, sha: &str) -> Result<Brand> {
        Ok(self.with(|conn| {
            let known = conn.execute("UPDATE brand_logo SET removed_at = coalesce(removed_at, ?2) WHERE sha256 = ?1", params![sha, now_ms()])?;
            if known == 0 {
                return Err(BankError::Coded("logo_unknown", "This logo is not in the brand kit.".into()));
            }
            read_brand(conn)
        })?)
    }

    /// Everything in the folder, or nothing. The same kit again changes nothing.
    pub(super) fn import_kit(&self, kit: &ReadKit, created_by: &str) -> Result<BrandImported> {
        let mut pictures = Vec::new();
        let mut warnings = Vec::new();
        for logo in &kit.logos {
            let (meta, warned) = check_picture(&logo.bytes, &logo.about.file, true).map_err(|why| in_file(&logo.about.file, why))?;
            pictures.push((logo.bytes.as_slice(), meta));
            warnings.push(warned);
        }
        let (brand, assets) = self.put_assets(&pictures, |tx, assets| {
            for (asset, logo) in assets.iter().zip(&kit.logos) {
                add_logo(tx, asset, &logo.about, kit.describes)?;
            }
            let now = read_data(tx, None)?.map(|(_, data)| data).unwrap_or_default();
            let data = BrandData {
                colors: kit.colors.clone().unwrap_or(now.colors),
                fonts: kit.fonts.clone().unwrap_or(now.fonts),
                positions: kit.positions.clone().unwrap_or(now.positions),
            };
            add_data(tx, &data, created_by, "Εισαγωγή")?;
            let brand = read_brand(tx)?;
            self.check_size(&brand)?;
            Ok((brand, assets))
        })?;
        let imported = assets.into_iter().zip(warnings).map(|(asset, warnings)| Imported { asset, warnings }).collect();
        Ok(BrandImported { brand, imported })
    }

    fn check_size(&self, brand: &Brand) -> bank::Result<()> {
        if brand.logos.len() > MAX_LOGOS {
            return Err(BankError::Coded("kit_too_many", format!("The brand kit would have more than {MAX_LOGOS} logos.")));
        }
        let mut bytes = 0;
        for logo in &brand.logos {
            bytes += std::fs::metadata(self.asset_file(&logo.asset.sha256, &logo.asset.mime)?).map_or(0, |file| file.len());
        }
        if bytes > MAX_KIT_BYTES {
            return Err(BankError::Coded("kit_too_large", format!("The brand kit would be larger than {} MB.", MAX_KIT_BYTES >> 20)));
        }
        Ok(())
    }

    /// The kit with the bytes of its logos, in the same order.
    pub(super) fn whole_kit(&self) -> Result<(Brand, Vec<Vec<u8>>)> {
        let brand = self.brand()?;
        let pictures = brand.logos.iter().map(|logo| Ok(self.read_asset(&logo.asset.sha256)?)).collect::<Result<_>>()?;
        Ok((brand, pictures))
    }
}

fn read_brand(conn: &Connection) -> bank::Result<Brand> {
    let (version, data) = read_data(conn, None)?.unwrap_or_default();
    let mut query = conn.prepare(&format!(
        "SELECT {ASSET_COLUMNS}, name, medium, note, background, min_px FROM brand_logo JOIN asset USING(sha256)
         WHERE removed_at IS NULL ORDER BY sort"
    ))?;
    let logos = query.query_map([], |r| {
        Ok(BrandLogo {
            asset: read_asset_row(r)?,
            name: r.get("name")?,
            medium: r.get("medium")?,
            note: r.get("note")?,
            background: r.get("background")?,
            min_px: r.get("min_px")?,
        })
    })?;
    Ok(Brand { version, data, logos: logos.collect::<rusqlite::Result<_>>()? })
}

/// This version, or the newest one.
fn read_data(conn: &Connection, version: Option<i64>) -> bank::Result<Option<(i64, BrandData)>> {
    let sql = "SELECT version, data_json FROM brand_version WHERE version = coalesce(?1, (SELECT max(version) FROM brand_version))";
    let row: Option<(i64, String)> = conn.query_row(sql, [version], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    row.map(|(version, data)| match serde_json::from_str(&data) {
        Ok(data) => Ok((version, data)),
        Err(e) => Err(BankError::Refused(format!("Version {version} of the brand kit cannot be read: {e}"))),
    })
    .transpose()
}

fn add_data(tx: &Transaction<'_>, data: &BrandData, created_by: &str, note: &str) -> bank::Result<()> {
    let (last, current) = read_data(tx, None)?.unwrap_or_default();
    if *data == current {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO brand_version(version, data_json, created_at, created_by, note) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![last + 1, serde_json::json!(data).to_string(), now_ms(), created_by, note],
    )?;
    Ok(())
}

/// A new logo goes last and one that is there keeps its place. `describes` is false for a folder of
/// pictures, which has nothing to say about a logo that is already known.
fn add_logo(tx: &Transaction<'_>, asset: &Asset, about: &KitLogo, describes: bool) -> bank::Result<()> {
    let described = "name = excluded.name, medium = excluded.medium, note = excluded.note, background = excluded.background, min_px = excluded.min_px,";
    tx.execute(
        &format!(
            "INSERT INTO brand_logo(sha256, name, medium, note, background, min_px, sort)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT coalesce(max(sort), 0) + 1 FROM brand_logo))
             ON CONFLICT(sha256) DO UPDATE SET {} removed_at = NULL",
            if describes { described } else { "" }
        ),
        params![asset.sha256, about.name, about.medium, about.note, about.background.as_str(), about.min_px],
    )?;
    Ok(())
}

// --- the folder -----------------------------------------------------------------

/// `kit.json`. What a kit written by hand leaves out stays as it is in the bank.
/// `positions` counts as one: with it, all of them are new.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Kit {
    #[serde(default = "this_format")]
    format: u32,
    #[serde(default)]
    logos: Vec<KitLogo>,
    #[serde(default)]
    colors: Option<Vec<Color>>,
    #[serde(default)]
    fonts: Option<Vec<Font>>,
    #[serde(default)]
    positions: Option<Positions>,
    /// Only an export writes it: the hash of the rest. An export replaces its own `kit.json` and
    /// not one that somebody wrote or changed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    export_seal: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct KitLogo {
    /// The name of a file in `logos/`.
    file: String,
    /// Left out: the name of the file.
    #[serde(default)]
    name: String,
    #[serde(default)]
    medium: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    background: Background,
    #[serde(default)]
    min_px: u32,
}

fn this_format() -> u32 {
    KIT_FORMAT
}

impl Kit {
    fn parse(json: &[u8]) -> Result<Self> {
        if json.len() > MAX_SVG_BYTES {
            return refuse("kit_too_large", format!("{KIT_FILE} is larger than {} KB.", MAX_SVG_BYTES / 1024));
        }
        let json = json.strip_prefix(b"\xef\xbb\xbf").unwrap_or(json);
        let invalid = |e: serde_json::Error| refusal("kit_invalid", format!("{KIT_FILE} cannot be read: {e}"));
        let any: Value = serde_json::from_slice(json).map_err(invalid)?;
        if !any.is_object() {
            return refuse("kit_invalid", format!("{KIT_FILE} is not a JSON object."));
        }
        if let Some(format) = any["format"].as_u64().filter(|format| *format > u64::from(KIT_FORMAT)) {
            return refuse("kit_newer", format!("This kit is of format {format}. This Aether knows {KIT_FORMAT}."));
        }
        serde_json::from_slice(json).map_err(invalid)
    }

    fn seal(&self) -> Result<String> {
        let bare = Self { export_seal: None, ..self.clone() };
        serde_json::to_vec(&bare).map(|json| sha256(&json)).map_err(|e| refusal("kit_invalid", e.to_string()))
    }

    fn is_an_export(&self) -> Result<bool> {
        Ok(self.export_seal == Some(self.seal()?))
    }
}

impl KitLogo {
    fn checked(self) -> Result<Self> {
        check_file_name(&self.file)?;
        if self.min_px > MAX_MIN_PX {
            return refuse("brand_data", format!("The smallest size of a logo is up to {MAX_MIN_PX} pixels."));
        }
        let name = match text("brand_data", "name of a logo", &self.name, MAX_NAME_CHARS)? {
            name if name.is_empty() => name_of(&self.file),
            name => name,
        };
        Ok(Self {
            name,
            medium: text("brand_data", "medium of a logo", &self.medium, MAX_TAG_CHARS)?,
            note: text("brand_data", "note of a logo", &self.note, MAX_NOTE_CHARS)?,
            ..self
        })
    }
}

fn name_of(file: &str) -> String {
    let stem = Path::new(file).file_stem().map(|stem| stem.to_string_lossy()).unwrap_or_default();
    stem.trim().chars().take(MAX_NAME_CHARS).collect()
}

/// A plain name that means the same file on every PC, and no other thing.
fn check_file_name(name: &str) -> Result<()> {
    if is_plain_name(name) {
        return Ok(());
    }
    let shown: String = name.chars().take(MAX_FILE_NAME_CHARS).collect();
    refuse("kit_name", format!("This is not a plain file name: {shown:?}"))
}

fn is_plain_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_uppercase();
    let numbered = |device: &str| {
        let number = stem.strip_prefix(device).map(|rest| rest.chars().collect::<Vec<_>>());
        matches!(number.as_deref(), Some(['0'..='9' | '¹' | '²' | '³']))
    };
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") || numbered("COM") || numbered("LPT");
    !reserved
        && !stem.is_empty()
        && name.chars().count() <= MAX_FILE_NAME_CHARS
        && !name.contains(|c: char| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        && !name.starts_with(' ')
        && !name.ends_with([' ', '.'])
}

fn in_file(file: &str, why: Refusal) -> Refusal {
    refusal(why.code, format!("{file}: {}", why.detail))
}

/// A folder as it was read. The bank has not seen it yet.
#[derive(Debug)]
pub(super) struct ReadKit {
    logos: Vec<ReadLogo>,
    /// There was a `kit.json`.
    describes: bool,
    colors: Option<Vec<Color>>,
    fonts: Option<Vec<Font>>,
    positions: Option<Positions>,
}

#[derive(Debug)]
struct ReadLogo {
    about: KitLogo,
    bytes: Vec<u8>,
}

fn check_folder(folder: &Path) -> Result<()> {
    if is_device(folder) || !folder.is_absolute() {
        return refuse("folder_unreadable", "This is not a folder.");
    }
    Ok(())
}

fn unreadable(e: std::io::Error) -> Refusal {
    refusal("folder_unreadable", format!("The folder cannot be read: {e}"))
}

/// `None` when nothing has this name. A link is not followed.
fn look_at(path: &Path) -> Result<Option<std::fs::Metadata>> {
    match std::fs::symlink_metadata(path) {
        Ok(there) => Ok(Some(there)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(unreadable(e)),
    }
}

fn go_on(stop: &AtomicBool) -> Result<()> {
    if stop.load(Ordering::Relaxed) { refuse("folder_timeout", "Stopped.") } else { Ok(()) }
}

/// Reads only `kit.json` and what it names in `logos/`, or, without one, a folder that has only
/// pictures.
pub(super) fn read_kit(folder: &Path, stop: &AtomicBool) -> Result<ReadKit> {
    check_folder(folder)?;
    if !std::fs::metadata(folder).map_err(unreadable)?.is_dir() {
        return refuse("folder_unreadable", "This is not a folder.");
    }
    let kit_file = folder.join(KIT_FILE);
    let (kit, describes, place) = if look_at(&kit_file)?.is_some() {
        let kit = Kit::parse(&read_file(&kit_file)?)?;
        let place = folder.join(LOGOS_FOLDER);
        if !kit.logos.is_empty() && !look_at(&place)?.is_some_and(|there| there.is_dir()) {
            return refuse("kit_invalid", format!("There is no folder {LOGOS_FOLDER} next to {KIT_FILE}, or it is a link."));
        }
        (kit, true, place)
    } else {
        let kit = Kit { format: KIT_FORMAT, logos: list_pictures(folder)?, colors: None, fonts: None, positions: None, export_seal: None };
        (kit, false, folder.to_path_buf())
    };
    if kit.logos.len() > MAX_LOGOS {
        return refuse("kit_too_many", format!("The kit has more than {MAX_LOGOS} logos."));
    }
    let BrandData { colors, fonts, positions } = BrandData {
        colors: kit.colors.clone().unwrap_or_default(),
        fonts: kit.fonts.clone().unwrap_or_default(),
        positions: kit.positions.clone().unwrap_or_default(),
    }
    .checked()?;
    let entries = kit.logos.into_iter().map(KitLogo::checked).collect::<Result<Vec<_>>>()?;
    check_sizes(&place, &entries)?;

    let mut logos = Vec::new();
    let mut seen = HashSet::new();
    for about in entries {
        go_on(stop)?;
        let bytes = read_file(&place.join(&about.file)).map_err(|why| in_file(&about.file, why))?;
        // As with a logo that comes alone.
        let bytes = without_plain_doctype(&bytes).into_owned();
        // The same picture under two names is one logo, the first.
        if seen.insert(sha256(&bytes)) {
            logos.push(ReadLogo { about, bytes });
        }
    }
    Ok(ReadKit { logos, describes, colors: kit.colors.map(|_| colors), fonts: kit.fonts.map(|_| fonts), positions: kit.positions.map(|_| positions) })
}

/// Before any of them is read.
fn check_sizes(place: &Path, entries: &[KitLogo]) -> Result<()> {
    let mut total = 0;
    for KitLogo { file, .. } in entries {
        let there = std::fs::symlink_metadata(place.join(file)).map_err(|e| in_file(file, refusal("file_unreadable", e.to_string())))?;
        if !there.is_file() {
            return Err(in_file(file, refusal("file_not_plain", "This is not a plain file.")));
        }
        if there.len() > MAX_RASTER_BYTES as u64 {
            return Err(in_file(file, refusal("file_too_large", format!("The file is larger than {} KB.", MAX_RASTER_BYTES / 1024))));
        }
        total += there.len();
    }
    if total > MAX_KIT_BYTES {
        return refuse("kit_too_large", format!("The logos are larger than {} MB together.", MAX_KIT_BYTES >> 20));
    }
    Ok(())
}

/// Whether they are pictures is seen later, from their bytes.
fn list_pictures(folder: &Path) -> Result<Vec<KitLogo>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(folder).map_err(unreadable)? {
        let name = entry.map_err(unreadable)?.file_name();
        let Some(name) = name.to_str() else {
            return refuse("kit_name", format!("The name of a file cannot be read: {name:?}"));
        };
        if SYSTEM_FILES.contains(&name.to_lowercase().as_str()) {
            continue;
        }
        files.push(name.to_string());
        if files.len() > MAX_LOGOS {
            return refuse("kit_too_many", format!("The folder has more than {MAX_LOGOS} files."));
        }
    }
    if files.is_empty() {
        return refuse("kit_empty", format!("The folder has neither {KIT_FILE} nor pictures."));
    }
    files.sort();
    Ok(files.into_iter().map(|file| KitLogo { file, ..Default::default() }).collect())
}

/// Writes the kit so that `read_kit` takes it back. No file that is there is replaced, except the
/// `kit.json` of an earlier export, and that one last: until then the folder is the kit it was.
pub(super) fn write_kit(folder: &Path, brand: &Brand, pictures: &[Vec<u8>], stop: &AtomicBool) -> Result<()> {
    let unwritable = |e: std::io::Error| refusal("folder_unwritable", format!("The folder cannot be written: {e}"));
    check_folder(folder)?;
    std::fs::create_dir_all(folder).map_err(unwritable)?;
    let kit_file = folder.join(KIT_FILE);
    let may_replace = || Kit::parse(&read_file(&kit_file)?)?.is_an_export();
    if look_at(&kit_file)?.is_some() && !may_replace().unwrap_or(false) {
        return refuse("folder_not_ours", format!("The folder has a {KIT_FILE} that Aether did not write, or that was changed since. Choose another."));
    }
    let place = folder.join(LOGOS_FOLDER);
    if look_at(&place)?.is_some_and(|there| !there.is_dir()) {
        return refuse("folder_not_ours", format!("In this folder {LOGOS_FOLDER} is not a folder. Choose another."));
    }

    let mut used = HashSet::new();
    let mut logos = Vec::new();
    for (logo, bytes) in brand.logos.iter().zip(pictures) {
        let file = first_name(&logo.asset, |name| {
            go_on(stop)?;
            if !is_plain_name(name) || used.contains(&name.to_lowercase()) {
                return Ok(false);
            }
            let path = place.join(name);
            match look_at(&path)? {
                None => crate::atomic_fs::write_atomic(&path, bytes).map(|_| true).map_err(unwritable),
                Some(there) => Ok(there.is_file() && there.len() == bytes.len() as u64 && read_file(&path)? == *bytes),
            }
        })?;
        used.insert(file.to_lowercase());
        logos.push(KitLogo {
            file,
            name: logo.name.clone(),
            medium: logo.medium.clone(),
            note: logo.note.clone(),
            background: match logo.background.as_str() {
                "light" => Background::Light,
                "dark" => Background::Dark,
                _ => Background::Any,
            },
            min_px: logo.min_px,
        });
    }
    let BrandData { colors, fonts, positions } = brand.data.clone();
    let mut kit = Kit { format: KIT_FORMAT, logos, colors: Some(colors), fonts: Some(fonts), positions: Some(positions), export_seal: None };
    kit.export_seal = Some(kit.seal()?);
    let json = serde_json::to_vec_pretty(&kit).map_err(|e| refusal("kit_invalid", e.to_string()))?;
    go_on(stop)?;
    crate::atomic_fs::write_atomic(&kit_file, &json).map_err(unwritable)
}

/// The first name that `take` accepts: the one the logo came with, else its hash.
fn first_name(asset: &Asset, mut take: impl FnMut(&str) -> Result<bool>) -> Result<String> {
    let extension = match asset.mime.as_str() {
        SVG_MIME => "svg",
        PNG_MIME => "png",
        _ => "webp",
    };
    let sha = &asset.sha256;
    let mut names = std::iter::once(asset.source.clone())
        .chain(std::iter::once(format!("{sha}.{extension}")))
        .chain((2..=MAX_LOGOS + 1).map(|n| format!("{sha}-{n}.{extension}")));
    names
        .find_map(|name| match take(&name) {
            Ok(false) => None,
            Ok(true) => Some(Ok(name)),
            Err(why) => Some(Err(why)),
        })
        .unwrap_or_else(|| refuse("folder_not_ours", "The folder has other files with the names of the logos. Choose another."))
}

// --- commands -------------------------------------------------------------------

/// Work on a folder that may not answer. After the limit the caller is told, and the thread that
/// still waits for the folder sees `stop` and leaves it.
pub(super) async fn in_time<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce(&AtomicBool) -> Result<T> + Send + 'static,
) -> Result<T> {
    let stop = Arc::new(AtomicBool::new(false));
    let seen = stop.clone();
    let working = tauri::async_runtime::spawn_blocking(move || work(&seen));
    match tokio::time::timeout(limit, working).await {
        Ok(done) => done.unwrap_or_else(|e| refuse("folder_unreadable", format!("The work on the folder stopped: {e}"))),
        Err(_) => {
            stop.store(true, Ordering::Relaxed);
            refuse("folder_timeout", format!("The folder did not answer within {} s.", limit.as_secs()))
        }
    }
}

#[tauri::command]
pub async fn brand_get<R: Runtime>(app: AppHandle<R>) -> Result<Brand> {
    run_upload(&app, |bank| bank.brand()).await
}

#[tauri::command]
pub async fn brand_set<R: Runtime>(app: AppHandle<R>, data: Value, note: Option<String>) -> Result<Brand> {
    run_upload(&app, move |bank| bank.set_brand(data, &note.unwrap_or_default(), "operator")).await
}

#[tauri::command]
pub async fn brand_versions<R: Runtime>(app: AppHandle<R>) -> Result<Vec<GraphicVersion>> {
    run_upload(&app, |bank| bank.brand_versions()).await
}

#[tauri::command]
pub async fn brand_restore<R: Runtime>(app: AppHandle<R>, version: i64) -> Result<Brand> {
    run_upload(&app, move |bank| bank.restore_brand(version, "operator")).await
}

/// Every logo in the folder becomes an official picture of the bank, for good.
#[tauri::command]
pub async fn brand_import<R: Runtime>(app: AppHandle<R>, folder: PathBuf) -> Result<BrandImported> {
    let kit = in_time(FOLDER_LIMIT, move |stop| read_kit(&folder, stop)).await?;
    run_upload(&app, move |bank| bank.import_kit(&kit, "operator")).await
}

/// Answers with the number of logos that it wrote.
#[tauri::command]
pub async fn brand_export<R: Runtime>(app: AppHandle<R>, folder: PathBuf) -> Result<usize> {
    let (brand, pictures) = run_upload(&app, |bank| bank.whole_kit()).await?;
    in_time(FOLDER_LIMIT, move |stop| write_kit(&folder, &brand, &pictures, stop).map(|_| pictures.len())).await
}

#[tauri::command]
pub async fn brand_logo_remove<R: Runtime>(app: AppHandle<R>, sha256: String) -> Result<Brand> {
    run_upload(&app, move |bank| bank.remove_brand_logo(&sha256)).await
}
