use super::super::tests::Home;
use super::super::{ListFilter, MetaPatch};
use super::*;

const YES: StillWanted<'static> = &|| Ok(());
const NO: StillWanted<'static> = &|| refuse("gone");

fn new(kind: &str, title: &str) -> NewGraphic {
    serde_json::from_value(json!({ "kind": kind, "title": title })).unwrap()
}

fn change(graphic: &Graphic, more: Value) -> Change {
    let mut all = json!({ "id": graphic.id, "version": graphic.current_version });
    all.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    serde_json::from_value(all).unwrap()
}

#[test]
fn a_program_makes_and_changes_a_graphic() {
    let home = Home::new();
    let bank = home.bank();
    for kind in KINDS {
        let made = bank.create_for_client(new(kind, "Τίτλος"), YES).unwrap();
        assert_eq!((made.name.as_str(), made.created_by.as_str(), made.current_version), ("Τίτλος", "mcp", 1));
    }
    let made = bank.create_for_client(new("lower_third", "a"), YES).unwrap();
    let next = bank.change_for_client(change(&made, json!({ "subtitle": "b", "color": "#AABBCC" })), YES).unwrap();
    let seen = bank.content_for_client(&made.id, None).unwrap();
    assert_eq!(next.current_version, 2);
    let content = seen.content.unwrap();
    assert_eq!((&content["title"], &content["subtitle"], &content["color"]), (&json!("a"), &json!("b"), &json!("#aabbcc")));

    // Made on top of the version that was read, or not at all.
    let why = bank.change_for_client(change(&made, json!({ "title": "late" })), YES).unwrap_err().to_string();
    assert!(why.contains("version 2"), "{why}");
    let why = bank.restore_for_client(&made.id, 1, 1, YES).unwrap_err().to_string();
    assert!(why.contains("version 2"), "{why}");
    // The old content is a new version.
    assert_eq!(bank.restore_for_client(&made.id, 2, 1, YES).unwrap().current_version, 3);
    assert_eq!(bank.content_for_client(&made.id, None).unwrap().content.unwrap()["subtitle"], "");
    assert_eq!(bank.versions(&made.id).unwrap().len(), 3);
}

/// A name has no versions: one that the operator gave meanwhile would be gone.
#[test]
fn a_name_is_given_only_to_what_was_read() {
    let home = Home::new();
    let bank = home.bank();
    let made = bank.create_for_client(new("overlay", "a"), YES).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    let now = bank.update_meta(&made.id, &MetaPatch { name: Some("of the operator".into()), ..Default::default() }).unwrap();
    for read in [json!({ "name": "b" }), json!({ "name": "b", "updatedAt": made.updated_at }), json!({ "folder": "b", "title": "c" })] {
        assert!(bank.change_for_client(change(&made, read.clone()), YES).is_err(), "{read}");
    }
    // Between the look and the write.
    let next = super::super::tests::title(Some(&made.id), "b");
    assert!(bank.save_over(&made, 1, &next, YES).is_err());
    let next = bank.change_for_client(change(&now, json!({ "name": "b", "updatedAt": now.updated_at })), YES).unwrap();
    assert_eq!((next.name.as_str(), next.current_version), ("b", 1));
}

#[test]
fn a_program_cannot_fill_the_bank_with_graphics() {
    let home = Home::new();
    let bank = home.bank();
    let made = bank.create_for_client(new("overlay", "a"), YES).unwrap();
    for i in 1..MAX_GRAPHICS {
        bank.create_for_client(new("overlay", &i.to_string()), YES).unwrap();
    }
    assert!(bank.create_for_client(new("overlay", "b"), YES).is_err());
    assert!(bank.copy_for_client(&made.id, YES).is_err());
    // The operator is not held back, and what was deleted makes room.
    bank.duplicate(&made.id).unwrap();
    bank.delete(&made.id).unwrap();
    bank.create_for_client(new("overlay", "b"), YES).unwrap();
}

