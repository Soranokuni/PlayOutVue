//! What a program outside Aether may do with the bank: the graphics of the bar, and pictures.
//!
//! Every change is a new version, made on top of the version that the program has read. A graphic
//! that is locked or that sits on a shortcut of the keyboard is read only: an operator who presses
//! that key has not looked at it again. The look on air, the logo and the Brand Kit are never
//! written from here.

use super::bank::{refuse, Bank, Graphic, GraphicContent, Result, SaveGraphic};
use super::upload::{self, Imported, Refusal};
use crate::caspar_layers::CasparLayer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const BY: &str = "mcp";
/// Kinds that a program can make. The page draws the others of the corner layer the same way.
pub const KINDS: [&str; 4] = ["lower_third", "next_up", "breaking", "overlay"];
pub const TEMPLATE: &str = "playout/overlay";
pub const MAX_TEXT_CHARS: usize = 300;
/// Pictures that programs may leave in the bank, at 10 MB each: a disk must not fill up unseen.
const MAX_PICTURES: i64 = 300;
/// The same for the list that the operator looks through.
const MAX_GRAPHICS: i64 = 500;
const PICTURE_SOURCE: &str = "MCP: ";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewGraphic {
    kind: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    subtitle: String,
    #[serde(default)]
    color: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    folder: String,
    #[serde(default)]
    note: String,
}

/// What is left out stays as it is.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    id: String,
    /// The version that the program has read.
    version: i64,
    title: Option<String>,
    subtitle: Option<String>,
    color: Option<String>,
    name: Option<String>,
    folder: Option<String>,
    /// Goes with a name or a folder: those have no versions.
    #[serde(rename = "updatedAt")]
    updated_at: Option<i64>,
    #[serde(default)]
    note: String,
}

/// A graphic as a program sees it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Seen {
    pub id: String,
    pub version: i64,
    pub kind: String,
    pub name: String,
    pub folder: String,
    pub tags: Vec<String>,
    pub updated_at: i64,
    /// Why it cannot be changed from here. A copy of it can.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Value>,
}

impl From<&Graphic> for Seen {
    fn from(graphic: &Graphic) -> Self {
        Self {
            id: graphic.id.clone(),
            version: graphic.current_version,
            kind: graphic.kind.clone(),
            name: graphic.name.clone(),
            folder: graphic.folder.clone(),
            tags: graphic.tags.clone(),
            updated_at: graphic.updated_at,
            read_only: read_only(graphic),
            content: None,
        }
    }
}

fn is_of_the_bar(graphic: &Graphic) -> bool {
    CasparLayer::of_graphic(&graphic.kind).is_some() && graphic.template_id == TEMPLATE
}

fn read_only(graphic: &Graphic) -> Option<&'static str> {
    if !is_of_the_bar(graphic) {
        Some("It belongs to the look of the station, which is made in CG Studio.")
    } else if graphic.locked {
        Some("The station has locked it.")
    } else if graphic.favorite.is_some() {
        Some("It is on a shortcut key of the operator.")
    } else {
        None
    }
}

fn check_change(graphic: &Graphic) -> Result<()> {
    match read_only(graphic) {
        Some(why) => refuse(format!("{why} Make a copy with duplicate_graphic and change that.")),
        None => Ok(()),
    }
}

