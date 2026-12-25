//! The graphics of the bar against an engine that keeps what is on its layers.

use super::air::{Air, AirGraphic, Shown, Station};
use super::bank::{Bank, GraphicContent, OnAirEntry, SaveGraphic};
use super::tests::Home;
use crate::amcp::{AmcpResponse, AmcpStatus};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

/// The engine, the bank and the screens.
struct World {
    home: Home,
    bank: Bank,
    state: parking_lot::Mutex<State>,
    /// Told when a command meets `hold`.
    held: Notify,
    release: Notify,
}

#[derive(Default)]
struct State {
    layers: BTreeMap<u16, (String, Value)>,
    /// What the engine was told, without the questions.
    orders: Vec<String>,
    questions: usize,
    /// The connection is gone.
    is_away: bool,
    /// The next order that starts like this gets no reply. `true`: it runs all the same.
    lose: Option<(&'static str, bool)>,
    /// Orders that start like this are refused with this code.
    refuse: Option<(&'static str, u16)>,
    /// The next order that starts like this waits for `release`.
    hold: Option<&'static str>,
    look: Option<Value>,
    log: Vec<(String, String, String)>,
    kept: Vec<Shown>,
    told: Vec<Vec<AirGraphic>>,
}

#[derive(Clone)]
struct Fake(Arc<World>);

fn reply(code: u16, body: &str) -> Result<AmcpResponse, String> {
    Ok(AmcpResponse { code, status: AmcpStatus::from_code(code), body: format!("{code} {body}") })
}

/// What one reader takes off an escaped text: the engine does it once, the page once more.
fn unescape(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        out.extend(if c == '\\' { chars.next() } else { Some(c) });
    }
    out
}

impl Fake {
    fn new() -> Self {
        let home = Home::new();
        let fake = Self(Arc::new(World {
            bank: home.bank(),
            home,
            state: parking_lot::Mutex::new(State::default()),
            held: Notify::new(),
            release: Notify::new(),
        }));
        fake.deploy(crate::caspar_config::TEMPLATE_OVERLAY);
        // The logo, the badge and the crawl. Nothing here may touch them.
        for (layer, page) in [(30, "playout/logo"), (32, "playout/advisory"), (33, "playout/crawl")] {
            fake.0.state.lock().layers.insert(layer, (page.into(), json!({ "layer": layer })));
        }
        fake
    }
    fn page(&self) -> PathBuf {
        self.0.home.0.join("template").join("playout").join("overlay.html")
    }
    fn deploy(&self, page: &str) {
        std::fs::create_dir_all(self.page().parent().unwrap()).unwrap();
        std::fs::write(self.page(), page).unwrap();
    }
    fn save(&self, kind: &str, title: &str) -> String {
        self.save_as(None, kind, title)
    }
    fn save_as(&self, id: Option<&str>, kind: &str, title: &str) -> String {
        let graphic = SaveGraphic {
            id: id.map(str::to_string),
            kind: kind.into(),
            name: format!("The {title}"),
            folder: String::new(),
            tags: vec![],
            template_id: "playout/overlay".into(),
            data: json!({ "title": title, "subtitle": if title.trim().is_empty() { "" } else { "sub" } }),
            style: json!({ "color": "#112233" }),
            note: String::new(),
            thumb_asset: None,
        };
        self.0.bank.save(&graphic, "operator").unwrap().id
    }
    fn state(&self) -> parking_lot::MutexGuard<'_, State> {
        self.0.state.lock()
    }
    fn orders(&self) -> Vec<String> {
        std::mem::take(&mut self.state().orders)
    }
    /// The titles that the picture has now, by layer.
    fn picture(&self) -> Vec<(u16, String)> {
        let state = self.state();
        state.layers.range(36..).map(|(layer, (_, data))| (*layer, data["title"].as_str().unwrap_or("").to_string())).collect()
    }
    /// The engine starts again: nothing is on any layer.
    fn restart(&self) {
        self.state().layers.clear();
    }

