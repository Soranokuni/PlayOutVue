use super::assets::{hex, sha256, AssetMeta};
use super::bank::{same_json, Bank, BankError, ListFilter, MetaPatch, OnAirEntry, SaveGraphic, KINDS};
use super::looks::{graphic_id_of, LOOK_ID};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// A data folder of its own, removed at the end of the test.
pub(super) struct Home(pub(super) PathBuf);

impl Home {
    pub(super) fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("aether_bank_{}_{}", std::process::id(), hex(&rand::random::<[u8; 6]>())));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn look_file(&self) -> PathBuf {
        self.0.join("advisory_default_preset.json")
    }
    pub(super) fn folder(&self) -> PathBuf {
        self.0.join("graphics")
    }
    pub(super) fn db(&self) -> PathBuf {
        self.folder().join("bank.db")
    }
    pub(super) fn bank(&self) -> Bank {
        Bank::new(self.folder(), self.look_file())
    }
    fn write_look(&self, look: &Value) {
        fs::write(self.look_file(), serde_json::to_string_pretty(look).unwrap()).unwrap();
    }
    fn write_db(&self, bytes: &[u8]) {
        fs::create_dir_all(self.folder()).unwrap();
        fs::write(self.db(), bytes).unwrap();
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) fn title(id: Option<&str>, text: &str) -> SaveGraphic {
    SaveGraphic {
        id: id.map(str::to_string),
        kind: "lower_third".into(),
        name: "Title".into(),
        folder: String::new(),
        tags: vec![],
        template_id: "title".into(),
        data: json!({ "text": text }),
        style: json!({ "color": "#112233" }),
        note: String::new(),
        thumb_asset: None,
    }
}

fn refusal<T>(result: Result<T, BankError>) -> String {
    match result {
        Err(BankError::Refused(why)) => why,
        Err(other) => panic!("refused for another reason: {other:?}"),
        Ok(_) => panic!("it was allowed"),
    }
}

fn numbers(bank: &Bank, id: &str) -> Vec<i64> {
    bank.versions(id).unwrap().iter().map(|v| v.version).collect()
}

fn look_now(bank: &Bank) -> Value {
    bank.get(LOOK_ID, None).unwrap().style
}

// --- versions ---------------------------------------------------------------

#[test]
fn a_save_is_a_new_version_unless_nothing_changed() {
    let home = Home::new();
    let bank = home.bank();
    let id = bank.save(&title(None, "one"), "operator").unwrap().id;
    let mut same = title(Some(&id), "one");
    same.name = "Renamed".into();
    let saved = bank.save(&same, "operator").unwrap();
    assert_eq!((saved.current_version, saved.name.as_str()), (1, "Renamed"));

    assert_eq!(bank.save(&title(Some(&id), "two"), "operator").unwrap().current_version, 2);
    assert_eq!(bank.get(&id, Some(1)).unwrap().data["text"], "one");
    assert_eq!(bank.get(&id, None).unwrap().data["text"], "two");
}