/// Signs that are not seen but turn the letters around them, or hide between them: the operator
/// would approve something else than what is read on air.
pub(crate) fn is_hidden(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// As the page shows it: on one line.
pub fn one_line(text: &str) -> String {
    text.replace(is_hidden, "").replace(char::is_control, " ").split_whitespace().collect::<Vec<_>>().join(" ")
}

fn check_text(what: &str, text: &str) -> Result<String> {
    let text = one_line(text);
    if text.chars().count() > MAX_TEXT_CHARS {
        return refuse(format!("The {what} is longer than {MAX_TEXT_CHARS} characters."));
    }
    Ok(text)
}

fn check_color(color: &str) -> Result<String> {
    let is_hex = color.len() == 7 && color.starts_with('#') && color[1..].bytes().all(|b| b.is_ascii_hexdigit());
    if !color.is_empty() && !is_hex {
        return refuse("The colour must be #rrggbb, or empty for the colour of the kind.");
    }
    Ok(color.to_ascii_lowercase())
}

/// Asked right before something is written: whoever wants it may have left, or lost the key.
pub type StillWanted<'a> = &'a dyn Fn() -> Result<()>;

fn content(title: &str, subtitle: &str, color: &str) -> Result<(Value, Value)> {
    let (title, subtitle) = (check_text("title", title)?, check_text("subtitle", subtitle)?);
    if title.is_empty() && subtitle.is_empty() {
        return refuse("The graphic has no text to show.");
    }
    Ok((json!({ "title": title, "subtitle": subtitle }), json!({ "color": check_color(color)? })))
}

impl Bank {
    /// The newest first; the number is how many there are in all.
    pub fn seen_by_client(&self, filter: &super::ListFilter, limit: usize) -> Result<(Vec<Seen>, usize)> {
        let all = self.list(filter)?;
        Ok((all.iter().take(limit).map(Seen::from).collect(), all.len()))
    }

    pub fn content_for_client(&self, id: &str, version: Option<i64>) -> Result<Seen> {
        let GraphicContent { graphic, content, data, style } = self.get(id, version)?;
        let mut seen = Seen::from(&graphic);
        if is_of_the_bar(&graphic) {
            seen.content = Some(json!({
                "version": content.version, "title": data["title"], "subtitle": data["subtitle"], "color": style["color"],
                "savedBy": content.created_by, "note": content.note,
            }));
        }
        Ok(seen)
    }

    fn check_room(&self) -> Result<()> {
        let kept: i64 = self.with(|conn| {
            Ok(conn.query_row("SELECT count(*) FROM graphic WHERE created_by = ?1 AND deleted_at IS NULL", [BY], |r| r.get(0))?)
        })?;
        if kept >= MAX_GRAPHICS {
            return refuse(format!("The bank holds {MAX_GRAPHICS} graphics from here already. Change one of those."));
        }
        Ok(())
    }

    pub fn create_for_client(&self, new: NewGraphic, still_wanted: StillWanted<'_>) -> Result<Graphic> {
        if !KINDS.contains(&new.kind.as_str()) {
            return refuse(format!("The kind must be one of: {}.", KINDS.join(", ")));
        }
        let (data, style) = content(&new.title, &new.subtitle, &new.color)?;
        let own_name = [&data["title"], &data["subtitle"]].iter().find_map(|text| text.as_str().filter(|text| !text.is_empty()));
        let name = match one_line(&new.name) {
            name if name.is_empty() => own_name.unwrap_or_default().chars().take(super::bank::MAX_NAME_CHARS).collect(),
            name => name,
        };
        let graphic = SaveGraphic {
            id: None, kind: new.kind, name, folder: one_line(&new.folder), tags: Vec::new(), template_id: TEMPLATE.into(), data, style,
            note: one_line(&new.note), thumb_asset: None,
        };
        self.check_room()?;
        self.save_if(&graphic, BY, |_| still_wanted())
    }

    pub fn change_for_client(&self, change: Change, still_wanted: StillWanted<'_>) -> Result<Graphic> {
        let GraphicContent { graphic, data, style, .. } = self.get(&change.id, None)?;
        check_change(&graphic)?;
        if (change.name.is_some() || change.folder.is_some()) && change.updated_at != Some(graphic.updated_at) {
            return refuse("A new name or folder needs the updatedAt of the graphic as it is now. Read it again.");
        }
        let or = |new: Option<String>, old: &Value| new.unwrap_or_else(|| old.as_str().unwrap_or_default().into());
        let (new_data, new_style) =
            content(&or(change.title, &data["title"]), &or(change.subtitle, &data["subtitle"]), &or(change.color, &style["color"]))?;
        // What the program does not know about stays.
        let over = |mut old: Value, new: Value| {
            if let (Some(old), Value::Object(new)) = (old.as_object_mut(), new) {
                old.extend(new);
            }
            old
        };
        let next = SaveGraphic {
            id: Some(graphic.id.clone()), kind: graphic.kind.clone(), name: change.name.map_or(graphic.name.clone(), |name| one_line(&name)),
            folder: change.folder.map_or(graphic.folder.clone(), |folder| one_line(&folder)), tags: graphic.tags.clone(),
            template_id: graphic.template_id.clone(), data: over(data, new_data), style: over(style, new_style),
            note: one_line(&change.note), thumb_asset: None,
        };
        self.save_over(&graphic, change.version, &next, still_wanted)
    }

    /// Only if the graphic is still what `read` says, at the version that the program knows.
    pub(super) fn save_over(&self, read: &Graphic, version: i64, next: &SaveGraphic, still_wanted: StillWanted<'_>) -> Result<Graphic> {
        self.save_if(next, BY, |now| {
            if let Some(now) = now {
                check_change(now)?;
                if now.current_version != version || (now.current_version, now.updated_at) != (read.current_version, read.updated_at) {
                    return refuse(format!("The graphic has changed: it is at version {} now. Read it again.", now.current_version));
                }
            }
            still_wanted()
        })
    }

    pub fn copy_for_client(&self, id: &str, still_wanted: StillWanted<'_>) -> Result<Graphic> {
        self.check_room()?;
        self.duplicate_as(id, BY, |from| {
            if !is_of_the_bar(from) {
                return refuse("Only graphics of the bar can be copied from here.");
            }
            still_wanted()
        })
    }

    /// The old content becomes the newest version: whoever read or approved another one sees that
    /// the graphic has changed.
    pub fn restore_for_client(&self, id: &str, version: i64, restore: i64, still_wanted: StillWanted<'_>) -> Result<Graphic> {
        let GraphicContent { graphic, data, style, .. } = self.get(id, Some(restore))?;
        check_change(&graphic)?;
        let next = SaveGraphic {
            id: Some(graphic.id.clone()), kind: graphic.kind.clone(), name: graphic.name.clone(), folder: graphic.folder.clone(),
            tags: graphic.tags.clone(), template_id: graphic.template_id.clone(), data, style,
            note: format!("As in version {restore}."), thumb_asset: None,
        };
        self.save_over(&graphic, version, &next, still_wanted)
    }

    /// The same checks as for a picture that the operator chose. It comes with the request, never
    /// from a path or an address.
    pub fn picture_from_client(&self, name: &str, base64: &str, still_wanted: StillWanted<'_>) -> std::result::Result<Imported, Refusal> {
        let kept: i64 = self.with(|conn| {
            Ok(conn.query_row("SELECT count(*) FROM asset WHERE official = 0 AND source LIKE ?1 || '%'", [PICTURE_SOURCE], |r| r.get(0))?)
        })?;
        if kept >= MAX_PICTURES {
            return upload::refuse("too_many", format!("The bank holds {MAX_PICTURES} pictures from here already."));
        }
        // Only the last part: a name can be a whole path of the PC it came from.
        let name = one_line(name.rsplit(['/', '\\']).next().unwrap_or_default());
        still_wanted()?;
        upload::import_base64(self, &format!("{PICTURE_SOURCE}{name}"), base64)
    }
}

#[cfg(test)]
#[path = "clients_tests.rs"]
mod tests;