    fn run(&self, cmd: &str) -> Result<AmcpResponse, String> {
        let words: Vec<&str> = cmd.splitn(3, ' ').collect();
        let layer: u16 = words[1].strip_prefix("1-").expect(cmd).parse().unwrap();
        assert!((36..=38).contains(&layer), "another layer was touched: {cmd}");
        let mut state = self.state();
        match (words[0], words.get(2).and_then(|rest| rest.split(' ').next())) {
            ("CLEAR", None) => {
                state.layers.remove(&layer);
                reply(202, "CLEAR OK")
            }
            ("CG", Some(verb)) => {
                let data = words[2].split_once(if verb == "ADD" { " 1 \"playout/overlay\" 1 \"" } else { " 1 \"" });
                let data = data.map(|(_, data)| serde_json::from_str(&unescape(&unescape(data.strip_suffix('"').unwrap()))).unwrap());
                match verb {
                    "ADD" => {
                        state.layers.insert(layer, ("playout/overlay".into(), data.unwrap()));
                    }
                    _ if !state.layers.contains_key(&layer) => return reply(404, "CG ERROR"),
                    "UPDATE" => state.layers.get_mut(&layer).unwrap().1 = data.unwrap(),
                    // The page stays, and shows nothing.
                    "STOP" => state.layers.get_mut(&layer).unwrap().1 = Value::Null,
                    other => panic!("{other} is not for the graphics"),
                }
                reply(202, "CG OK")
            }
            _ => panic!("{cmd} is not for the graphics"),
        }
    }

    /// As CasparCG 2.5 answers: the whole channel.
    fn channel(&self) -> String {
        let layers: String = self
            .state()
            .layers
            .iter()
            .map(|(n, (page, _))| {
                let producer = if page.starts_with("playout/") { "html" } else { "image" };
                format!("<layer_{n}><background><producer>empty</producer></background><foreground><file><path>file://C:/CasparCG/template/{page}.html</path></file><producer>{producer}</producer></foreground></layer_{n}>")
            })
            .collect();
        format!("INFO OK\r\n<?xml version=\"1.0\"?>\n<channel><stage><layer>{layers}</layer></stage></channel>")
    }
}

impl Station for Fake {
    async fn send(&self, cmd: String) -> Result<AmcpResponse, String> {
        crate::amcp::validate_amcp_command(&cmd)?;
        if self.state().is_away {
            return Err("connection lost".into());
        }
        if cmd.starts_with("INFO") {
            self.state().questions += 1;
            return match cmd.as_str() {
                "INFO PATHS" => reply(201, &format!("INFO PATHS OK\r\n<paths><template-path>{}</template-path></paths>", self.0.home.0.join("template").display())),
                _ => reply(201, &self.channel()),
            };
        }
        let mut words = cmd.split(' ');
        let text = match words.next().unwrap() {
            "CLEAR" => format!("CLEAR {}", &cmd[8..]),
            _ => {
                let layer = &words.next().unwrap()[2..];
                format!("{} {layer}", words.next().unwrap())
            }
        };
        let is_held = {
            let mut state = self.state();
            state.orders.push(text.clone());
            state.hold.take_if(|start| text.starts_with(*start)).is_some()
        };
        if is_held {
            self.0.held.notify_one();
            self.0.release.notified().await;
        }
        let refused = self.state().refuse.filter(|(start, _)| text.starts_with(start));
        if let Some((_, code)) = refused {
            return reply(code, "ERROR");
        }
        let lost = self.state().lose.take_if(|(start, _)| text.starts_with(*start));
        match lost {
            Some((_, false)) => Err("the reply was lost".into()),
            Some((_, true)) => self.run(&cmd).and(Err("the reply was lost".into())),
            None => self.run(&cmd),
        }
    }
    async fn content(&self, id: String, version: Option<i64>) -> Result<GraphicContent, String> {
        self.0.bank.get(&id, version).map_err(|e| e.to_string())
    }
    async fn look(&self) -> Option<Value> {
        self.state().look.clone()
    }
    fn log(&self, entry: OnAirEntry) {
        self.0.bank.log_onair(&entry).unwrap_or(());
        self.state().log.push((entry.action, entry.graphic_id, entry.requested_by));
    }
    fn changed(&self, kept: Vec<Shown>, on_air: Vec<AirGraphic>) {
        let mut state = self.state();
        state.kept = kept;
        state.told.push(on_air);
    }
}

