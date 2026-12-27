//! The pictures, names and colours here are made up.

use super::assets::{sha256, Asset};
use super::bank::{Bank, BankError, MetaPatch, BUSY_TIMEOUT, SCHEMA_VERSION};
use super::brand::{in_time, read_kit, write_kit, Brand, BrandImported, FONT_FAMILIES, MAX_LOGOS};
use super::tests::{copy_database, hold, title, Home};
use super::upload::{import_base64, Refusal};
use super::upload_tests::{png, svg};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Desk {
    home: Home,
    bank: Bank,
}

impl Desk {
    fn new() -> Self {
        let home = Home::new();
        let bank = home.bank();
        Self { home, bank }
    }
    fn at(&self, folder: &str) -> PathBuf {
        self.home.0.join(folder)
    }
    /// A folder with these files in `logos/` and this `kit.json`.
    fn kit(&self, folder: &str, json: &Value, files: &[(&str, &[u8])]) -> PathBuf {
        let at = self.at(folder);
        fs::create_dir_all(at.join("logos")).unwrap();
        fs::write(at.join("kit.json"), json.to_string()).unwrap();
        for (name, bytes) in files {
            fs::write(at.join("logos").join(name), bytes).unwrap();
        }
        at
    }
    fn import(&self, folder: &Path) -> Result<BrandImported, Refusal> {
        self.bank.import_kit(&read_kit(folder, &AtomicBool::new(false))?, "operator")
    }
    fn code(&self, folder: &Path) -> &'static str {
        self.import(folder).map(|_| "accepted").unwrap_or_else(|why| why.code)
    }
    fn export(&self, folder: &Path) -> Result<(), Refusal> {
        let (brand, pictures) = self.bank.whole_kit()?;
        write_kit(folder, &brand, &pictures, &AtomicBool::new(false))
    }
    fn brand(&self) -> Brand {
        self.bank.brand().unwrap()
    }
    fn count(&self, table: &str) -> i64 {
        self.bank.with(|conn| Ok(conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?)).unwrap()
    }
    fn assert_no_rows(&self, why: &str) {
        assert_eq!([self.count("asset"), self.count("brand_logo"), self.count("brand_version")], [0; 3], "{why}");
    }
    /// No row and no file is left of an import.
    fn assert_untouched(&self, why: &str) {
        self.assert_no_rows(why);
        assert_eq!(files_in(&self.home.folder().join("assets")), Vec::<PathBuf>::new(), "{why}");
    }
}

fn files_in(folder: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.path().is_dir() {
            files.extend(files_in(&entry.path()));
        } else {
            files.push(entry.path());
        }
    }
    files.sort();
    files
}

fn code<T: std::fmt::Debug>(result: Result<T, Refusal>) -> &'static str {
    result.unwrap_err().code
}

fn full_kit() -> Value {
    json!({
        "logos": [
            { "file": "Σήμα 1.png", "name": "Main", "medium": "tv", "note": "On dark", "background": "dark", "min_px": 120 },
            { "file": "mark.svg" }
        ],
        "colors": [{ "name": "Test red", "value": "#C81E3C" }],
        "fonts": [{ "family": "Inter", "role": "titles" }],
        "positions": { "action_pct": 4, "title_pct": 6.125, "crawl_pct": 7.5 }
    })
}

/// A desk whose bank has `full_kit`.
fn with_full_kit() -> (Desk, PathBuf) {
    let desk = Desk::new();
    let folder = desk.kit("kit", &full_kit(), &[("Σήμα 1.png", &png(20, 20, 0)), ("mark.svg", svg("<g/>").as_bytes())]);
    desk.import(&folder).unwrap();
    (desk, folder)
}

// --- the data -----------------------------------------------------------------

#[test]
fn an_empty_kit_has_the_safe_areas_of_the_ebu_and_nothing_else() {
    let desk = Desk::new();
    let brand = serde_json::to_value(desk.brand()).unwrap();
    assert_eq!(brand, json!({ "version": 0, "data": { "colors": [], "fonts": [], "positions": { "action_pct": 3.5, "title_pct": 5.0 } }, "logos": [] }));
    assert!(desk.bank.brand_versions().unwrap().is_empty());
}