#[test]
fn what_the_station_keeps_for_itself_can_only_be_copied() {
    let home = Home::new();
    let bank = home.bank();
    let locked = MetaPatch { locked: Some(true), ..Default::default() };
    let on_a_key = MetaPatch { favorite: Some(Some(2)), ..Default::default() };
    for patch in [locked, on_a_key] {
        let made = bank.create_for_client(new("breaking", "a"), YES).unwrap();
        let kept = bank.update_meta(&made.id, &patch).unwrap();
        assert!(Seen::from(&kept).read_only.is_some());
        assert!(bank.change_for_client(change(&kept, json!({ "title": "b" })), YES).is_err());
        assert!(bank.restore_for_client(&kept.id, 1, 1, YES).is_err());
        let copy = bank.copy_for_client(&kept.id, YES).unwrap();
        assert_eq!((copy.locked, copy.favorite, Seen::from(&copy).read_only), (false, None, None));
        bank.change_for_client(change(&copy, json!({ "title": "b" })), YES).unwrap();
        assert_eq!(bank.content_for_client(&kept.id, None).unwrap().content.unwrap()["title"], "a");
    }
    // The look, the logo and all that CG Studio makes.
    let studio = SaveGraphic { template_id: "playout/advisory".into(), ..super::super::tests::title(None, "x") };
    let studio = bank.save(&studio, "studio").unwrap();
    assert!(bank.copy_for_client(&studio.id, YES).is_err());
    assert!(bank.change_for_client(change(&studio, json!({ "title": "b" })), YES).is_err());
    assert!(bank.content_for_client(&studio.id, None).unwrap().content.is_none());
    for kind in ["logo", "station_id", "crawl", "scene", "clock", ""] {
        assert!(bank.create_for_client(new(kind, "a"), YES).is_err(), "{kind}");
    }
}

/// The key was revoked, or the client left, while the request waited.
#[test]
fn nothing_is_written_for_somebody_who_left() {
    let home = Home::new();
    let bank = home.bank();
    let made = bank.create_for_client(new("overlay", "a"), YES).unwrap();
    assert!(bank.create_for_client(new("overlay", "b"), NO).is_err());
    assert!(bank.change_for_client(change(&made, json!({ "title": "b" })), NO).is_err());
    assert!(bank.copy_for_client(&made.id, NO).is_err());
    assert!(bank.picture_from_client("a.svg", &picture(1), NO).is_err());
    let (all, count) = bank.seen_by_client(&ListFilter::default(), 9).unwrap();
    assert_eq!((count, all[0].version), (1, 1));
}

#[test]
fn texts_are_one_line_without_hidden_signs() {
    let home = Home::new();
    let bank = home.bank();
    let made = bank.create_for_client(new("overlay", " a\n<b>\u{202e}x\u{0}\u{200b}\u{61c}\u{ad}\u{180e}</b>  c "), YES).unwrap();
    assert_eq!((made.name.as_str(), &bank.content_for_client(&made.id, None).unwrap().content.unwrap()["title"]), ("a <b>x </b> c", &json!("a <b>x </b> c")));
    for bad in [json!({ "title": "\u{200b}" }), json!({ "title": "x".repeat(MAX_TEXT_CHARS + 1) }), json!({ "color": "red" }), json!({ "color": "#12345é" })] {
        assert!(bank.change_for_client(change(&made, bad.clone()), YES).is_err(), "{bad}");
    }
    // Nobody can set what is not theirs to set.
    for own in ["locked", "favorite", "template_id", "kind", "data"] {
        assert!(serde_json::from_value::<Change>(json!({ "id": "a", "version": 1, own: null })).is_err(), "{own}");
    }
}

fn picture(n: usize) -> String {
    let svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"100\" height=\"100\"><rect width=\"{n}\" height=\"9\"/></svg>");
    base64::Engine::encode(&base64::engine::general_purpose::STANDARD, svg)
}