const LEFT: Duration = Duration::from_millis(900);

async fn take(air: &Air, fake: &Fake, id: &str) -> Result<super::air::Taken, String> {
    air.take(fake, id.into(), None, "operator").await
}
fn titles(air: &Air) -> Vec<(u16, String)> {
    air.on_air().into_iter().map(|g| (g.layer, g.title)).collect()
}
fn one(layer: u16, title: &str) -> Vec<(u16, String)> {
    vec![(layer, title.to_string())]
}
/// Aether starts again with the checkpoint it left, read from its JSON.
fn relaunched(fake: &Fake) -> Air {
    let kept = serde_json::to_string(&fake.state().kept).unwrap();
    Air::new(serde_json::from_str(&kept).unwrap())
}

#[tokio::test]
async fn a_take_goes_up_and_is_told_kept_and_logged() {
    let (fake, air) = (Fake::new(), Air::default());
    let title = "\"Νέα\" \\ <b>&</b>\u{85}\n τώρα";
    let id = fake.save("lower_third", title);
    let taken = air.take(&fake, id.clone(), None, " Νίκος\r\n").await.unwrap();
    assert!(taken.replaced.is_none());
    let graphic = taken.graphic;
    assert_eq!((graphic.layer, graphic.version, graphic.kind.as_str(), graphic.requested_by.as_str()), (36, 1, "lower_third", "Νίκος"));
    assert_eq!(graphic.name, format!("The {title}"));
    // The text arrives as it was written, on one line.
    assert_eq!(fake.state().layers[&36].1, json!({
        "kind": "lower_third", "title": "\"Νέα\" \\ <b>&</b> τώρα", "subtitle": "sub", "color": "#112233", "version": 1, "look": {},
    }));
    assert_eq!(fake.orders(), ["ADD 36"]);
    assert_eq!(air.on_air(), std::slice::from_ref(&graphic));
    let state = fake.state();
    assert_eq!(state.told, [vec![graphic.clone()]]);
    assert_eq!(state.kept[0].graphic, graphic);
    assert_eq!(state.log, [("take".to_string(), id, "Νίκος".to_string())]);
    let wire = serde_json::to_value(&graphic).unwrap();
    let mut keys: Vec<_> = wire.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["id", "kind", "layer", "name", "requestedBy", "since", "title", "version"]);
}

#[tokio::test]
async fn one_graphic_on_each_layer_and_the_other_layers_are_never_touched() {
    let (fake, air) = (Fake::new(), Air::default());
    let before = fake.state().layers.clone();
    for (kind, layer) in [("lower_third", 36), ("breaking", 37), ("clock", 38), ("next_up", 36), ("tag", 38)] {
        assert_eq!(take(&air, &fake, &fake.save(kind, kind)).await.unwrap().graphic.layer, layer);
    }
    assert_eq!(titles(&air), [(36, "next_up".into()), (37, "breaking".into()), (38, "tag".into())]);
    // The engine and the record say the same; `Fake::run` refuses any other layer and verb.
    assert_eq!(fake.picture(), titles(&air));
    fake.orders();
    for kind in ["logo", "station_id", "crawl"] {
        let why = take(&air, &fake, &fake.save(kind, kind)).await.unwrap_err();
        assert!(why.contains("not a graphic of the bar"), "{why}");
    }
    for layer in [10, 30, 32, 33, 35, 39] {
        assert!(air.down(&fake, layer).await.is_err());
    }
    assert!(fake.orders().is_empty());
    let down = air.all_down(&fake, false).await.unwrap();
    assert_eq!(down.len(), 3);
    assert!(air.on_air().is_empty());
    tokio::time::sleep(LEFT).await;
    assert_eq!(fake.state().layers, before, "the logo, the badge and the crawl are as they were");
    assert!(air.all_down(&fake, false).await.unwrap().is_empty());
}