#[test]
fn a_version_is_added_for_a_change_and_never_changes() {
    let desk = Desk::new();
    let red = json!({ "colors": [{ "name": "a", "value": "#FF0000" }] });
    let blue = json!({ "colors": [{ "name": "a", "value": "#0000ff" }] });
    assert_eq!(desk.bank.set_brand(red.clone(), "first", "operator").unwrap().version, 1);
    assert_eq!(desk.bank.set_brand(red, "", "operator").unwrap().version, 1, "nothing changed");
    assert_eq!(desk.bank.set_brand(blue, "", "studio").unwrap().data.colors[0].value, "#0000ff");

    let restored = desk.bank.restore_brand(1, "operator").unwrap();
    assert_eq!((restored.version, restored.data.colors[0].value.as_str()), (3, "#ff0000"));
    let versions = desk.bank.brand_versions().unwrap();
    assert_eq!(versions.iter().map(|v| (v.version, v.created_by.as_str())).collect::<Vec<_>>(), [(3, "operator"), (2, "studio"), (1, "operator")]);
    assert_eq!(versions[2].note, "first");
    assert_eq!(code(desk.bank.restore_brand(9, "operator")), "brand_version_unknown");

    for sql in ["UPDATE brand_version SET note = 'x'", "DELETE FROM brand_version"] {
        let done = desk.bank.with(|conn| Ok(conn.execute(sql, [])?));
        assert!(done.unwrap_err().to_string().contains("version"), "{sql}");
    }
    assert!(desk.bank.set_brand(json!({}), "", "stranger").is_err());
}

#[test]
fn the_data_has_limits() {
    let desk = Desk::new();
    let refused = |data: Value| assert_eq!(code(desk.bank.set_brand(data.clone(), "", "operator")), "brand_data", "{data}");
    for value in ["red", "#fff", "ff0000", "#ff00000", "#gg0000", "#ff0000;", ""] {
        refused(json!({ "colors": [{ "name": "a", "value": value }] }));
    }
    let color = |n: usize| json!({ "name": format!("c{n}"), "value": "#000000" });
    let font = json!({ "family": "Inter", "role": "text" });
    refused(json!({ "colors": (0..65).map(color).collect::<Vec<_>>() }));
    refused(json!({ "colors": [{ "name": " ", "value": "#000000" }] }));
    refused(json!({ "colors": [{ "name": "ω".repeat(61), "value": "#000000" }] }));
    refused(json!({ "fonts": vec![font.clone(); 21] }));
    refused(json!({ "fonts": [{ "family": "Arial", "role": "text" }] }));
    refused(json!({ "fonts": [{ "family": "Inter", "role": "" }] }));
    refused(json!({ "positions": { "action_pct": 51 } }));
    refused(json!({ "positions": { "title_pct": -1 } }));
    refused(json!({ "positions": { "left": 5 } }));
    refused(json!({ "positions": { "bug_pct": "5" } }));
    refused(json!({ "colours": [] }));
    refused(json!({ "apiKey": "x" }));
    refused(Value::Null);
    refused(json!([]));
    assert_eq!(code(desk.bank.set_brand(json!({}), &"x".repeat(501), "operator")), "brand_data");
    assert_eq!(desk.brand().version, 0);

    let most = json!({ "colors": (0..64).map(color).collect::<Vec<_>>(), "fonts": vec![font; 20] });
    assert_eq!(desk.bank.set_brand(most, "", "operator").unwrap().version, 1);
}

#[test]
fn the_fonts_are_those_that_the_graphics_pages_have() {
    let css = fs::read_to_string(repo().join("templates-src/advisory/css/fonts.css")).unwrap();
    let mut families: Vec<_> = css.split("font-family: '").skip(1).map(|rest| rest.split('\'').next().unwrap()).collect();
    families.sort();
    families.dedup();
    assert_eq!(families, FONT_FAMILIES);
}

// --- import -------------------------------------------------------------------