#[test]
fn a_picture_passes_the_same_checks_and_there_is_an_end_to_them() {
    let home = Home::new();
    let bank = home.bank();
    let kept = bank.picture_from_client("C:\\Users\\someone\\a.svg", &picture(1), YES).unwrap();
    assert_eq!((kept.asset.source.as_str(), kept.asset.official), ("MCP: a.svg", false));
    let bad = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, "<svg xmlns=\"http://www.w3.org/2000/svg\"><script/></svg>");
    for refused in ["D:\\logo.png", "http://example.com/a.png", "", bad.as_str()] {
        assert!(bank.picture_from_client("a.svg", refused, YES).is_err(), "{refused}");
    }
    bank.with(|conn| {
        for i in 1..MAX_PICTURES {
            conn.execute("INSERT INTO asset(sha256, mime, width, height, has_alpha, source, official, bytes_path, created_at) VALUES (?1, 'image/png', 1, 1, 0, 'MCP: x', 0, 'x', 1)", [i.to_string()])?;
        }
        Ok(())
    })
    .unwrap();
    assert_eq!(bank.picture_from_client("a.svg", &picture(2), YES).unwrap_err().code, "too_many");
}

/// What the operator refuses goes only if nobody but a program ever had anything to do with it.
#[test]
fn a_refused_proposal_goes_and_what_the_operator_touched_stays() {
    let home = Home::new();
    let bank = home.bank();
    let made = || bank.create_for_client(new("overlay", "a"), YES).unwrap();
    let is_there = |id: &str| bank.get(id, None).unwrap().graphic.deleted_at.is_none();

    let only = made();
    let only = bank.change_for_client(change(&only, json!({ "title": "b" })), YES).unwrap();
    assert!(bank.delete_proposal(&only.id).unwrap() && !is_there(&only.id));
    assert!(!bank.delete_proposal(&only.id).unwrap(), "it has gone already");
    bank.undelete(&only.id).unwrap();
    assert!(is_there(&only.id));

    type Touch = fn(&Bank, &str);
    let touches: [(&str, Touch); 8] = [
        ("saved", |bank, id| {
            let mine = super::super::SaveGraphic { kind: "overlay".into(), template_id: "playout/overlay".into(), ..super::super::tests::title(Some(id), "mine") };
            bank.save(&mine, "operator").unwrap();
        }),
        ("saved as it was", |bank, id| {
            let is = bank.get(id, None).unwrap();
            let same = super::super::SaveGraphic {
                kind: is.graphic.kind.clone(), template_id: is.graphic.template_id.clone(), data: is.data, style: is.style,
                ..super::super::tests::title(Some(id), "other name")
            };
            assert_eq!(bank.save(&same, "operator").unwrap().current_version, is.content.version);
        }),
        ("an old version again", |bank, id| drop(bank.restore(id, 1).unwrap())),
        ("kept", |bank, id| bank.keep_proposal(id).unwrap()),
        ("in a folder", |bank, id| drop(bank.update_meta(id, &MetaPatch { folder: Some("Mine".into()), ..Default::default() }).unwrap())),
        ("on a key", |bank, id| drop(bank.update_meta(id, &MetaPatch { favorite: Some(Some(2)), ..Default::default() }).unwrap())),
        ("locked", |bank, id| drop(bank.update_meta(id, &MetaPatch { locked: Some(true), ..Default::default() }).unwrap())),
        ("on air", |bank, id| {
            let entry = super::super::OnAirEntry { graphic_id: id.into(), version: Some(1), layer: 38, action: "take".into(), requested_by: "operator".into(), approved_by: None, at: 1 };
            bank.log_onair(&entry).unwrap();
        }),
    ];
    for (what, touch) in touches {
        let graphic = made();
        touch(&bank, &graphic.id);
        assert!(!bank.delete_proposal(&graphic.id).unwrap() && is_there(&graphic.id), "{what}");
    }
}