#[tokio::test]
async fn the_same_kind_changes_in_place_and_another_kind_loads_its_page() {
    let (fake, air) = (Fake::new(), Air::default());
    let a = fake.save("lower_third", "a");
    let first = take(&air, &fake, &a).await.unwrap().graphic;
    // Once more, by a hand that pressed twice.
    let again = take(&air, &fake, &a).await.unwrap();
    assert_eq!((again.graphic, again.replaced), (first.clone(), None));
    // A new version of itself, and then the old one again.
    fake.save_as(Some(&a), "lower_third", "a2");
    let newer = take(&air, &fake, &a).await.unwrap();
    assert_eq!((newer.graphic.title.as_str(), newer.replaced), ("a2", Some(first)));
    let older = air.take(&fake, a, Some(1), "operator").await.unwrap();
    assert_eq!((older.graphic.title.as_str(), older.graphic.version, older.replaced.unwrap().version), ("a", 1, 2));
    take(&air, &fake, &fake.save("lower_third", "b")).await.unwrap();
    assert_eq!(fake.orders(), ["ADD 36", "UPDATE 36", "UPDATE 36", "UPDATE 36", "UPDATE 36"]);
    let next = take(&air, &fake, &fake.save("next_up", "c")).await.unwrap();
    assert_eq!(next.replaced.unwrap().title, "b");
    assert_eq!(fake.orders(), ["ADD 36"]);
    assert_eq!(fake.picture(), one(36, "c"));
    let actions: Vec<_> = fake.state().log.iter().map(|(action, ..)| action.clone()).collect();
    assert_eq!(actions, ["take", "replace", "replace", "replace", "replace"]);

    // Something else emptied the layer: the update finds nothing, and the page is loaded.
    fake.state().layers.remove(&36);
    take(&air, &fake, &fake.save("next_up", "d")).await.unwrap();
    assert_eq!(fake.orders(), ["UPDATE 36", "ADD 36"]);
    assert_eq!(fake.picture(), one(36, "d"));
}

#[tokio::test]
async fn two_takes_at_the_same_moment_leave_one_and_the_record_says_which() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b) = (fake.save("lower_third", "a"), fake.save("next_up", "b"));
    fake.state().hold = Some("ADD 36");
    let (one, two, ()) = tokio::join!(take(&air, &fake, &a), take(&air, &fake, &b), async {
        fake.0.held.notified().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fake.state().orders, ["ADD 36"], "the second waits for the first");
        fake.0.release.notify_one();
    });
    assert!(one.unwrap().replaced.is_none());
    assert_eq!(two.unwrap().replaced.unwrap().title, "a");
    assert_eq!(titles(&air), self::one(36, "b"));
    assert_eq!(fake.picture(), titles(&air));
}

#[tokio::test]
async fn a_down_clears_the_layer_later_but_never_what_came_meanwhile() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b) = (fake.save("lower_third", "a"), fake.save("lower_third", "b"));
    take(&air, &fake, &a).await.unwrap();
    assert_eq!(air.down(&fake, 36).await.unwrap().unwrap().title, "a");
    assert_eq!(fake.orders(), ["ADD 36", "STOP 36"]);
    assert!(air.on_air().is_empty());
    tokio::time::sleep(Duration::from_millis(300)).await;
    // The page that is leaving is not updated: it was told to go.
    assert!(take(&air, &fake, &b).await.unwrap().replaced.is_none());
    tokio::time::sleep(LEFT).await;
    assert_eq!(fake.orders(), ["ADD 36"]);
    assert_eq!(fake.picture(), one(36, "b"));

    // A take that fails in that time is not something that came.
    air.down(&fake, 36).await.unwrap();
    fake.state().refuse = Some(("ADD", 501));
    assert!(take(&air, &fake, &a).await.unwrap_err().contains("501"));
    tokio::time::sleep(LEFT).await;
    assert_eq!(fake.orders(), ["STOP 36", "ADD 36", "CLEAR 36"]);
    assert_eq!(air.down(&fake, 36).await.unwrap(), None);
    assert!(fake.orders().is_empty());
}