#[test]
fn a_drawing_with_a_plain_doctype_is_the_same_logo_as_without() {
    let desk = Desk::new();
    let drawing = svg("<g/>");
    let kit = json!({ "logos": [{ "file": "a.svg" }, { "file": "b.svg" }] });
    let typed = format!(r#"<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">{drawing}"#);
    desk.import(&desk.kit("kit", &kit, &[("a.svg", typed.as_bytes()), ("b.svg", drawing.as_bytes())])).unwrap();
    let logos = desk.brand().logos;
    assert_eq!(logos.len(), 1);
    assert_eq!(desk.bank.read_asset(&logos[0].asset.sha256).unwrap(), drawing.as_bytes());
}

#[test]
fn a_kit_is_imported_whole_and_a_second_time_changes_nothing() {
    let (desk, folder) = with_full_kit();
    let brand = desk.brand();
    let first = &brand.logos[0];
    assert_eq!((first.name.as_str(), first.medium.as_str(), first.note.as_str()), ("Main", "tv", "On dark"));
    assert_eq!((first.background.as_str(), first.min_px, first.asset.source.as_str()), ("dark", 120, "Σήμα 1.png"));
    let second = &brand.logos[1];
    assert_eq!((second.name.as_str(), second.background.as_str(), second.asset.mime.as_str()), ("mark", "any", "image/svg+xml"));
    assert!(brand.logos.iter().all(|logo| logo.asset.official));
    assert_eq!((brand.version, brand.data.colors[0].value.as_str()), (1, "#c81e3c"));
    assert_eq!(serde_json::to_value(&brand.data.positions).unwrap(), json!({ "action_pct": 4.0, "title_pct": 6.13, "crawl_pct": 7.5 }));

    assert_eq!(desk.import(&folder).unwrap().brand, brand);
    assert_eq!([desk.count("asset"), desk.count("brand_logo"), desk.count("brand_version")], [2, 2, 1]);
}

#[test]
fn a_folder_of_pictures_is_a_kit_without_words() {
    let desk = Desk::new();
    let folder = desk.at("pictures");
    fs::create_dir_all(&folder).unwrap();
    assert_eq!(desk.code(&folder), "kit_empty");
    fs::write(folder.join("Thumbs.db"), b"x").unwrap();
    fs::write(folder.join("b.svg"), svg("<g/>")).unwrap();
    fs::write(folder.join("a b.v2.png"), png(20, 20, 255)).unwrap();
    fs::write(folder.join("copy.png"), png(20, 20, 255)).unwrap();
    let done = desk.import(&folder).unwrap();
    assert_eq!(done.brand.logos.iter().map(|logo| logo.name.as_str()).collect::<Vec<_>>(), ["a b.v2", "b"]);
    assert_eq!(done.brand.version, 0, "it says nothing about colours");
    assert_eq!(done.imported.iter().map(|one| one.warnings.clone()).collect::<Vec<_>>(), [vec!["no_alpha"], vec![]]);

    // What the station wrote about a logo stays.
    let words = desk.kit("words", &json!({ "logos": [{ "file": "x.svg", "name": "Named", "min_px": 50 }] }), &[("x.svg", svg("<g/>").as_bytes())]);
    desk.import(&words).unwrap();
    let after = desk.import(&folder).unwrap().brand;
    assert_eq!((after.logos[1].name.as_str(), after.logos[1].min_px), ("Named", 50));

    for (name, bytes, why) in [("notes.txt", b"notes".as_slice(), "type_unknown"), ("sub", b"", "file_not_plain")] {
        let path = folder.join(name);
        if bytes.is_empty() { fs::create_dir(&path).unwrap() } else { fs::write(&path, bytes).unwrap() }
        assert_eq!(desk.code(&folder), why);
        if bytes.is_empty() { fs::remove_dir(&path).unwrap() } else { fs::remove_file(&path).unwrap() }
    }
}

#[test]
fn what_a_kit_leaves_out_stays_in_the_bank() {
    let (desk, _) = with_full_kit();
    let only_colors = desk.kit("colors", &json!({ "colors": [] }), &[]);
    let brand = desk.import(&only_colors).unwrap().brand;
    assert_eq!((brand.version, brand.data.colors.len(), brand.data.fonts.len(), brand.logos.len()), (2, 0, 1, 2));
    assert_eq!(brand.data.positions.action_pct, 4.0);
}

#[test]
fn only_plain_names_are_read() {
    let desk = Desk::new();
    fs::write(desk.at("outside.png"), png(20, 20, 0)).unwrap();
    let outside = desk.at("outside.png").to_string_lossy().into_owned();
    let mut names = vec![outside.as_str(), "", ".", "..", "../outside.png", r"..\..\outside.png", "sub/a.png", r"sub\a.png", "/a.png", "C:a.png"];
    names.extend(["a.png:stream", "a.png.", "a.png ", " a.png", "a\n.png", "a*.png", r"\\.\pipe\x"]);
    names.extend(["CON", "con.png", "NUL .png", "Aux.tar.png", "COM1.png", "lpt9", "COM¹.png", "CONOUT$"]);
    for name in names {
        let folder = desk.kit("bad", &json!({ "logos": [{ "file": name }] }), &[("a.png", &png(20, 20, 0))]);
        assert_eq!(desk.code(&folder), "kit_name", "{name:?}");
    }
    desk.assert_untouched("bad names");
    for name in ["console.png", "COM10.png", "nullified.png", "a..b.png", "Λογότυπο (1).png"] {
        let folder = desk.kit("good", &json!({ "logos": [{ "file": name }] }), &[(name, &png(20, 20, 0))]);
        assert_eq!(desk.code(&folder), "accepted", "{name}");
    }
}

#[cfg(windows)]
#[test]
fn a_link_in_the_kit_is_not_followed() {
    let desk = Desk::new();
    let outside = desk.at("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("a.png"), png(20, 20, 0)).unwrap();
    let junction = |link: &Path| {
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(&outside).output().unwrap();
        assert!(made.status.success(), "{made:?}");
    };
    let kit = json!({ "logos": [{ "file": "a.png" }] });

    let folder = desk.kit("linked", &kit, &[]);
    fs::remove_dir(folder.join("logos")).unwrap();
    assert_eq!(desk.code(&folder), "kit_invalid", "no folder");
    junction(&folder.join("logos"));
    assert!(folder.join("logos/a.png").is_file(), "the link works");
    assert_eq!(desk.code(&folder), "kit_invalid");
    // Nor does an export write through it.
    fs::remove_file(folder.join("kit.json")).unwrap();
    assert_eq!(code(desk.export(&folder)), "folder_not_ours");

    let folder = desk.kit("inside", &kit, &[]);
    junction(&folder.join("logos").join("a.png"));
    assert_eq!(desk.code(&folder), "file_not_plain");

    let folder = desk.at("plain");
    fs::create_dir_all(&folder).unwrap();
    junction(&folder.join("a.png"));
    assert_eq!(desk.code(&folder), "file_not_plain");
    // Links to files need a right that not every PC gives.
    fs::remove_dir(folder.join("a.png")).unwrap();
    if std::os::windows::fs::symlink_file(outside.join("a.png"), folder.join("a.png")).is_ok() {
        assert_eq!(desk.code(&folder), "file_not_plain");
    }
    desk.assert_untouched("links");
    assert_eq!(files_in(&outside).len(), 1);
}

#[test]
fn too_many_and_too_large_are_refused_before_they_are_read() {
    let desk = Desk::new();
    let entries = |n: usize| json!({ "logos": (0..n).map(|_| json!({ "file": "a.png" })).collect::<Vec<_>>() });
    let picture = png(20, 20, 0);
    assert_eq!(desk.code(&desk.kit("many", &entries(MAX_LOGOS + 1), &[("a.png", &picture)])), "kit_too_many");

    // Without its bytes, so that a file that is read at all would be `type_unknown`.
    let sparse = |path: PathBuf, len: u64| fs::File::create(path).unwrap().set_len(len).unwrap();
    let folder = desk.kit("large", &json!({ "logos": [{ "file": "a.png" }] }), &[]);
    sparse(folder.join("logos/a.png"), 10 * 1024 * 1024 + 1);
    assert_eq!(desk.code(&folder), "file_too_large");

    let folder = desk.kit("sum", &entries(11), &[]);
    sparse(folder.join("logos/a.png"), 10 * 1024 * 1024);
    assert_eq!(desk.code(&folder), "kit_too_large");

    let folder = desk.kit("words", &json!({ "note": "x".repeat(600 * 1024) }), &[]);
    assert_eq!(desk.code(&folder), "kit_too_large");

    let folder = desk.at("files");
    fs::create_dir_all(&folder).unwrap();
    for n in 0..=MAX_LOGOS {
        fs::write(folder.join(format!("{n}.png")), b"x").unwrap();
    }
    assert_eq!(desk.code(&folder), "kit_too_many");
    desk.assert_untouched("limits");
}

#[test]
fn many_imports_do_not_make_a_kit_that_cannot_travel() {
    let desk = Desk::new();
    let folder = |name: &str, from: u32, to: u32| {
        let folder = desk.at(name);
        fs::create_dir_all(&folder).unwrap();
        for n in from..to {
            fs::write(folder.join(format!("{n}.png")), png(20 + n, 20, 0)).unwrap();
        }
        folder
    };
    let most = MAX_LOGOS as u32;
    desk.import(&folder("first", 0, most)).unwrap();
    let files = files_in(&desk.home.folder().join("assets"));
    let one_more = folder("second", most, most + 1);
    assert_eq!(desk.code(&one_more), "kit_too_many");
    assert_eq!((desk.count("asset"), desk.brand().logos.len()), (i64::from(most), MAX_LOGOS));
    // A failed import deletes nothing: another Aether may be recording the same picture.
    let after = files_in(&desk.home.folder().join("assets"));
    assert!(files.iter().all(|file| after.contains(file)));
    assert_eq!(after.len(), files.len() + 1);

    desk.bank.remove_brand_logo(&desk.brand().logos[0].asset.sha256).unwrap();
    assert_eq!(desk.code(&one_more), "accepted");
}

#[test]
fn one_bad_part_stops_the_whole_import_and_leaves_nothing() {
    let good = png(20, 20, 0);
    let cut = &good[..good.len() / 2];
    let script = svg("<script/>");
    for (bad, why) in [(cut, "image_broken"), (script.as_bytes(), "svg_element"), (b"GIF89a", "type_unknown"), (b"", "type_unknown")] {
        let desk = Desk::new();
        let kit = json!({ "logos": [{ "file": "good.png" }, { "file": "bad.png" }], "colors": [{ "name": "a", "value": "#000000" }] });
        let folder = desk.kit("kit", &kit, &[("good.png", &good), ("bad.png", bad)]);
        let refused = desk.import(&folder).unwrap_err();
        assert_eq!(refused.code, why);
        assert!(refused.detail.contains("bad.png"), "{}", refused.detail);
        desk.assert_untouched(why);
    }

    let desk = Desk::new();
    let logo = json!([{ "file": "good.png" }]);
    for (kit, why) in [
        (json!({ "logos": [{ "file": "good.png" }, { "file": "missing.png" }] }), "file_unreadable"),
        (json!({ "logos": logo, "fonts": [{ "family": "Arial", "role": "x" }] }), "brand_data"),
        (json!({ "logos": [{ "file": "good.png", "background": "blue" }] }), "kit_invalid"),
        (json!({ "logos": [{ "file": "good.png", "min_px": 5000 }] }), "brand_data"),
        (json!({ "logos": [{ "file": "good.png", "note": "x".repeat(501) }] }), "brand_data"),
        (json!({ "logos": logo, "colours": [] }), "kit_invalid"),
        (json!({ "logos": logo, "format": 2, "sounds": [] }), "kit_newer"),
        (json!([]), "kit_invalid"),
    ] {
        assert_eq!(desk.code(&desk.kit("kit", &kit, &[("good.png", &good)])), why, "{kit}");
        desk.assert_untouched(why);
    }
}

#[test]
fn a_bank_that_fails_in_the_middle_of_an_import_keeps_nothing_of_it() {
    let desk = Desk::new();
    let folder = desk.kit("kit", &full_kit(), &[("Σήμα 1.png", &png(20, 20, 0)), ("mark.svg", svg("<g/>").as_bytes())]);
    desk.bank.status();
    let holder = hold(&desk.home);
    assert_eq!(desk.code(&folder), "bank_unavailable");
    drop(holder);
    desk.assert_no_rows("locked");

    // The last thing that an import writes.
    let spoil = "CREATE TRIGGER spoil BEFORE INSERT ON brand_version BEGIN SELECT RAISE(ABORT, 'no'); END;";
    desk.bank.with(|conn| Ok(conn.execute_batch(spoil)?)).unwrap();
    assert_eq!(desk.code(&folder), "bank_unavailable");
    desk.assert_no_rows("late failure");
    desk.bank.with(|conn| Ok(conn.execute_batch("DROP TRIGGER spoil")?)).unwrap();
    assert_eq!(desk.code(&folder), "accepted");
}

#[test]
fn a_removed_logo_stays_in_the_bank_and_an_import_brings_it_back() {
    let (desk, folder) = with_full_kit();
    let asset = desk.brand().logos[0].asset.clone();
    assert_eq!(desk.bank.remove_brand_logo(&asset.sha256).unwrap().logos.len(), 1);
    assert_eq!(desk.bank.remove_brand_logo(&asset.sha256).unwrap().logos.len(), 1);
    assert_eq!(code(desk.bank.remove_brand_logo("0")), "logo_unknown");
    assert_eq!(desk.bank.asset(&asset.sha256).unwrap().unwrap(), asset);
    assert_eq!(desk.bank.read_asset(&asset.sha256).unwrap(), png(20, 20, 0));
    assert_eq!(desk.count("brand_logo"), 2);
    assert_eq!(desk.import(&folder).unwrap().brand.logos[0].asset, asset);
}

// --- export -------------------------------------------------------------------

#[test]
fn an_export_is_a_kit_that_gives_the_same_brand() {
    let (desk, _) = with_full_kit();
    // Two logos that came with the same name, and one whose name another PC could not write.
    for (folder, bytes, name) in [("other", png(30, 20, 0), "σήμα 1.PNG"), ("odd", png(40, 20, 0), "odd.png")] {
        let folder = desk.kit(folder, &json!({ "logos": [{ "file": name }] }), &[(name, &bytes)]);
        desk.import(&folder).unwrap();
    }
    let there = desk.at("export");
    desk.export(&there).unwrap();
    assert_eq!(files_in(&there).len(), 5);

    let other = Desk::new();
    let taken = other.import(&there).unwrap().brand;
    let (brand, pictures) = desk.bank.whole_kit().unwrap();
    assert_eq!(taken.data, brand.data);
    for (taken, logo) in taken.logos.iter().zip(&brand.logos) {
        // Only the name of the file may be another.
        let asset = Asset { source: logo.asset.source.clone(), ..taken.asset.clone() };
        assert_eq!(super::brand::BrandLogo { asset, ..taken.clone() }, *logo);
    }
    assert_eq!(other.bank.whole_kit().unwrap().1, pictures);

    let empty = Desk::new();
    empty.export(&empty.at("export")).unwrap();
    assert_eq!(empty.import(&empty.at("export")).unwrap().brand, Desk::new().brand());
}

#[test]
fn an_export_replaces_only_the_kit_json_of_an_earlier_one() {
    let (desk, kit) = with_full_kit();
    let before = files_in(&kit).iter().map(|file| fs::read(file).unwrap()).collect::<Vec<_>>();
    assert_eq!(code(desk.export(&kit)), "folder_not_ours", "a kit written by hand");
    assert_eq!(files_in(&kit).iter().map(|file| fs::read(file).unwrap()).collect::<Vec<_>>(), before);

    let there = desk.at("export");
    fs::create_dir_all(there.join("logos")).unwrap();
    fs::write(there.join("logos/mark.svg"), b"of somebody else").unwrap();
    desk.export(&there).unwrap();
    let files = files_in(&there);
    desk.export(&there).unwrap();
    assert_eq!(files_in(&there), files, "the same again");
    desk.bank.set_brand(json!({}), "", "operator").unwrap();
    desk.export(&there).unwrap();
    assert_eq!(fs::read(there.join("logos/mark.svg")).unwrap(), b"of somebody else");
    let taken = Desk::new().import(&there).unwrap().brand;
    assert_eq!((taken.logos.len(), taken.data), (2, desk.brand().data));

    // Somebody changed the export by hand.
    let json = fs::read_to_string(there.join("kit.json")).unwrap().replace("\"Main\"", "\"Mine\"");
    fs::write(there.join("kit.json"), &json).unwrap();
    assert_eq!(code(desk.export(&there)), "folder_not_ours");
    assert_eq!(fs::read_to_string(there.join("kit.json")).unwrap(), json);
    assert_eq!(desk.import(&there).unwrap().brand.logos[0].name, "Mine", "it is still a kit");
}

// --- the folder that does not answer --------------------------------------------

#[tokio::test]
async fn a_folder_that_does_not_answer_is_left_and_nothing_more_is_written() {
    let (desk, _) = with_full_kit();
    let there = desk.at("late");
    let (brand, pictures) = desk.bank.whole_kit().unwrap();
    let (go, wait) = mpsc::channel::<()>();
    let (said, heard) = mpsc::channel();
    let folder = there.clone();
    let from = Instant::now();
    let answer = in_time(Duration::from_millis(100), move |stop| {
        wait.recv().unwrap();
        let done = write_kit(&folder, &brand, &pictures, stop);
        said.send(done.unwrap_err().code).unwrap();
        Ok(())
    })
    .await;
    assert_eq!(code(answer), "folder_timeout");
    assert!(from.elapsed() < Duration::from_secs(5));
    // The stick answers after all.
    go.send(()).unwrap();
    assert_eq!(heard.recv_timeout(Duration::from_secs(20)).unwrap(), "folder_timeout");
    assert!(files_in(&there).is_empty());

    assert_eq!(in_time(Duration::from_secs(20), |stop| Ok(stop.load(Ordering::Relaxed))).await, Ok(false));
}

#[test]
fn a_folder_that_is_not_there_is_said() {
    let desk = Desk::new();
    fs::write(desk.at("file"), b"x").unwrap();
    for folder in [desk.at("missing"), desk.at("file"), "kit".into(), "".into(), r"\\.\pipe\aether-no-such-pipe".into()] {
        assert_eq!(desk.code(&folder), "folder_unreadable", "{folder:?}");
    }
    assert!(desk.export(Path::new("kit")).is_err());
    assert_eq!(code(desk.export(&desk.at("file"))), "folder_unwritable");
    assert_eq!(fs::read(desk.at("file")).unwrap(), b"x");
}

// --- official pictures ----------------------------------------------------------

#[test]
fn an_official_picture_is_the_same_after_every_writer() {
    let (desk, folder) = with_full_kit();
    let bank = &desk.bank;
    let logos: Vec<_> = desk.brand().logos.into_iter().map(|logo| logo.asset).collect();
    let state = || {
        let rows: Vec<_> = logos.iter().map(|logo| bank.asset(&logo.sha256).unwrap().unwrap()).collect();
        let bytes: Vec<_> = logos.iter().map(|logo| bank.read_asset(&logo.sha256).unwrap()).collect();
        (rows, bytes)
    };
    let before = state();
    let same = |what: &str| assert_eq!(state(), before, "{what}");

    for (logo, bytes) in logos.iter().zip(&before.1) {
        let again = import_base64(bank, "other name.png", &STANDARD.encode(bytes)).unwrap().asset;
        assert_eq!(&again, logo);
        same("an upload that is not official");

        for writer in ["operator", "studio", "mcp", "ai"] {
            let mut graphic = title(None, writer);
            graphic.thumb_asset = Some(logo.sha256.clone());
            let id = bank.save(&graphic, writer).unwrap().id;
            graphic.id = Some(id.clone());
            graphic.style = json!({ "customLogoImage": format!("assets/{}.png", logo.sha256) });
            bank.save(&graphic, writer).unwrap();
            bank.restore(&id, 1).unwrap();
            bank.duplicate(&id).unwrap();
            bank.update_meta(&id, &MetaPatch { name: Some("x".into()), ..Default::default() }).unwrap();
            bank.delete(&id).unwrap();
            bank.undelete(&id).unwrap();
            bank.set_brand(json!({ "colors": [{ "name": writer, "value": "#000000" }] }), "", writer).unwrap();
            same(writer);
        }
    }
    let look = json!({ "id": "mine", "customLogoImage": format!("assets/{}.png", logos[0].sha256) });
    bank.import_presets(std::slice::from_ref(&look)).unwrap();
    bank.save_preset(&look).unwrap();
    bank.look_saved(None, &look).unwrap();
    same("a look");
    bank.remove_brand_logo(&logos[0].sha256).unwrap();
    desk.import(&folder).unwrap();
    same("the kit");
}

#[test]
fn a_change_of_an_official_picture_is_refused_with_its_code() {
    let (desk, _) = with_full_kit();
    let loose = import_base64(&desk.bank, "loose.png", &STANDARD.encode(png(50, 20, 0))).unwrap().asset;
    for change in ["mime = 'x'", "width = 1", "height = 1", "has_alpha = 0", "source = 'x'", "official = 0", "bytes_path = 'x'", "sha256 = 'x'"] {
        assert_locked(desk.bank.with(|conn| Ok(conn.execute(&format!("UPDATE asset SET {change} WHERE official = 1"), [])?)));
    }
    assert_locked(desk.bank.with(|conn| Ok(conn.execute("DELETE FROM asset WHERE official = 1", [])?)));
    // The same through what every writer uses to store pictures.
    let late = desk.bank.put_assets(&[], |tx, _| Ok(tx.execute("UPDATE asset SET width = 1", [])?));
    assert_locked(late);
    assert_eq!(desk.bank.with(|conn| Ok(conn.execute("DELETE FROM asset WHERE sha256 = ?1", [&loose.sha256])?)).unwrap(), 1);
}

fn assert_locked(done: Result<usize, BankError>) {
    let why = done.unwrap_err();
    // The commands that answer with a text start it with the code.
    assert!(why.to_string().starts_with("official_locked: "), "{why}");
    assert_eq!(Refusal::from(why).code, "official_locked");
}

/// A new place that writes pictures has to go through `put_assets`, or be covered here too.
#[test]
fn the_rows_of_pictures_are_written_in_one_place() {
    let writes = regex::Regex::new(r"(?i)\b(insert(\s+or\s+\w+)?\s+into|replace\s+into|update(\s+or\s+\w+)?|delete\s+from)\s+asset\b").unwrap();
    let mut found = Vec::new();
    for file in files_in(&repo().join("src-tauri/src")) {
        let name = file.file_name().unwrap().to_string_lossy().into_owned();
        if !name.ends_with("tests.rs") && writes.is_match(&fs::read_to_string(&file).unwrap()) {
            found.push(name);
        }
    }
    assert_eq!(found, ["assets.rs"]);
}

// --- the file of the bank ---------------------------------------------------------

/// Takes the Brand Kit out, which leaves the bank that schema 1 made.
fn make_old(home: &Home) {
    let old = Connection::open(home.db()).unwrap();
    old.execute_batch("DROP TABLE brand_logo; DROP TABLE brand_version; PRAGMA user_version = 1;").unwrap();
}

#[test]
fn an_older_bank_is_upgraded_with_all_it_has() {
    let home = Home::new();
    let (id, sha) = {
        let bank = home.bank();
        let id = bank.save(&title(None, "one"), "operator").unwrap().id;
        bank.save(&title(Some(&id), "two"), "mcp").unwrap();
        let asset = import_base64(&bank, "a.png", &STANDARD.encode(png(20, 20, 0))).unwrap().asset;
        (id, asset.sha256)
    };
    make_old(&home);

    // A power cut in the middle of the upgrade leaves the old bank.
    let kept = Home::new();
    let mut upgrading = Connection::open(home.db()).unwrap();
    let half = upgrading.transaction().unwrap();
    half.execute_batch("CREATE TABLE brand_logo(a); PRAGMA user_version = 2;").unwrap();
    copy_database(&home.folder(), &kept.folder());
    drop(half);
    drop(upgrading);

    for home in [&home, &kept] {
        let bank = home.bank();
        let status = bank.status();
        assert_eq!((status.state, status.graphics, status.broken_copies.len(), status.error), ("ok", 1, 0, None));
        assert_eq!(bank.versions(&id).unwrap().len(), 2);
        assert_eq!(bank.get(&id, Some(1)).unwrap().data["text"], "one");
        assert!(bank.asset(&sha).unwrap().is_some());
        assert_eq!(bank.brand().unwrap().version, 0);
        assert_eq!(bank.set_brand(json!({ "positions": { "title_pct": 6 } }), "", "operator").unwrap().version, 1);
        // Once: another opening finds it done.
        assert_eq!(home.bank().brand().unwrap().version, 1);
        let version = bank.with(|conn| Ok(conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }
}

/// Asks again as Aether does with the next use. A slow disk can hold the others longer than an
/// opening waits, but nobody may be refused before that.
fn in_the_end<T>(ask: impl Fn() -> std::result::Result<T, Refusal>) -> T {
    let start = Instant::now();
    loop {
        let from = Instant::now();
        match ask() {
            Ok(answer) => return answer,
            Err(refusal) => assert!(
                refusal.detail.ends_with("database is locked") && from.elapsed() >= BUSY_TIMEOUT.mul_f32(0.9) && start.elapsed() < BUSY_TIMEOUT * 20,
                "{refusal:?} after {:?}",
                from.elapsed()
            ),
        }
    }
}

#[test]
fn several_upgrades_at_once_are_one() {
    for round in 0..20 {
        let home = Home::new();
        let id = home.bank().save(&title(None, "one"), "operator").unwrap().id;
        make_old(&home);
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let bank = home.bank();
                    start.wait();
                    assert_eq!(in_the_end(|| bank.brand()).version, 0, "round {round}");
                    assert_eq!(in_the_end(|| Ok(bank.get(&id, None)?)).data["text"], "one");
                });
            }
        });
        assert!(home.bank().status().broken_copies.is_empty());
    }
}