#[test]
fn the_order_of_keys_and_the_spelling_of_a_number_are_no_change() {
    let a: Value = serde_json::from_str(r#"{"a":30.0,"b":[1,{"x":0.1,"y":null}]}"#).unwrap();
    let b: Value = serde_json::from_str(r#"{"b":[1,{"y":null,"x":0.1}],"a":30}"#).unwrap();
    assert!(same_json(&a, &b));
    for other in [r#"{"a":30}"#, r#"{"a":31,"b":[1,{"x":0.1,"y":null}]}"#, r#"{"a":30,"b":[{"x":0.1,"y":null},1]}"#, r#"{"a":"30","b":[1,{"x":0.1,"y":null}]}"#] {
        assert!(!same_json(&a, &serde_json::from_str(other).unwrap()), "{other}");
    }
    assert!(!same_json(&json!(9007199254740993_i64), &json!(9007199254740992_i64)));
}

#[test]
fn restoring_moves_the_current_version_and_adds_none() {
    let home = Home::new();
    let bank = home.bank();
    let id = bank.save(&title(None, "one"), "operator").unwrap().id;
    bank.save(&title(Some(&id), "two"), "operator").unwrap();
    assert_eq!(bank.restore(&id, 1).unwrap().current_version, 1);
    assert_eq!(numbers(&bank, &id), [2, 1]);
    assert_eq!(bank.save(&title(Some(&id), "one"), "operator").unwrap().current_version, 1);
    assert_eq!(bank.save(&title(Some(&id), "three"), "operator").unwrap().current_version, 3);
    assert!(refusal(bank.restore(&id, 9)).contains("no version 9"));
}

#[test]
fn a_version_cannot_be_changed_or_removed_even_by_hand() {
    let home = Home::new();
    let bank = home.bank();
    bank.save(&title(None, "one"), "operator").unwrap();
    for sql in ["UPDATE graphic_version SET note = 'x'", "DELETE FROM graphic_version"] {
        let done = bank.with(|conn| Ok(conn.execute(sql, [])?));
        assert!(done.unwrap_err().to_string().contains("version"), "{sql}");
    }
}

#[test]
fn two_threads_that_save_the_same_graphic_get_consecutive_versions() {
    let home = Home::new();
    // Two banks on one file: also what a second Aether would do.
    let banks = [home.bank(), home.bank()];
    let id = banks[0].save(&title(None, "start"), "operator").unwrap().id;
    let mut got: Vec<i64> = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..4)
            .map(|t| {
                let (bank, id) = (&banks[t % 2], &id);
                scope.spawn(move || {
                    (0..10)
                        .map(|n| bank.save(&title(Some(id), &format!("{t}-{n}")), "operator").unwrap().current_version)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        threads.into_iter().flat_map(|t| t.join().unwrap()).collect()
    });
    got.sort();
    assert_eq!(got, (2..=41).collect::<Vec<_>>());
    assert_eq!(numbers(&banks[0], &id), (1..=41).rev().collect::<Vec<_>>());
}

// --- what a graphic may be --------------------------------------------------

#[test]
fn every_kind_is_accepted_by_the_table_and_no_other() {
    let home = Home::new();
    let bank = home.bank();
    for kind in KINDS {
        let mut graphic = title(None, "x");
        graphic.kind = kind.into();
        bank.save(&graphic, "operator").unwrap();
    }
    let mut odd = title(None, "x");
    odd.kind = "poster".into();
    refusal(bank.save(&odd, "operator"));
    assert!(bank.with(|conn| Ok(conn.execute("UPDATE graphic SET kind = 'poster'", [])?)).is_err());
    assert!(bank.save(&title(None, "x"), "stranger").is_err());
}

#[test]
fn limits() {
    let home = Home::new();
    let bank = home.bank();
    let refused = |change: fn(&mut SaveGraphic)| {
        let mut graphic = title(None, "x");
        change(&mut graphic);
        refusal(bank.save(&graphic, "operator"))
    };
    refused(|g| g.name = "ω".repeat(121));
    refused(|g| g.name = "  ".into());
    refused(|g| g.tags = (0..21).map(|n| n.to_string()).collect());
    refused(|g| g.data = json!([1]));
    refused(|g| g.style = Value::Null);
    refused(|g| g.data = json!({ "a": "x".repeat(300 * 1024), "b": "x".repeat(213 * 1024) }));
    refused(|g| g.thumb_asset = Some("0".repeat(64)));
    for (key, value) in [("aiApiKey", "x"), ("ingestorApiToken", "x"), ("note", "sk-ant-x")] {
        let mut graphic = title(None, "x");
        graphic.style = json!({ "deep": [{ key: value }] });
        let why = refusal(bank.save(&graphic, "operator"));
        assert!(why.contains("key") && !why.contains("sk-ant"), "{why}");
    }
    assert!(bank.list(&ListFilter::default()).unwrap().is_empty());

    let mut largest = title(None, "x");
    largest.name = "ω".repeat(120);
    largest.tags = (0..20).map(|n| n.to_string()).collect();
    largest.data = json!({ "a": "x".repeat(500 * 1024) });
    bank.save(&largest, "operator").unwrap();
}

#[test]
fn a_locked_graphic_refuses_changes_and_its_copy_does_not() {
    let home = Home::new();
    let bank = home.bank();
    let id = bank.save(&title(None, "one"), "operator").unwrap().id;
    bank.save(&title(Some(&id), "two"), "operator").unwrap();
    let lock = |locked| MetaPatch { locked: Some(locked), ..Default::default() };
    assert!(bank.update_meta(&id, &lock(true)).unwrap().locked);

    let rename = MetaPatch { name: Some("Other".into()), ..Default::default() };
    for why in [
        refusal(bank.save(&title(Some(&id), "three"), "operator")),
        refusal(bank.update_meta(&id, &rename)),
        refusal(bank.delete(&id)),
        refusal(bank.restore(&id, 1)),
    ] {
        assert!(why.contains("locked"), "{why}");
    }
    assert_eq!(numbers(&bank, &id), [2, 1]);

    let copy = bank.duplicate(&id).unwrap();
    assert!(!copy.locked && copy.id != id && copy.current_version == 1);
    assert_eq!(bank.get(&copy.id, None).unwrap().data["text"], "two");
    bank.save(&title(Some(&copy.id), "three"), "operator").unwrap();

    bank.update_meta(&id, &lock(false)).unwrap();
    bank.update_meta(&id, &rename).unwrap();
}

#[test]
fn a_deleted_graphic_is_hidden_and_comes_back_whole() {
    let home = Home::new();
    let bank = home.bank();
    let id = bank.save(&title(None, "one"), "operator").unwrap().id;
    bank.update_meta(&id, &MetaPatch { favorite: Some(Some(1)), ..Default::default() }).unwrap();
    let deleted = bank.delete(&id).unwrap();
    assert!(deleted.deleted_at.is_some() && deleted.favorite.is_none());
    assert!(bank.list(&ListFilter::default()).unwrap().is_empty());
    assert_eq!(bank.list(&ListFilter { include_deleted: true, ..Default::default() }).unwrap().len(), 1);
    assert!(refusal(bank.save(&title(Some(&id), "two"), "operator")).contains("deleted"));

    assert!(bank.undelete(&id).unwrap().deleted_at.is_none());
    assert_eq!(bank.get(&id, None).unwrap().data["text"], "one");
}

#[test]
fn a_shortcut_moves_from_the_graphic_that_had_it() {
    let home = Home::new();
    let bank = home.bank();
    let a = bank.save(&title(None, "a"), "operator").unwrap().id;
    let b = bank.save(&title(None, "b"), "operator").unwrap().id;
    let patch = |text: &str| serde_json::from_str::<MetaPatch>(text).unwrap();
    bank.update_meta(&a, &patch(r#"{"favorite":2}"#)).unwrap();
    assert_eq!(bank.update_meta(&b, &patch(r#"{"favorite":2}"#)).unwrap().favorite, Some(2));
    assert_eq!(bank.get(&a, None).unwrap().graphic.favorite, None);
    // Left out is no change, null takes it away.
    assert_eq!(bank.update_meta(&b, &patch(r#"{"folder":"News"}"#)).unwrap().favorite, Some(2));
    assert_eq!(bank.update_meta(&b, &patch(r#"{"favorite":null}"#)).unwrap().favorite, None);
    refusal(bank.update_meta(&b, &patch(r#"{"favorite":5}"#)));
}

#[test]
fn search_knows_no_case_accent_or_final_sigma() {
    let home = Home::new();
    let bank = home.bank();
    let mut graphic = title(None, "x");
    graphic.name = "Καιρός Ηρακλείου".into();
    graphic.folder = "Δελτίο".into();
    graphic.tags = vec!["Καφέ".into(), "Café".into()];
    bank.save(&graphic, "operator").unwrap();
    let found = |query: &str| bank.list(&ListFilter { query: Some(query.into()), ..Default::default() }).unwrap().len();
    for query in ["καιροσ", "ΚΑΙΡΟΣ", "ΚΑΙΡΌς", "ηρακλ καιρ", "δελτιο", "καφε", "cafe", "Και\u{301}ρος", ""] {
        assert_eq!(found(query), 1, "{query}");
    }
    assert_eq!(found("καιρος πατρα"), 0);
    let only = |filter: ListFilter| bank.list(&filter).unwrap().len();
    assert_eq!(only(ListFilter { kind: Some("logo".into()), ..Default::default() }), 0);
    assert_eq!(only(ListFilter { folder: Some("Δελτίο".into()), ..Default::default() }), 1);
}

#[test]
fn the_log_gives_the_newest_first() {
    let home = Home::new();
    let bank = home.bank();
    for (at, action) in [(1, "take"), (3, "down"), (2, "replace")] {
        let entry = OnAirEntry {
            at,
            graphic_id: "g-1".into(),
            version: Some(1),
            layer: 36,
            action: action.into(),
            requested_by: "operator".into(),
            approved_by: None,
        };
        bank.log_onair(&entry).unwrap();
    }
    let actions: Vec<_> = bank.log(2).unwrap().into_iter().map(|e| e.action).collect();
    assert_eq!(actions, ["down", "replace"]);
}

// --- pictures ---------------------------------------------------------------

fn picture(official: bool, source: &str) -> AssetMeta {
    AssetMeta { mime: "image/png".into(), width: 10, height: 20, has_alpha: true, source: source.into(), official }
}

#[test]
fn the_name_of_a_picture_is_the_sha256_of_its_bytes() {
    assert_eq!(sha256(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
}

#[test]
fn the_same_bytes_are_one_picture_and_an_official_one_stays() {
    let home = Home::new();
    let bank = home.bank();
    let first = bank.put_asset(b"logo", &picture(false, "a.png")).unwrap();
    assert_eq!(first.bytes_path, format!("assets/{}/{}", &first.sha256[..2], first.sha256));
    assert_eq!(bank.put_asset(b"logo", &picture(false, "b.png")).unwrap(), first);

    let official = bank.put_asset(b"logo", &picture(true, "kit")).unwrap();
    assert!(official.official);
    assert_eq!(bank.put_asset(b"logo", &picture(false, "c.png")).unwrap(), official);
    for sql in [
        "UPDATE asset SET mime = 'x'",
        "UPDATE asset SET official = 0",
        "DELETE FROM asset",
        "INSERT OR REPLACE INTO asset SELECT sha256, mime, 7, height, has_alpha, source, 0, bytes_path, created_at FROM asset",
    ] {
        assert!(bank.with(|conn| Ok(conn.execute(sql, [])?)).unwrap_err().to_string().contains("official"), "{sql}");
    }
    assert_eq!(bank.read_asset(&official.sha256).unwrap(), b"logo");
}

#[test]
fn a_picture_that_was_cut_short_or_lost_is_never_given_and_can_be_put_back() {
    let home = Home::new();
    let bank = home.bank();
    let sha = sha256(b"logo");
    let file = home.folder().join("assets").join(&sha[..2]).join(&sha);

    // The power went after the file and before its row.
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"logo").unwrap();
    fs::write(file.with_extension("1.0.tmp"), b"lo").unwrap();
    refusal(bank.read_asset(&sha));
    bank.put_asset(b"logo", &picture(true, "kit")).unwrap();
    assert_eq!(bank.read_asset(&sha).unwrap(), b"logo");

    for damage in [Some(b"lo".as_slice()), Some(b"lxgo"), None] {
        match damage {
            Some(bytes) => fs::write(&file, bytes).unwrap(),
            None => fs::remove_file(&file).unwrap(),
        }
        refusal(bank.read_asset(&sha));
        bank.put_asset(b"logo", &picture(true, "kit")).unwrap();
        assert_eq!(bank.read_asset(&sha).unwrap(), b"logo");
    }
    for name in ["..", "../../advisory_default_preset.json", &sha.to_uppercase(), ""] {
        refusal(bank.read_asset(name));
    }
}

// --- the file ---------------------------------------------------------------

/// Without the -shm: it is only shared memory, and SQLite makes it again from the journal.
pub(super) fn copy_database(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().flatten() {
        if entry.path().is_file() && !entry.file_name().to_string_lossy().ends_with("-shm") {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

#[test]
fn after_a_power_cut_the_bank_has_what_was_saved_and_no_half_save() {
    let home = Home::new();
    let after = Home::new();
    let bank = home.bank();
    let id = bank.save(&title(None, "one"), "operator").unwrap().id;
    bank.with(|conn| {
        let tx = conn.transaction()?;
        tx.execute("UPDATE graphic SET name = 'half'", [])?;
        // The files as a power cut would leave them, in the middle of the next save.
        copy_database(&home.folder(), &after.folder());
        Ok(())
    })
    .unwrap();
    let there = after.bank().get(&id, None).unwrap();
    assert_eq!((there.graphic.name.as_str(), &there.data["text"]), ("Title", &json!("one")));
    assert!(after.bank().status().broken_copies.is_empty());
}

#[test]
fn a_damaged_bank_is_kept_aside_and_a_new_one_has_the_look() {
    let look = json!({ "id": "default", "logoSize": 88.0 });
    let real = {
        let home = Home::new();
        home.bank().save(&title(None, "x"), "operator").unwrap();
        fs::read(home.db()).unwrap()
    };
    let mut torn = real.clone();
    for byte in &mut torn[4096..20_000] {
        *byte ^= 0x5a;
    }
    let other = {
        let home = Home::new();
        fs::create_dir_all(home.folder()).unwrap();
        Connection::open(home.db()).unwrap().execute_batch("CREATE TABLE notes(a)").unwrap();
        fs::read(home.db()).unwrap()
    };
    for (what, bytes) in [("no database", vec![b'x'; 9000]), ("damaged pages", torn), ("cut short", real[..real.len() / 2].to_vec()), ("another database", other)] {
        let home = Home::new();
        home.write_look(&look);
        home.write_db(&bytes);
        let status = home.bank().status();
        assert_eq!((status.state, status.graphics, status.look_error), ("ok", 1, None), "{what}: {:?}", status.error);
        assert_eq!(status.broken_copies.len(), 1, "{what}");
        assert_eq!(fs::read(home.folder().join(&status.broken_copies[0])).unwrap(), bytes, "{what}");
        assert_eq!(look_now(&home.bank()), look, "{what}");
        // Known also after a restart, and not done again.
        assert_eq!(home.bank().status().broken_copies, status.broken_copies, "{what}");
    }
}

#[test]
fn an_empty_file_is_a_bank_that_was_never_made() {
    let home = Home::new();
    home.write_db(b"");
    let status = home.bank().status();
    assert_eq!((status.state, status.broken_copies.len()), ("ok", 0));
}

#[test]
fn the_bank_of_a_newer_aether_is_left_as_it_is() {
    let there = Home::new();
    there.bank().save(&title(None, "x"), "operator").unwrap();
    let newer = Connection::open(there.db()).unwrap();
    newer.execute_batch("PRAGMA user_version = 7; CREATE TABLE brand(a)").unwrap();
    // Its last changes are only in the journal, which the last one to close would move over.
    let home = Home::new();
    copy_database(&there.folder(), &home.folder());
    let files = || (fs::read(home.db()).unwrap(), fs::read(home.folder().join("bank.db-wal")).unwrap());
    let before = files();

    let bank = home.bank();
    let status = bank.status();
    assert_eq!(status.state, "newer");
    assert!(status.error.unwrap().contains("schema 7"));
    assert!(matches!(bank.save(&title(None, "y"), "operator"), Err(BankError::Newer(7))));
    assert!(matches!(bank.look_saved(None, &json!({})), Err(BankError::Newer(7))));
    assert!(before == files() && bank.status().broken_copies.is_empty());
}

#[test]
fn a_locked_or_read_only_bank_is_tried_again_on_the_next_use() {
    let home = Home::new();
    home.bank().save(&title(None, "x"), "operator").unwrap();
    let bank = home.bank();

    let holder = Connection::open(home.db()).unwrap();
    holder.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; DELETE FROM onair_log;").unwrap();
    assert_eq!(bank.status().state, "unavailable");
    drop(holder);
    assert_eq!((bank.status().state, bank.status().graphics), ("ok", 1));

    let bank = home.bank();
    let read_only = |yes: bool| {
        let mut rights = fs::metadata(home.db()).unwrap().permissions();
        rights.set_readonly(yes);
        fs::set_permissions(home.db(), rights).unwrap();
    };
    // Every connection has to be closed first, or the file keeps the rights it was opened with.
    drop(bank);
    let bank = home.bank();
    read_only(true);
    let status = bank.status();
    read_only(false);
    assert_eq!((status.state, status.broken_copies.len()), ("unavailable", 0), "{:?}", status.error);
    assert_eq!((bank.status().state, bank.status().graphics), ("ok", 1));
}

fn beside(file: &Path, end: &str) -> PathBuf {
    file.with_file_name(format!("{}{end}", file.file_name().unwrap().to_string_lossy()))
}

/// A damaged bank, with the journal that has its last changes.
fn damaged_with_journal() -> Home {
    let home = Home::new();
    home.write_look(&json!({ "id": "default" }));
    home.write_db(&[b'x'; 9000]);
    fs::write(beside(&home.db(), "-wal"), b"journal").unwrap();
    fs::write(beside(&home.db(), "-shm"), b"memory").unwrap();
    home
}

/// The one damaged copy, which must have its journal, and a new bank in its place.
fn the_copy_with_its_journal(home: &Home) -> String {
    let status = home.bank().status();
    assert_eq!((status.state, status.graphics, status.broken_copies.len()), ("ok", 1, 1), "{:?}", status.error);
    let copy = home.folder().join(&status.broken_copies[0]);
    assert_eq!(fs::read(&copy).unwrap(), [b'x'; 9000]);
    assert_eq!(fs::read(beside(&copy, "-wal")).unwrap(), b"journal");
    assert!(beside(&copy, "-shm").exists() && !home.folder().join("bank.db.moving").exists());
    status.broken_copies[0].clone()
}

#[test]
fn a_damaged_bank_goes_aside_with_its_journal() {
    the_copy_with_its_journal(&damaged_with_journal());
}

#[cfg(windows)]
#[test]
fn a_damaged_bank_stays_whole_while_one_of_its_files_is_held_open() {
    use std::os::windows::fs::OpenOptionsExt;
    for held in ["-wal", "-shm", ""] {
        let home = damaged_with_journal();
        // Others may read and write it, as with SQLite, but not rename it.
        let holder = fs::OpenOptions::new().read(true).share_mode(1 | 2).open(beside(&home.db(), held)).unwrap();
        let bank = home.bank();
        assert_eq!(bank.status().state, "unavailable", "{held}");
        let mut names: Vec<_> = fs::read_dir(home.folder()).unwrap().flatten().map(|e| e.file_name()).collect();
        names.sort();
        assert_eq!(names, ["bank.db", "bank.db-shm", "bank.db-wal"], "{held}");
        assert_eq!(fs::read(beside(&home.db(), "-wal")).unwrap(), b"journal");
        drop(holder);
        the_copy_with_its_journal(&home);
    }
}

#[test]
fn a_move_that_a_power_cut_stopped_is_finished_under_the_same_name() {
    const NAME: &str = "bank.db.broken-20260101-000000";
    let healthy = {
        let home = Home::new();
        home.bank().save(&title(None, "x"), "operator").unwrap();
        fs::read(home.db()).unwrap()
    };
    let cut = |home: &Home| {
        for side in ["-wal", "-shm"] {
            fs::rename(beside(&home.db(), side), home.folder().join(format!("{NAME}{side}"))).unwrap();
        }
        fs::write(home.folder().join("bank.db.moving"), b"").unwrap();
    };

    let home = damaged_with_journal();
    cut(&home);
    assert_eq!(the_copy_with_its_journal(&home), NAME);

    // Without its journal the database can look sound. It is not whole.
    let home = damaged_with_journal();
    cut(&home);
    fs::write(home.db(), &healthy).unwrap();
    assert_eq!(home.bank().status().broken_copies, [NAME]);
    assert_eq!(fs::read(home.folder().join(NAME)).unwrap(), healthy);
    assert_eq!(home.bank().status().graphics, 1, "only the look");

    // Cut later: the database was moved too.
    let home = damaged_with_journal();
    cut(&home);
    fs::rename(home.db(), home.folder().join(NAME)).unwrap();
    assert_eq!(the_copy_with_its_journal(&home), NAME);

    // Another Aether made a new journal in between: that one overwrites nothing.
    let home = damaged_with_journal();
    cut(&home);
    fs::write(beside(&home.db(), "-wal"), b"second").unwrap();
    let copies = home.bank().status().broken_copies;
    assert!(copies.len() == 1 && copies[0] != NAME, "{copies:?}");
    assert_eq!(fs::read(home.folder().join(format!("{NAME}-wal"))).unwrap(), b"journal");
    assert_eq!(fs::read(home.folder().join(format!("{}-wal", copies[0]))).unwrap(), b"second");
}

#[test]
fn a_leftover_journal_of_an_old_copy_does_not_move_a_sound_bank() {
    let home = Home::new();
    home.bank().save(&title(None, "x"), "operator").unwrap();
    fs::write(home.folder().join("bank.db.broken-20260101-000000-wal"), b"journal").unwrap();
    let status = home.bank().status();
    assert_eq!((status.state, status.graphics, status.broken_copies.len()), ("ok", 1, 0));

    // Nor is it given to a bank that is damaged later.
    home.write_db(&[b'x'; 9000]);
    let copies = home.bank().status().broken_copies;
    assert!(copies.len() == 1 && copies[0] != "bank.db.broken-20260101-000000", "{copies:?}");
}

#[test]
fn several_first_openings_at_once_make_one_bank() {
    for round in 0..60 {
        let home = Home::new();
        let start = std::sync::Barrier::new(6);
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    let bank = home.bank();
                    start.wait();
                    let status = bank.status();
                    assert_eq!(status.state, "ok", "round {round}: {:?}", status.error);
                });
            }
        });
        let status = home.bank().status();
        assert_eq!((status.state, status.broken_copies.len()), ("ok", 0), "round {round}: {:?}", status.error);
    }
}

// --- the look on air --------------------------------------------------------

#[test]
fn the_first_opening_copies_the_look_on_air_and_the_file_stays() {
    let home = Home::new();
    let look = json!({ "id": "default", "name": "Κανάλι </script>", "logoSize": 88.0, "opacity": 0.30000000000000004, "assets": { "a": "<svg/>" } });
    home.write_look(&look);
    let file = fs::read(home.look_file()).unwrap();

    let there = home.bank().get(LOOK_ID, None).unwrap();
    assert_eq!((there.graphic.name.as_str(), there.graphic.kind.as_str(), there.graphic.template_id.as_str()), ("Σημερινή εμφάνιση", "logo", "advisory"));
    assert_eq!((there.content.version, there.content.note.as_str()), (1, "Μεταφορά"));
    assert!(same_json(&there.style, &look));

    // Again and again: nothing more.
    for _ in 0..3 {
        assert_eq!(numbers(&home.bank(), LOOK_ID), [1]);
    }
    // Aether 3.x finds its file as it left it, and nothing new outside graphics/.
    assert_eq!(fs::read(home.look_file()).unwrap(), file);
    let names: Vec<_> = fs::read_dir(&home.0).unwrap().flatten().map(|e| e.file_name()).collect();
    assert_eq!(names.len(), 2, "{names:?}");
}

#[test]
fn a_look_that_comes_back_different_is_rolled_back_and_said() {
    let home = Home::new();
    let bank = home.bank();
    bank.status();
    // A bank that writes something other than what it was given.
    bank.with(|conn| {
        conn.execute_batch(
            "DROP TRIGGER version_is_final;
             CREATE TRIGGER spoil AFTER INSERT ON graphic_version
             BEGIN UPDATE graphic_version SET style_json = '{\"id\":\"other\"}' WHERE rowid = NEW.rowid; END;",
        )?;
        Ok(())
    })
    .unwrap();
    drop(bank);
    home.write_look(&json!({ "id": "default" }));
    let bank = home.bank();
    let status = bank.status();
    assert_eq!((status.state, status.graphics), ("ok", 0));
    assert!(status.look_error.unwrap().contains("did not come back"));
    let answer = bank.import_presets(&[json!({ "id": "preset_1" })]).unwrap();
    assert!(answer[0].preset.is_none() && answer[0].error.is_some());
    assert_eq!(bank.status().graphics, 0);
}

#[test]
fn a_look_that_is_missing_or_unreadable_does_not_stop_the_bank() {
    let home = Home::new();
    assert_eq!(home.bank().status().look_error, None);
    for text in ["", "{ half", "[1]"] {
        fs::write(home.look_file(), text).unwrap();
        let bank = home.bank();
        assert!(bank.status().look_error.is_some(), "{text}");
        bank.save(&title(None, "x"), "operator").unwrap();
        assert_eq!(fs::read_to_string(home.look_file()).unwrap(), text);
        // The next save of the Studio puts it right.
        home.write_look(&json!({ "id": "default", "n": text }));
        bank.look_saved(None, &json!({ "id": "default", "n": text })).unwrap();
        assert_eq!(bank.status().look_error, None);
    }
}

#[test]
fn a_save_of_the_studio_keeps_the_look_before_it() {
    let home = Home::new();
    let (old, new) = (json!({ "id": "default", "n": 1 }), json!({ "id": "default", "n": 2 }));
    // The file already has the new one when the bank opens for the first time.
    home.write_look(&new);
    let bank = home.bank();
    assert!(bank.look_saved(Some(&old), &new).unwrap());
    assert_eq!(numbers(&bank, LOOK_ID), [2, 1]);
    assert_eq!(bank.get(LOOK_ID, Some(1)).unwrap().style, old);
    let second = bank.get(LOOK_ID, None).unwrap();
    assert_eq!((second.style, second.content.created_by.as_str()), (new.clone(), "studio"));
    assert!(!bank.look_saved(Some(&new), &new).unwrap(), "a deploy of the same look is no new version");
}

#[test]
fn the_file_decides_which_look_is_current() {
    let home = Home::new();
    let look = |n: i64| json!({ "id": "default", "n": n });
    home.write_look(&look(1));
    let bank = home.bank();
    bank.status();
    // Two saves: the file ended with 3, but the bank hears of 3 first and of 2 after it.
    home.write_look(&look(3));
    bank.look_saved(Some(&look(2)), &look(3)).unwrap();
    bank.look_saved(Some(&look(1)), &look(2)).unwrap();
    assert_eq!(look_now(&bank), look(3));
    assert_eq!(numbers(&bank, LOOK_ID), [3, 2, 1], "each save once");
    drop(bank);

    // The power went after the file and before the bank, or Aether 3.x saved it.
    home.write_look(&look(4));
    let bank = home.bank();
    assert_eq!(look_now(&bank), look(4));

    // A lock does not make the bank say that something else is on air.
    bank.update_meta(LOOK_ID, &MetaPatch { locked: Some(true), ..Default::default() }).unwrap();
    home.write_look(&look(5));
    bank.look_saved(Some(&look(4)), &look(5)).unwrap();
    assert_eq!(look_now(&bank), look(5));
}

#[test]
fn restoring_the_look_on_air_makes_no_version() {
    let home = Home::new();
    let look = |n: i64| json!({ "id": "default", "n": n });
    home.write_look(&look(1));
    let bank = home.bank();
    bank.status();
    home.write_look(&look(2));
    bank.look_saved(None, &look(2)).unwrap();

    // What the command does, with the deploy in the middle.
    let style = bank.look_to_restore(1).unwrap().style;
    home.write_look(&style);
    assert_eq!(bank.look_restored(1).unwrap().current_version, 1);
    assert_eq!(numbers(&bank, LOOK_ID), [2, 1]);
    assert_eq!(numbers(&home.bank(), LOOK_ID), [2, 1]);

    refusal(bank.look_to_restore(9));
    refusal(bank.delete(LOOK_ID));
    let mut by_hand = title(Some(LOOK_ID), "x");
    by_hand.kind = "logo".into();
    by_hand.template_id = "advisory".into();
    refusal(bank.save(&by_hand, "operator"));
}

#[test]
fn a_deploy_neither_waits_for_the_bank_nor_hears_of_its_errors() {
    let broken_folder = Home::new();
    fs::write(broken_folder.folder(), b"a file where the folder should be").unwrap();

    let locked = Home::new();
    locked.bank().status();
    let holder = Connection::open(locked.db()).unwrap();
    holder.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; DELETE FROM onair_log;").unwrap();

    for home in [&broken_folder, &locked] {
        let bank: &'static Bank = Box::leak(Box::new(home.bank()));
        let (said, heard) = std::sync::mpsc::channel();
        let from = Instant::now();
        super::record_in_background(move || bank, Some("{ half".into()), json!({ "id": "default" }), move |outcome| {
            let _ = said.send(outcome.is_err());
        });
        assert!(from.elapsed() < Duration::from_millis(500));
        assert!(heard.recv_timeout(Duration::from_secs(20)).unwrap());
    }
}

/// A bank whose look was 1 and is now 2.
fn two_looks() -> (Home, &'static Bank) {
    let home = Home::new();
    let bank: &'static Bank = Box::leak(Box::new(home.bank()));
    for n in [1, 2] {
        home.write_look(&json!({ "id": "default", "n": n }));
        bank.look_saved(None, &json!({ "id": "default", "n": n })).unwrap();
    }
    (home, bank)
}

#[tokio::test]
async fn the_bank_says_that_a_look_is_restored_only_after_it_went_on_air() {
    let (home, bank) = two_looks();
    let failed = super::restore_look(bank, 1, |_| async { Err("disk full".to_string()) }).await;
    assert_eq!(failed.unwrap_err(), "disk full");
    assert_eq!((look_now(bank)["n"].clone(), numbers(bank, LOOK_ID)), (json!(2), vec![2, 1]));

    let restored = super::restore_look(bank, 1, |look| {
        assert_eq!(look_now(bank)["n"], 2, "not before the file");
        home.write_look(&look);
        async { Ok(Some("no template folder".to_string())) }
    })
    .await
    .unwrap();
    assert_eq!((restored.graphic.current_version, restored.bank_error), (1, None));
    assert_eq!(restored.deploy_error.as_deref(), Some("no template folder"));
    assert_eq!((look_now(bank)["n"].clone(), numbers(bank, LOOK_ID)), (json!(1), vec![2, 1]));
}

#[tokio::test]
async fn a_look_that_is_on_air_is_restored_even_if_the_bank_cannot_say_so() {
    let (home, bank) = two_looks();
    let mut holder = None;
    let restored = super::restore_look(bank, 1, |look| {
        home.write_look(&look);
        holder = Some(hold(&home));
        async { Ok(None) }
    })
    .await
    .unwrap();
    assert!(restored.bank_error.unwrap().contains("locked") && restored.deploy_error.is_none());
    assert!(bank.status().look_error.is_some());
    drop(holder);

    // The next use follows the file, and so does a restart. No version is added for it.
    assert_eq!((look_now(bank)["n"].clone(), numbers(bank, LOOK_ID)), (json!(1), vec![2, 1]));
    assert_eq!(bank.status().look_error, None);
    assert_eq!(numbers(&home.bank(), LOOK_ID), [2, 1]);
}

/// Holds the right to write, so that every write of the bank fails.
pub(super) fn hold(home: &Home) -> Connection {
    let holder = Connection::open(home.db()).unwrap();
    holder.execute_batch("BEGIN IMMEDIATE").unwrap();
    holder
}

#[test]
fn a_look_that_the_bank_missed_is_added_with_the_next_one() {
    let home = Home::new();
    let look = |n: i64| json!({ "id": "default", "n": n });
    home.write_look(&look(1));
    let bank = home.bank();
    bank.status();

    let holder = hold(&home);
    home.write_look(&look(2));
    bank.look_saved(Some(&look(1)), &look(2)).unwrap_err();
    assert!(bank.status().look_error.unwrap().contains("locked"));
    drop(holder);

    home.write_look(&look(3));
    assert!(bank.look_saved(Some(&look(2)), &look(3)).unwrap());
    assert_eq!(numbers(&bank, LOOK_ID), [3, 2, 1]);
    assert_eq!(bank.get(LOOK_ID, Some(2)).unwrap().style, look(2));
    assert_eq!((look_now(&bank), bank.status().look_error), (look(3), None));
}

#[test]
fn a_look_that_the_bank_missed_is_added_even_if_a_screen_read_the_bank_first() {
    let home = Home::new();
    let look = |n: i64| json!({ "id": "default", "n": n });
    home.write_look(&look(1));
    let bank = home.bank();
    bank.status();
    let holder = hold(&home);
    home.write_look(&look(2));
    bank.look_saved(Some(&look(1)), &look(2)).unwrap_err();
    drop(holder);

    // The next one is in the file, and a screen asks before the bank hears of it.
    home.write_look(&look(3));
    assert_eq!(look_now(&bank), look(3));
    bank.look_saved(Some(&look(2)), &look(3)).unwrap();
    assert_eq!(look_now(&bank), look(3));
    let mut all: Vec<_> = numbers(&bank, LOOK_ID).iter().map(|v| bank.get(LOOK_ID, Some(*v)).unwrap().style["n"].clone()).collect();
    all.sort_by_key(|n| n.as_i64());
    assert_eq!(all, [1, 2, 3]);
}

#[test]
fn a_look_that_is_too_large_is_said_until_one_that_fits() {
    let home = Home::new();
    let (small, large) = (json!({ "id": "default" }), json!({ "id": "default", "svg": "x".repeat(600 * 1024) }));
    home.write_look(&small);
    let bank = home.bank();
    bank.status();
    home.write_look(&large);
    refusal(bank.look_saved(Some(&small), &large));
    for bank in [&bank, &home.bank()] {
        let status = bank.status();
        assert_eq!(status.state, "ok");
        assert!(status.look_error.unwrap().contains("too large"));
        bank.save(&title(None, "x"), "operator").unwrap();
    }
    let next = json!({ "id": "default", "n": 2 });
    home.write_look(&next);
    bank.look_saved(Some(&large), &next).unwrap();
    assert_eq!((look_now(&bank), bank.status().look_error), (next, None));
}

// --- presets of the Studio --------------------------------------------------

#[test]
fn an_import_can_be_repeated_and_answers_with_what_is_stored() {
    let home = Home::new();
    let bank = home.bank();
    // The second `live` is what PLAYOUT_DEFAULT_PRESET_PACKAGE holds after another save.
    let presets = [
        json!({ "id": "preset_17", "name": "Mine", "logoSize": 88.5 }),
        json!({ "id": "live", "name": "Live", "n": 1 }),
        json!({ "id": "live", "name": "Live", "n": 2 }),
        json!({ "id": "default", "name": "Default", "n": 3 }),
    ];
    for _ in 0..3 {
        let stored = bank.import_presets(&presets).unwrap();
        for (stored, sent) in stored.iter().zip(&presets) {
            assert_eq!(stored.preset.as_ref(), Some(sent));
        }
        let ids: Vec<_> = stored.iter().map(|s| (s.id.clone().unwrap(), s.version.unwrap())).collect();
        assert_eq!(ids, [("look-preset_17".into(), 1), ("look-live".into(), 1), ("look-live".into(), 2), ("look-studio.default".into(), 1)]);
    }
    assert_eq!(bank.status().graphics, 3, "the look on air is not among them");
    assert_eq!(bank.list(&ListFilter { kind: Some("logo".into()), ..Default::default() }).unwrap().len(), 3);
}

#[test]
fn a_preset_that_is_saved_again_becomes_current_and_comes_back_if_deleted() {
    let home = Home::new();
    let bank = home.bank();
    let look = |n: i64| json!({ "id": "preset_1", "name": "Mine", "n": n });
    let saved = |n| bank.save_preset(&look(n)).unwrap().version;
    assert_eq!([saved(1), saved(2), saved(2), saved(1)], [Some(1), Some(2), Some(2), Some(3)]);
    // An import of old content does not take the place of the current one.
    bank.import_presets(&[look(2)]).unwrap();
    assert_eq!(bank.get("look-preset_1", None).unwrap().style, look(1));

    bank.delete("look-preset_1").unwrap();
    bank.import_presets(&[look(1)]).unwrap();
    assert!(bank.get("look-preset_1", None).unwrap().graphic.deleted_at.is_some());
    bank.save_preset(&look(1)).unwrap();
    assert!(bank.get("look-preset_1", None).unwrap().graphic.deleted_at.is_none());
}

#[test]
fn hostile_presets_are_stored_as_data_or_refused_one_by_one() {
    let home = Home::new();
    home.write_look(&json!({ "id": "default", "n": 1 }));
    let bank = home.bank();
    let proto: Value = serde_json::from_str(r#"{"id":"__proto__","name":"x","__proto__":{"polluted":true}}"#).unwrap();
    let presets = [
        proto.clone(),
        json!({ "id": "../../look-default", "name": "</script><script>alert(1)</script>" }),
        json!({ "id": "x'; DROP TABLE graphic; --", "name": "a\u{0}\nb" }),
        json!({ "id": "studio.default", "name": "" }),
        json!({ "id": 5, "name": 5 }),
        json!({ "name": "ω".repeat(400) }),
        json!([1, 2]),
        Value::Null,
        json!({ "id": "big", "svg": "x".repeat(600 * 1024) }),
        json!({ "id": "key", "aiApiKey": "x" }),
        json!({ "id": "last" }),
    ];
    let stored = bank.import_presets(&presets).unwrap();
    let kept: Vec<bool> = stored.iter().map(|s| s.error.is_none()).collect();
    assert_eq!(kept, [true, true, true, true, true, true, false, false, false, false, true]);
    for (stored, sent) in stored.iter().zip(&presets).filter(|(s, _)| s.error.is_none()) {
        assert_eq!(stored.preset.as_ref(), Some(sent));
        let id = stored.id.as_deref().unwrap();
        assert!(id.starts_with("look-") && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)), "{id}");
    }
    let mut ids: Vec<_> = stored.iter().filter_map(|s| s.id.clone()).collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 7, "no two presets share a graphic");
    assert_eq!(numbers(&bank, LOOK_ID), [1], "none of them reached the look on air");
    assert!(refusal(bank.import_presets(&vec![json!({}); 501])).contains("500"));
}

#[test]
fn the_look_on_air_cannot_be_named_by_a_preset() {
    for id in ["default", "Default", " default", "default ", "look-default", "../default", "studio.default"] {
        assert_ne!(graphic_id_of(&json!({ "id": id })), LOOK_ID, "{id}");
    }
}

#[test]
fn the_body_of_an_import_must_have_a_list() {
    assert_eq!(super::parse_import(r#"{"presets":[{"id":"a"},2]}"#).unwrap().len(), 2);
    for body in ["", "[]", "null", r#"{"presets":{}}"#, r#"{"presets":"#, "{}"] {
        assert!(super::parse_import(body).is_err(), "{body}");
    }
}

#[test]
fn what_the_screens_read_is_camel_case() {
    let home = Home::new();
    let bank = home.bank();
    let id = bank.save(&title(None, "x"), "operator").unwrap().id;
    let there = serde_json::to_value(bank.get(&id, None).unwrap()).unwrap();
    assert_eq!((&there["templateId"], &there["currentVersion"], &there["content"]["createdBy"]), (&json!("title"), &json!(1), &json!("operator")));
    let input = r#"{"kind":"clock","name":"a","templateId":"t","data":{},"style":{}}"#;
    bank.save(&serde_json::from_str(input).unwrap(), "operator").unwrap();
    assert!(serde_json::to_value(bank.status()).unwrap()["brokenCopies"].is_array());
}