#[tokio::test]
async fn all_down_or_stop_during_a_take_comes_after_it() {
    for is_stop in [false, true] {
        let (fake, air) = (Fake::new(), Air::default());
        let id = fake.save("breaking", "a");
        fake.state().hold = Some("ADD 37");
        let (taken, down, ()) = tokio::join!(take(&air, &fake, &id), air.all_down(&fake, is_stop), async {
            fake.0.held.notified().await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            fake.0.release.notify_one();
        });
        assert_eq!(taken.unwrap().graphic, down.unwrap()[0]);
        assert_eq!(fake.orders(), ["ADD 37", "STOP 37"]);
        assert!(air.on_air().is_empty() && fake.state().kept.is_empty());
        tokio::time::sleep(LEFT).await;
        assert!(fake.picture().is_empty());
    }
}

#[tokio::test]
async fn a_take_without_a_reply_is_not_on_air() {
    for did_run in [false, true] {
        let (fake, air) = (Fake::new(), Air::default());
        let (a, b) = (fake.save("lower_third", "a"), fake.save("next_up", "b"));
        fake.state().lose = Some(("ADD", did_run));
        assert!(take(&air, &fake, &a).await.unwrap_err().contains("did not answer"));
        assert!(air.on_air().is_empty() && fake.state().log.is_empty() && fake.state().told.is_empty());
        // Back again: what nobody knows of goes away.
        air.reconcile(&fake).await;
        assert!(fake.picture().is_empty() && air.on_air().is_empty());
        // Without a reconnect, all down reaches it too.
        fake.state().lose = Some(("ADD", did_run));
        take(&air, &fake, &a).await.unwrap_err();
        air.all_down(&fake, false).await.unwrap();
        tokio::time::sleep(LEFT).await;
        assert!(fake.picture().is_empty());

        // In the place of another one: that one is still the answer, and the engine is put right.
        take(&air, &fake, &a).await.unwrap();
        fake.state().lose = Some(("ADD", did_run));
        take(&air, &fake, &b).await.unwrap_err();
        assert_eq!(titles(&air), one(36, "a"));
        air.reconcile(&fake).await;
        assert_eq!(fake.picture(), one(36, "a"));
        fake.orders();
        air.reconcile(&fake).await;
        assert!(fake.orders().is_empty());
    }
}

#[tokio::test]
async fn an_engine_that_is_away_changes_nothing_but_stop_is_remembered() {
    let (fake, air) = (Fake::new(), Air::default());
    let id = fake.save("overlay", "a");
    take(&air, &fake, &id).await.unwrap();
    let kept = fake.state().kept.clone();
    fake.state().is_away = true;
    assert!(take(&air, &fake, &fake.save("breaking", "b")).await.is_err());
    assert!(air.down(&fake, 38).await.is_err());
    assert!(air.all_down(&fake, false).await.is_err());
    air.reconcile(&fake).await;
    assert_eq!((titles(&air), fake.state().kept.clone()), (one(38, "a"), kept));

    assert_eq!(air.all_down(&fake, true).await.unwrap().len(), 1);
    assert!(air.on_air().is_empty() && fake.state().kept.is_empty());
    fake.state().is_away = false;
    air.reconcile(&fake).await;
    assert!(fake.picture().is_empty(), "the graphic of before the STOP goes at the reconnect");
}