#[test]
fn a_bank_that_cannot_be_opened_is_an_error_and_no_crash() {
    let blocked = Home::new();
    fs::write(blocked.folder(), b"a file where the folder should be").unwrap();
    let newer = Home::new();
    newer.bank().status();
    Connection::open(newer.db()).unwrap().execute_batch(&format!("PRAGMA user_version = {}", SCHEMA_VERSION + 1)).unwrap();

    for home in [blocked, newer] {
        let bank = home.bank();
        let desk = Desk { home, bank };
        let folder = desk.kit("kit", &full_kit(), &[("Σήμα 1.png", &png(20, 20, 0)), ("mark.svg", svg("<g/>").as_bytes())]);
        for code in [
            code(desk.bank.brand()),
            code(desk.bank.brand_versions()),
            code(desk.bank.set_brand(json!({}), "", "operator")),
            code(desk.bank.restore_brand(1, "operator")),
            code(desk.bank.remove_brand_logo(&sha256(b"x"))),
            desk.code(&folder),
            code(desk.export(&desk.at("export"))),
        ] {
            assert_eq!(code, "bank_unavailable");
        }
        assert!(!desk.at("export").exists());
        assert!(!desk.home.folder().join("assets").exists());
    }
}

// --- the repo -------------------------------------------------------------------

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

/// The repo is public. The logos of a station belong in its bank.
#[test]
fn the_repo_has_no_picture_outside_the_folders_that_had_them() {
    const FOLDERS: [&str; 5] = ["logos", "public", "public/logos", "src-tauri/icons", "src/assets"];
    const PICTURES: [&str; 12] = ["png", "jpg", "jpeg", "webp", "svg", "gif", "ico", "icns", "bmp", "avif", "tif", "tiff"];
    // Also what is not committed yet, but not what git ignores.
    let listed = std::process::Command::new("git")
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .current_dir(repo())
        .output()
        .unwrap();
    assert!(listed.status.success(), "{listed:?}");
    let listed = String::from_utf8(listed.stdout).unwrap();
    let pictures: Vec<&str> = listed
        .split('\0')
        .filter(|file| file.rsplit_once('.').is_some_and(|(_, end)| PICTURES.contains(&end.to_lowercase().as_str())))
        .collect();
    assert!(pictures.len() > 10, "{pictures:?}");
    let outside: Vec<_> = pictures.iter().filter(|file| !FOLDERS.contains(&file.rsplit_once('/').map_or("", |(folder, _)| folder))).collect();
    assert!(outside.is_empty(), "{outside:?}");
}