#[tokio::test]
async fn an_engine_that_started_again_gets_what_was_up_once() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
    let before = air.on_air();
    fake.restart();
    fake.orders();
    air.reconcile(&fake).await;
    assert_eq!(fake.orders(), ["ADD 36", "ADD 38"]);
    air.reconcile(&fake).await;
    assert!(fake.orders().is_empty());
    assert_eq!(air.on_air(), before, "since then, and not since the restart");
    assert_eq!(fake.picture(), titles(&air));
    // What came down before the restart stays down, and the clear of that down comes to nothing.
    air.down(&fake, 36).await.unwrap();
    fake.restart();
    air.reconcile(&fake).await;
    assert_eq!(fake.picture(), one(38, "c"));
    take(&air, &fake, &fake.save("lower_third", "new")).await.unwrap();
    tokio::time::sleep(LEFT).await;
    assert_eq!(fake.picture(), [(36, "new".to_string()), (38, "c".to_string())]);
}

#[tokio::test]
async fn aether_that_started_again_knows_what_is_up_and_sends_nothing() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "a")).await.unwrap();
    let before = air.on_air();
    fake.orders();

    let air = relaunched(&fake);
    assert!(air.on_air().is_empty(), "nobody has asked the engine yet");
    air.reconcile(&fake).await;
    assert!(fake.orders().is_empty());
    assert_eq!(air.on_air(), before);
    assert_eq!(*fake.state().told.last().unwrap(), before, "the screens hear of it");
    // It is really known: the next one changes in place, and it comes down.
    take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
    air.down(&fake, 37).await.unwrap();
    assert_eq!(fake.orders(), ["UPDATE 37", "STOP 37"]);

    // Both started again.
    take(&air, &fake, &fake.save("breaking", "c")).await.unwrap();
    fake.restart();
    fake.orders();
    let air = relaunched(&fake);
    air.reconcile(&fake).await;
    air.reconcile(&fake).await;
    assert_eq!(fake.orders(), ["ADD 37"]);
    assert_eq!(titles(&air), one(37, "c"));
}

#[tokio::test]
async fn a_graphic_waits_for_an_engine_that_is_lost_while_it_comes_back() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "a")).await.unwrap();
    for did_run in [false, true] {
        fake.restart();
        fake.state().lose = Some(("ADD", did_run));
        air.reconcile(&fake).await;
        assert!(air.on_air().is_empty(), "not known to be on air");
        assert_eq!(fake.state().kept.len(), 1);
        air.reconcile(&fake).await;
        assert_eq!((titles(&air), fake.picture()), (one(37, "a"), one(37, "a")));
    }
}

#[tokio::test]
async fn a_bank_that_cannot_be_read_stops_only_the_take() {
    let (fake, air) = (Fake::new(), Air::default());
    let id = fake.save("lower_third", "a");
    take(&air, &fake, &id).await.unwrap();
    let before = fake.state().layers.clone();
    fake.orders();
    // The same engine and record, with a bank whose folder cannot be made.
    let blocked = Fake::new();
    std::fs::write(blocked.0.home.folder(), "a file").unwrap();
    blocked.state().layers = before.clone();
    let why = take(&air, &blocked, &id).await.unwrap_err();
    assert!(why.contains("graphics bank cannot be used"), "{why}");
    assert!(blocked.orders().is_empty());
    assert_eq!(blocked.state().layers, before);
    assert_eq!(titles(&air), one(36, "a"));
    // It comes back after a restart, and goes down, without the bank.
    blocked.restart();
    air.reconcile(&blocked).await;
    assert_eq!(blocked.picture(), one(36, "a"));
    assert!(air.down(&blocked, 36).await.unwrap().is_some());

    assert!(take(&air, &fake, "no-such-id").await.is_err());
    fake.0.bank.delete(&id).unwrap();
    assert!(take(&air, &fake, &id).await.unwrap_err().contains("deleted"));
    assert!(take(&air, &fake, &fake.save("lower_third", " ")).await.unwrap_err().contains("no text"));
    assert!(fake.orders().is_empty());
}

#[tokio::test]
async fn older_files_in_the_template_folder_stop_the_take_with_what_to_do() {
    let (fake, air) = (Fake::new(), Air::default());
    let id = fake.save("lower_third", "a");
    let of_another_version = "<html><head><meta name=\"aether-template\" content=\"overlay-old\">";
    for page in [None, Some(""), Some(of_another_version), Some(crate::caspar_config::TEMPLATE_CRAWL)] {
        match page {
            Some(page) => fake.deploy(page),
            None => std::fs::remove_file(fake.page()).unwrap(),
        }
        let why = take(&air, &fake, &id).await.unwrap_err();
        assert!(why.contains("«Deploy templates»") && why.contains("overlay.html"), "{why}");
        assert!(fake.orders().is_empty() && air.on_air().is_empty() && fake.state().told.is_empty());
    }
    fake.deploy(crate::caspar_config::TEMPLATE_OVERLAY);
    take(&air, &fake, &id).await.unwrap();

    // The engine that comes back has older files: the record does not say that it is on air.
    fake.restart();
    fake.deploy("");
    fake.orders();
    air.reconcile(&fake).await;
    assert!(fake.orders().is_empty() && air.on_air().is_empty() && fake.state().kept.is_empty());

    // The engine does not find a page that the disk has.
    fake.deploy(crate::caspar_config::TEMPLATE_OVERLAY);
    fake.state().refuse = Some(("ADD", 404));
    assert!(take(&air, &fake, &id).await.unwrap_err().contains("«Deploy templates»"));
    assert!(air.on_air().is_empty());
}

#[tokio::test]
async fn the_page_hears_where_the_badge_is_and_when_it_moves() {
    let (fake, air) = (Fake::new(), Air::default());
    fake.state().look = Some(json!({ "anchor": "bottom-left", "topOffsetPx": 90, "ratingSize": 70, "logoSize": null, "wordmark": "x", "logoTopPx": { "a": 1 } }));
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    let look = |fake: &Fake| fake.state().layers[&36].1["look"].clone();
    assert_eq!(look(&fake), json!({ "anchorPosition": "bottom-left", "topOffsetPx": 90, "badgeSizePx": 70 }));
    air.reconcile(&fake).await;
    assert_eq!(fake.orders(), ["ADD 36"]);
    fake.state().look = Some(json!({ "anchorPosition": "top-right", "wordmark": "y" }));
    air.reconcile(&fake).await;
    air.reconcile(&fake).await;
    assert_eq!(fake.orders(), ["UPDATE 36"]);
    assert_eq!(look(&fake), json!({ "anchorPosition": "top-right" }));
    assert_eq!(fake.picture(), one(36, "a"));
}

#[tokio::test]
async fn a_layer_that_somebody_else_uses_is_left_alone() {
    let (fake, air) = (Fake::new(), Air::default());
    fake.state().layers.insert(37, ("a picture".into(), Value::Null));
    air.reconcile(&fake).await;
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    fake.state().layers.insert(36, ("playout/other".into(), Value::Null));
    fake.orders();
    air.reconcile(&fake).await;
    air.all_down(&fake, true).await.unwrap();
    assert!(fake.orders().is_empty() && air.on_air().is_empty());
    assert_eq!(fake.state().layers.len(), 5);
}

#[tokio::test]
async fn without_an_answer_about_the_layers_nothing_is_sent_or_claimed() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    fake.orders();
    let air = relaunched(&fake);
    fake.state().is_away = true;
    air.reconcile(&fake).await;
    assert!(air.on_air().is_empty());
    fake.state().is_away = false;
    assert!(fake.orders().is_empty());
    air.reconcile(&fake).await;
    assert_eq!(titles(&air), one(36, "a"));
}
