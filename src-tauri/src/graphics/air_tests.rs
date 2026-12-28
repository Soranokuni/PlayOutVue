//! The graphics of the bar against an engine that keeps what is on its layers.

use super::air::{Air, AirGraphic, By, Shown, Station};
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
    /// How long the next `INFO PATHS` takes, in milliseconds.
    slow_paths: i64,
    /// The connection is gone.
    is_away: bool,
    /// The next order that starts like this gets no reply. `true`: it runs all the same.
    lose: Option<(&'static str, bool)>,
    /// Orders that start like this are refused with this code.
    refuse: Option<(&'static str, u16)>,
    /// The next order that starts like this waits for `release`.
    hold: Option<&'static str>,
    /// The answers to the next questions about a layer: `Some` is what comes back instead.
    odd_answers: Vec<Option<&'static str>>,
    /// The pauses that were asked for. None of them takes time.
    pauses: Vec<Duration>,
    /// The next pause waits for `release`.
    hold_pause: bool,
    look: Option<Value>,
    log: Vec<(String, String, String)>,
    /// Who said yes, in the order of `log`.
    approved: Vec<Option<String>>,
    kept: Vec<Shown>,
    /// How many times the checkpoint was given something.
    keeps: usize,
    /// How far the clock of the PC is ahead of the real one, in milliseconds.
    clock: i64,
    /// The number of the connection.
    connection: u64,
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
            state: parking_lot::Mutex::new(State { connection: 1, ..State::default() }),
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
        // A test that asks for it twice in one statement would wait for itself for ever.
        self.0.state.try_lock_for(LIMIT).expect("the state of the fake is held")
    }
    fn orders(&self) -> Vec<String> {
        std::mem::take(&mut self.state().orders)
    }
    /// The titles that the picture has now, by layer.
    fn picture(&self) -> Vec<(u16, String)> {
        let state = self.state();
        state.layers.range(36..).map(|(layer, (_, data))| (*layer, data["title"].as_str().unwrap_or("").to_string())).collect()
    }
    /// The engine starts again: nothing is on any layer, and the connection is a new one.
    fn restart(&self) {
        let mut state = self.state();
        state.layers.clear();
        state.connection += 1;
    }
    fn pass(&self, time: i64) {
        self.state().clock += time;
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
            let mut state = self.state();
            state.questions += 1;
            if cmd == "INFO PATHS" {
                let took = std::mem::take(&mut state.slow_paths);
                state.clock += took;
            }
            drop(state);
            return match cmd.as_str() {
                "INFO PATHS" => reply(201, &format!("INFO PATHS OK\r\n<paths><template-path>{}</template-path></paths>", self.0.home.0.join("template").display())),
                _ => {
                    let odd = if self.state().odd_answers.is_empty() { None } else { self.state().odd_answers.remove(0) };
                    match odd {
                        Some(answer) => reply(201, answer),
                        None => reply(201, &self.channel()),
                    }
                }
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
        let mut state = self.state();
        state.approved.push(entry.approved_by);
        state.log.push((entry.action, entry.graphic_id, entry.requested_by));
    }
    fn keep(&self, kept: Vec<Shown>) {
        let mut state = self.state();
        state.kept = kept;
        state.keeps += 1;
    }
    fn changed(&self, on_air: Vec<AirGraphic>) {
        self.state().told.push(on_air);
    }
    fn connection(&self) -> u64 {
        self.state().connection
    }
    fn now(&self) -> i64 {
        super::bank::now_ms() + self.state().clock
    }
    async fn wait(&self, time: Duration) {
        let is_held = {
            let mut state = self.state();
            state.pauses.push(time);
            std::mem::take(&mut state.hold_pause)
        };
        if is_held {
            self.0.held.notify_one();
            self.0.release.notified().await;
        }
    }
}

const SECOND: i64 = 1000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;
const LEFT: Duration = Duration::from_millis(900);
/// Nothing here takes this long: a test that waits for something that never comes fails.
const LIMIT: Duration = Duration::from_secs(10);

async fn in_time<T>(work: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(LIMIT, work).await.expect("it waits for something that never comes")
}

async fn take(air: &Air, fake: &Fake, id: &str) -> Result<super::air::Taken, String> {
    air.take(fake, id.into(), None, "operator").await.map_err(|not| not.message)
}
fn titles(air: &Air) -> Vec<(u16, String)> {
    air.on_air().into_iter().map(|g| (g.layer, g.title)).collect()
}
fn one(layer: u16, title: &str) -> Vec<(u16, String)> {
    vec![(layer, title.to_string())]
}
/// A heartbeat that the engine answered, and whether it started a check.
async fn seen(air: &Air, fake: &Fake) -> bool {
    let before = fake.state().questions;
    air.seen(fake).await;
    fake.state().questions != before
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
    assert!(taken.replaced.is_empty() && taken.still_up.is_none());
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
    // The breaking news took the place of the title, and the next title took it back.
    assert_eq!(titles(&air), [(36, "next_up".into()), (38, "tag".into())]);
    tokio::time::sleep(LEFT).await;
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
    assert_eq!(down.len(), 2);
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
    assert_eq!((again.graphic, again.replaced), (first.clone(), vec![]));
    // A new version of itself, and then the old one again.
    fake.save_as(Some(&a), "lower_third", "a2");
    let newer = take(&air, &fake, &a).await.unwrap();
    assert_eq!((newer.graphic.title.as_str(), newer.replaced), ("a2", vec![first]));
    let older = air.take(&fake, a, Some(1), "operator").await.unwrap();
    assert_eq!((older.graphic.title.as_str(), older.graphic.version, older.replaced[0].version), ("a", 1, 2));
    take(&air, &fake, &fake.save("lower_third", "b")).await.unwrap();
    assert_eq!(fake.orders(), ["ADD 36", "UPDATE 36", "UPDATE 36", "UPDATE 36", "UPDATE 36"]);
    let next = take(&air, &fake, &fake.save("next_up", "c")).await.unwrap();
    assert_eq!(next.replaced[0].title, "b");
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
    assert!(one.unwrap().replaced.is_empty());
    assert_eq!(two.unwrap().replaced[0].title, "a");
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
    assert!(take(&air, &fake, &b).await.unwrap().replaced.is_empty());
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

        // In the place of another one: the one asked for last is there after the next check, and the
        // older one never comes back over it.
        take(&air, &fake, &a).await.unwrap();
        fake.state().log.clear();
        fake.state().lose = Some(("ADD", did_run));
        take(&air, &fake, &b).await.unwrap_err();
        assert!(air.on_air().is_empty() && fake.state().log.is_empty(), "nobody knows which one is up");
        air.reconcile(&fake).await;
        assert_eq!((fake.picture(), titles(&air)), (one(36, "b"), one(36, "b")));
        assert_eq!(fake.state().log.len(), 1);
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
    air.reconcile(&fake).await;
    // It stays in the record, but nobody can say that it is on air.
    assert_eq!((titles(&air), fake.state().kept.clone()), (vec![], kept));

    assert!(air.all_down(&fake, true).await.unwrap().is_empty());
    assert!(air.on_air().is_empty() && fake.state().kept.is_empty());
    fake.state().is_away = false;
    air.reconcile(&fake).await;
    assert!(fake.picture().is_empty(), "the graphic of before the STOP goes at the reconnect");
}

#[tokio::test]
async fn a_down_without_a_reply_is_done_by_the_next_heartbeat_and_nothing_comes_back() {
    // The order ran, it did not, or the engine went away and started again.
    for case in ["ran", "did not run", "restart"] {
        for all in [false, true] {
            let (fake, air) = (Fake::new(), Air::default());
            take(&air, &fake, &fake.save("breaking", "a")).await.unwrap();
            fake.orders();
            fake.state().lose = Some(("STOP", case == "ran"));
            let is_down = if all { air.all_down(&fake, false).await.is_ok() } else { air.down(&fake, 37).await.is_ok() };
            assert!(!is_down, "{case}: the operator hears that it is not known");
            assert_eq!(titles(&air), one(37, "a"), "{case}");
            assert!(fake.state().kept.is_empty(), "{case}: nor does an Aether that starts again bring it back");
            if case == "restart" {
                fake.restart();
            } else {
                fake.state().connection += 1;
            }
            assert!(seen(&air, &fake).await);
            assert!(titles(&air).is_empty(), "{case}");
            assert!(!fake.orders().iter().any(|order| order.starts_with("ADD")), "{case}");
            tokio::time::sleep(LEFT).await;
            assert!(fake.picture().is_empty(), "{case}");
            // It can go up again, and then it stays.
            take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
            fake.restart();
            seen(&air, &fake).await;
            assert_eq!((titles(&air), fake.picture()), (one(37, "b"), one(37, "b")));
        }
    }
}

#[tokio::test]
async fn a_graphic_that_is_taken_after_a_down_without_a_reply_stays() {
    let (fake, air) = (Fake::new(), Air::default());
    let id = fake.save("clock", "c");
    take(&air, &fake, &id).await.unwrap();
    fake.state().lose = Some(("STOP", false));
    assert!(air.down(&fake, 38).await.is_err());
    take(&air, &fake, &id).await.unwrap();
    assert_eq!(fake.state().kept.len(), 1);
    fake.state().connection += 1;
    seen(&air, &fake).await;
    assert_eq!((titles(&air), fake.picture()), (one(38, "c"), one(38, "c")));
}

#[tokio::test]
async fn a_layer_that_was_not_told_about_is_asked_again_by_a_later_heartbeat() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
    fake.state().connection += 1;
    fake.state().odd_answers = vec![Some("INFO OK\r\n<channel><stage>"); 12];
    assert!(seen(&air, &fake).await);
    assert!(titles(&air).is_empty());
    fake.orders();
    fake.pass(5 * SECOND);
    assert!(!seen(&air, &fake).await, "not each time");
    fake.pass(30 * SECOND);
    assert!(seen(&air, &fake).await);
    assert_eq!(titles(&air), one(38, "c"));
    assert!(fake.orders().is_empty());
    fake.pass(HOUR);
    assert!(!seen(&air, &fake).await);
}

#[tokio::test]
async fn a_second_reply_that_is_lost_does_not_leave_a_graphic_that_nobody_sees() {
    async fn later(air: &Air, fake: &Fake) {
        for _ in 0..8 {
            fake.pass(5 * SECOND);
            air.seen(fake).await;
        }
        tokio::time::sleep(LEFT).await;
        assert_eq!(titles(air), fake.picture(), "the bar and the picture agree");
        fake.orders();
        fake.pass(HOUR);
        assert!(!seen(air, fake).await, "and then nobody asks any more");
        assert!(fake.orders().is_empty());
    }
    // The down is lost while a check waits for an answer about the layer.
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
    {
        let mut state = fake.state();
        state.connection += 1;
        state.odd_answers = vec![Some("INFO OK\r\n<channel><stage>"); 3];
        state.hold_pause = true;
        state.lose = Some(("STOP", false));
    }
    let meanwhile = async {
        fake.0.held.notified().await;
        assert!(air.down(&fake, 38).await.is_err());
        fake.0.release.notify_one();
    };
    in_time(async { tokio::join!(air.seen(&fake), meanwhile) }).await;
    later(&air, &fake).await;
    assert!(fake.picture().is_empty());

    // The engine started again, and the reply to the page that comes back is lost.
    for did_run in [false, true] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
        fake.restart();
        fake.state().lose = Some(("ADD", did_run));
        air.seen(&fake).await;
        later(&air, &fake).await;
        assert_eq!(fake.picture(), one(38, "c"), "{did_run}");
    }

    // STOP, and the clear that follows it.
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
    fake.state().lose = Some(("STOP", false));
    air.all_down(&fake, true).await.unwrap();
    fake.state().lose = Some(("CLEAR", false));
    tokio::time::sleep(LEFT).await;
    later(&air, &fake).await;
    assert!(fake.picture().is_empty());

    // Aether starts again after a down without a reply, and its clear is lost.
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
    fake.state().lose = Some(("STOP", false));
    assert!(air.down(&fake, 37).await.is_err());
    let air = relaunched(&fake);
    fake.state().lose = Some(("CLEAR", false));
    air.reconcile(&fake).await;
    assert_eq!(fake.picture(), one(37, "b"));
    later(&air, &fake).await;
    assert!(fake.picture().is_empty());
}

#[tokio::test]
async fn a_down_that_is_never_answered_is_not_sent_with_each_heartbeat() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
    fake.state().lose = Some(("STOP", false));
    assert!(air.down(&fake, 37).await.is_err());
    fake.state().connection += 1;
    fake.orders();
    for _ in 0..60 {
        fake.state().lose = Some(("STOP", false));
        fake.pass(5 * SECOND);
        air.seen(&fake).await;
    }
    assert_eq!(fake.orders(), vec!["STOP 37"; 10], "every 30 s, for 5 minutes");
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
    assert!(fake.orders().is_empty() && air.on_air().is_empty());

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

type KindAndLayer = (&'static str, u16);
const PAIRS: [(KindAndLayer, KindAndLayer); 2] = [(("lower_third", 36), ("breaking", 37)), (("breaking", 37), ("next_up", 36))];

#[tokio::test]
async fn a_title_and_breaking_news_take_the_place_of_each_other() {
    for ((kind, layer), (next_kind, next_layer)) in PAIRS {
        let (fake, air) = (Fake::new(), Air::default());
        let (a, b) = (fake.save(kind, "a"), fake.save(next_kind, "b"));
        take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
        let first = take(&air, &fake, &a).await.unwrap().graphic;
        fake.orders();
        fake.state().log.clear();
        let taken = air.take(&fake, b.clone(), None, "Νίκος").await.unwrap();
        // First the new one is confirmed, then the other goes; the corner has nothing to do with it.
        assert_eq!(fake.orders(), [format!("ADD {next_layer}"), format!("STOP {layer}")]);
        assert_eq!((taken.graphic.layer, taken.replaced, taken.still_up), (next_layer, vec![first], None));
        assert_eq!(titles(&air), [(next_layer, "b".into()), (38, "c".into())]);
        let by = "Νίκος".to_string();
        assert_eq!(fake.state().log, [("take".into(), b, by.clone()), ("down".into(), a, by)]);
        assert_eq!(fake.state().kept.len(), 2);
        tokio::time::sleep(LEFT).await;
        assert_eq!(fake.picture(), titles(&air));
    }
}

#[tokio::test]
async fn nothing_comes_between_a_take_and_the_down_that_it_makes() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b, c) = (fake.save("lower_third", "a"), fake.save("breaking", "b"), fake.save("next_up", "c"));
    take(&air, &fake, &a).await.unwrap();
    fake.orders();
    fake.state().hold = Some("STOP 36");
    let (second, third, ()) = tokio::join!(take(&air, &fake, &b), take(&air, &fake, &c), async {
        tokio::time::timeout(Duration::from_secs(5), fake.0.held.notified()).await.expect("the take lowers the other");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fake.state().orders, ["ADD 37", "STOP 36"], "the third waits for both");
        fake.0.release.notify_one();
    });
    assert_eq!(second.unwrap().replaced[0].title, "a");
    assert_eq!(third.unwrap().replaced[0].title, "b");
    assert_eq!(fake.orders(), ["ADD 37", "STOP 36", "ADD 36", "STOP 37"]);
    tokio::time::sleep(LEFT).await;
    assert_eq!((titles(&air), fake.picture()), (one(36, "c"), one(36, "c")), "no late clear took it away");
}

#[tokio::test]
async fn a_take_that_fails_lowers_nothing() {
    for ((kind, layer), (next_kind, _)) in PAIRS {
        let (fake, air) = (Fake::new(), Air::default());
        let b = fake.save(next_kind, "b");
        take(&air, &fake, &fake.save(kind, "a")).await.unwrap();
        fake.state().log.clear();
        fake.state().refuse = Some(("ADD", 501));
        assert!(take(&air, &fake, &b).await.is_err());
        fake.state().refuse = None;
        fake.state().lose = Some(("ADD", false));
        assert!(take(&air, &fake, &b).await.is_err());
        assert!(!fake.orders().iter().any(|order| order.starts_with("STOP")));
        assert_eq!((titles(&air), fake.picture()), (one(layer, "a"), one(layer, "a")));
        assert!(fake.state().log.is_empty());
    }
}

#[tokio::test]
async fn a_take_whose_down_fails_is_on_air_with_a_warning_and_both_are_in_the_record() {
    let (fake, air) = (Fake::new(), Air::default());
    let b = fake.save("breaking", "b");
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    fake.state().lose = Some(("STOP", false));
    let taken = take(&air, &fake, &b).await.unwrap();
    assert!(taken.replaced.is_empty());
    // The sentence is made by the screen, in its language.
    let wire = serde_json::to_value(&taken).unwrap();
    assert_eq!((&wire["stillUp"]["layer"], &wire["stillUp"]["graphic"]["name"]), (&json!(36), &json!("The a")));
    let both = [(36, "a".to_string()), (37, "b".to_string())];
    assert_eq!((titles(&air), fake.picture()), (both.to_vec(), both.to_vec()));
    assert_eq!(fake.state().log.iter().map(|(action, ..)| action.as_str()).collect::<Vec<_>>(), ["take", "take"]);
    // Taken once more, it lowers the other. Then the older one is not the one that was taken last.
    let again = take(&air, &fake, &b).await.unwrap();
    assert_eq!((again.replaced[0].title.as_str(), again.still_up), ("a", None));
    assert!(again.graphic.since > again.replaced[0].since);
    assert_eq!(titles(&air), one(37, "b"));
}

#[tokio::test]
async fn a_restart_puts_back_only_the_one_that_was_taken_last() {
    for ((kind, layer), (next_kind, next_layer)) in PAIRS {
        for is_engine_new in [true, false] {
            for is_aether_new in [true, false] {
                let (fake, air) = (Fake::new(), Air::default());
                take(&air, &fake, &fake.save(kind, "a")).await.unwrap();
                // Both are up. Only the one that should be is kept for an Aether that starts again.
                fake.state().lose = Some(("STOP", false));
                take(&air, &fake, &fake.save(next_kind, "b")).await.unwrap();
                assert_eq!((titles(&air).len(), fake.state().kept.len()), (2, 1));
                if is_engine_new {
                    fake.restart();
                }
                let air = if is_aether_new { relaunched(&fake) } else { air };
                fake.orders();
                air.reconcile(&fake).await;
                let order = match (is_engine_new, is_aether_new) {
                    (true, _) => format!("ADD {next_layer}"),
                    (false, false) => format!("STOP {layer}"),
                    (false, true) => format!("CLEAR {layer}"),
                };
                assert_eq!(fake.orders(), [order]);
                assert_eq!((titles(&air), fake.state().kept.len()), (one(next_layer, "b"), 1));
                tokio::time::sleep(LEFT).await;
                fake.orders();
                air.reconcile(&fake).await;
                assert!(fake.orders().is_empty());
                assert_eq!(fake.picture(), one(next_layer, "b"));
            }
        }
    }
}

#[tokio::test]
async fn since_tells_which_was_taken_last_also_when_the_clock_went_back_or_it_was_up_before() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b) = (fake.save("lower_third", "a"), fake.save("breaking", "b"));
    take(&air, &fake, &a).await.unwrap();
    // The clock was an hour ahead when it was taken.
    let mut kept = fake.state().kept.clone();
    kept[0].graphic.since += 3_600_000;
    let mut last = kept[0].graphic.since;
    let air = Air::new(kept);
    air.reconcile(&fake).await;
    // Each take leaves the other one up.
    for id in [&b, &a, &b] {
        fake.state().lose = Some(("STOP", false));
        let taken = take(&air, &fake, id).await.unwrap();
        assert!(taken.still_up.is_some() && taken.graphic.since > last);
        last = taken.graphic.since;
    }
    fake.restart();
    air.reconcile(&fake).await;
    assert_eq!((titles(&air), fake.picture()), (one(37, "b"), one(37, "b")));
}

#[tokio::test]
async fn stop_and_all_down_reach_both_layers_of_the_place() {
    for is_stop in [false, true] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        fake.state().lose = Some(("STOP", false));
        take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
        assert_eq!(air.all_down(&fake, is_stop).await.unwrap().len(), 2);
        tokio::time::sleep(LEFT).await;
        assert!(fake.picture().is_empty() && air.on_air().is_empty() && fake.state().kept.is_empty());
    }
}

#[tokio::test]
async fn a_refused_restore_waits_for_the_next_connect_or_deploy() {
    for is_aether_new in [false, true] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
        let before = air.on_air();
        fake.restart();
        // First the page is not there, then the engine says no.
        std::fs::remove_file(fake.page()).unwrap();
        air.reconcile(&fake).await;
        fake.deploy(crate::caspar_config::TEMPLATE_OVERLAY);
        for code in [404, 501] {
            fake.state().refuse = Some(("ADD", code));
            air.reconcile(&fake).await;
            assert!(air.on_air().is_empty() && fake.picture().is_empty(), "{code}");
            assert_eq!(fake.state().kept.len(), 2, "{code}");
        }
        fake.state().refuse = None;
        let air = if is_aether_new { relaunched(&fake) } else { air };
        // What the operator takes down meanwhile does not come back.
        air.down(&fake, 38).await.unwrap();
        assert_eq!(fake.state().kept.len(), 1);
        air.reconcile(&fake).await;
        assert_eq!(air.on_air(), before[..1]);
        assert_eq!(fake.picture(), one(36, "a"));
    }
}

#[tokio::test]
async fn a_refused_restore_is_forgotten_with_a_down_all_down_stop_or_another_take() {
    for way in ["down", "all down", "stop", "stop without engine", "take"] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        fake.restart();
        fake.state().refuse = Some(("ADD", 501));
        air.reconcile(&fake).await;
        fake.state().refuse = None;
        assert_eq!(fake.state().kept.len(), 1, "{way}");
        let mut left = vec![];
        match way {
            "down" => assert_eq!(air.down(&fake, 36).await.unwrap(), None),
            "all down" => assert!(air.all_down(&fake, false).await.unwrap().is_empty()),
            "stop" => assert!(air.all_down(&fake, true).await.unwrap().is_empty()),
            "stop without engine" => {
                fake.state().is_away = true;
                air.all_down(&fake, true).await.unwrap();
                fake.state().is_away = false;
            }
            _ => {
                assert!(take(&air, &fake, &fake.save("breaking", "b")).await.unwrap().replaced.is_empty());
                left = one(37, "b");
            }
        }
        assert_eq!(fake.state().kept.len(), left.len(), "{way}");
        fake.restart();
        air.reconcile(&fake).await;
        assert_eq!((titles(&air), fake.picture()), (left.clone(), left), "{way}");
    }
}

const CUT_OFF: Option<&str> = Some("INFO OK\r\n<channel><stage><layer><layer_10>");

#[tokio::test]
async fn a_layer_that_the_engine_does_not_tell_about_is_asked_again() {
    // The page is there, or the engine started again.
    for is_engine_new in [false, true] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
        let before = air.on_air();
        if is_engine_new {
            fake.restart();
        }
        fake.orders();
        fake.state().told.clear();
        // 36 does not tell twice; 37 and 38 answer at once.
        fake.state().odd_answers = vec![CUT_OFF, None, None, CUT_OFF];
        let asked = fake.state().questions;
        air.reconcile(&fake).await;
        assert_eq!(fake.state().pauses.len(), 2);
        assert_eq!(air.on_air(), before);
        assert_eq!(fake.picture(), titles(&air));
        assert_eq!(fake.orders(), if is_engine_new { vec!["ADD 38", "ADD 36"] } else { vec![] });
        // Meanwhile the screens did not hear that it is on air, and only that layer was asked again.
        assert_eq!(fake.state().told.first().unwrap(), &before[1..]);
        assert_eq!(fake.state().told.last().unwrap(), &before);
        let paths = if is_engine_new { 2 } else { 0 };
        assert_eq!(fake.state().questions - asked, 5 + paths);
    }
}

#[tokio::test]
async fn an_engine_that_never_tells_is_asked_for_a_few_seconds_only() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    fake.orders();
    fake.state().odd_answers = vec![CUT_OFF; 100];
    air.reconcile(&fake).await;
    let pauses = fake.state().pauses.clone();
    assert!(pauses.len() >= 2 && pauses.iter().sum::<Duration>() <= Duration::from_secs(5), "{pauses:?}");
    assert!(air.on_air().is_empty() && fake.orders().is_empty());
    assert_eq!(fake.state().kept.len(), 1);
    // It can still come down, and the operator hears what it was.
    assert_eq!(air.all_down(&fake, false).await.unwrap()[0].title, "a");
    assert_eq!(fake.state().log.last().unwrap().0, "down");
    fake.state().odd_answers.clear();
    tokio::time::sleep(LEFT).await;
    air.reconcile(&fake).await;
    assert!(fake.picture().is_empty() && air.on_air().is_empty());
}

#[tokio::test]
async fn a_take_or_a_down_does_not_wait_for_the_questions_and_is_not_undone_by_them() {
    for is_take in [true, false] {
        let (fake, air) = (Fake::new(), Air::default());
        let b = fake.save("lower_third", "b");
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        fake.state().odd_answers = vec![CUT_OFF; 100];
        fake.state().hold_pause = true;
        let meanwhile = async {
            fake.0.held.notified().await;
            let order = async {
                if is_take {
                    take(&air, &fake, &b).await.unwrap();
                } else {
                    assert_eq!(air.down(&fake, 36).await.unwrap().unwrap().title, "a");
                }
            };
            tokio::time::timeout(Duration::from_secs(5), order).await.expect("the turn is free during a pause");
            fake.orders();
            fake.0.release.notify_one();
        };
        in_time(async { tokio::join!(air.reconcile(&fake), meanwhile) }).await;
        let up = if is_take { one(36, "b") } else { vec![] };
        assert_eq!(titles(&air), up);
        // The page that is leaving gets its time.
        assert!(fake.orders().is_empty());
        tokio::time::sleep(LEFT).await;
        assert_eq!(fake.picture(), up);
    }
}

#[tokio::test]
async fn a_newer_check_ends_the_one_that_still_asks() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    fake.state().odd_answers = vec![CUT_OFF; 3];
    fake.state().hold_pause = true;
    let newer = async {
        fake.0.held.notified().await;
        air.reconcile(&fake).await;
        let asked = fake.state().questions;
        fake.0.release.notify_one();
        asked
    };
    let ((), asked) = in_time(async { tokio::join!(air.reconcile(&fake), newer) }).await;
    assert_eq!(fake.state().questions, asked);
    assert_eq!(fake.state().pauses.len(), 1);
    assert_eq!(titles(&air), one(36, "a"));
}

#[tokio::test]
async fn what_is_still_up_is_told_also_when_nobody_knows_what_it_is() {
    let (fake, air) = (Fake::new(), Air::default());
    fake.state().lose = Some(("ADD", true));
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap_err();
    fake.state().lose = Some(("STOP", false));
    let taken = take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
    assert_eq!(serde_json::to_value(&taken).unwrap()["stillUp"], json!({ "layer": 36, "graphic": null }));
}

#[tokio::test]
async fn an_empty_layer_gets_its_graphic_back_only_within_ten_minutes() {
    for is_aether_new in [false, true] {
        for (minutes, comes_back) in [(9, true), (11, false)] {
            for kind in ["lower_third", "breaking", "clock"] {
                let (fake, air) = (Fake::new(), Air::default());
                let up = take(&air, &fake, &fake.save(kind, "a")).await.unwrap().graphic;
                let air = if is_aether_new { relaunched(&fake) } else { air };
                fake.restart();
                fake.pass(minutes * MINUTE);
                fake.orders();
                air.reconcile(&fake).await;
                let case = format!("{kind}, {minutes} minutes, Aether is new: {is_aether_new}");
                let left = if comes_back { vec![up.clone()] } else { vec![] };
                let orders = if comes_back { vec![format!("ADD {}", up.layer)] } else { vec![] };
                assert_eq!(fake.orders(), orders, "{case}");
                assert_eq!(air.on_air(), left, "{case}");
                assert_eq!(*fake.state().told.last().unwrap(), left, "what the screens heard last: {case}");
                assert_eq!(fake.state().kept.len(), left.len(), "{case}");
                // Also not later.
                air.reconcile(&fake).await;
                assert!(fake.orders().is_empty(), "{case}");
            }
        }
    }
}

#[tokio::test]
async fn what_the_engine_still_has_stays_however_old_it_is() {
    let (fake, air) = (Fake::new(), Air::default());
    let up = take(&air, &fake, &fake.save("breaking", "a")).await.unwrap().graphic;
    fake.orders();
    let air = relaunched(&fake);
    fake.pass(3 * HOUR);
    air.reconcile(&fake).await;
    assert!(fake.orders().is_empty());
    assert_eq!(air.on_air(), std::slice::from_ref(&up));
    // The check saw it, so it comes back when the engine goes a little later.
    let air = relaunched(&fake);
    fake.pass(MINUTE);
    fake.restart();
    air.reconcile(&fake).await;
    assert_eq!((fake.orders(), air.on_air()), (vec!["ADD 37".to_string()], vec![up]));

    // The reply to a command was lost: the page is loaded again, with what was asked for last.
    fake.state().lose = Some(("UPDATE", false));
    take(&air, &fake, &fake.save("breaking", "b")).await.unwrap_err();
    fake.pass(3 * HOUR);
    fake.orders();
    air.reconcile(&fake).await;
    assert_eq!((fake.orders(), titles(&air)), (vec!["ADD 37".to_string()], one(37, "b")));
}

#[tokio::test]
async fn a_corner_of_hours_ago_comes_back_when_the_heartbeats_saw_it_until_now() {
    for hours in [2, 5] {
        for is_aether_new in [false, true] {
            let (fake, air) = (Fake::new(), Air::default());
            let up = take(&air, &fake, &fake.save("clock", "c")).await.unwrap().graphic;
            for _ in 0..hours * HOUR / (5 * SECOND) {
                fake.pass(5 * SECOND);
                assert!(!seen(&air, &fake).await);
            }
            fake.pass(20 * SECOND);
            fake.restart();
            fake.orders();
            let air = if is_aether_new { relaunched(&fake) } else { air };
            air.reconcile(&fake).await;
            assert_eq!((fake.orders(), air.on_air()), (vec!["ADD 38".to_string()], vec![up]));
        }
    }
}

#[tokio::test]
async fn a_refused_restore_is_not_tried_again_when_it_is_old() {
    for (minutes, comes_back) in [(9, true), (11, false)] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("breaking", "a")).await.unwrap();
        fake.restart();
        fake.state().refuse = Some(("ADD", 404));
        air.reconcile(&fake).await;
        assert_eq!(fake.state().kept.len(), 1);
        fake.state().refuse = None;
        // The heartbeats go on. They say nothing about a graphic that is not there.
        for _ in 0..minutes {
            fake.pass(MINUTE);
            assert!(!seen(&air, &fake).await);
        }
        fake.orders();
        air.reconcile(&fake).await;
        let left = usize::from(comes_back);
        assert_eq!((fake.orders().len(), air.on_air().len(), fake.state().kept.len()), (left, left, left), "{minutes}");
    }
}

#[tokio::test]
async fn a_checkpoint_without_the_time_and_a_clock_that_went_back() {
    // How the clock moves after the take, whether the checkpoint has the time, and what happens.
    for (clock, has_time, comes_back) in [(9 * MINUTE, false, true), (11 * MINUTE, false, false), (-3 * HOUR, false, true), (-3 * HOUR, true, true)] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        let mut kept = serde_json::to_value(&fake.state().kept).unwrap();
        assert!(kept[0]["seenAt"].is_i64());
        if !has_time {
            kept[0].as_object_mut().unwrap().remove("seenAt");
        }
        let air = Air::new(serde_json::from_value(kept).unwrap());
        fake.restart();
        fake.pass(clock);
        air.reconcile(&fake).await;
        assert_eq!(fake.picture(), if comes_back { one(36, "a") } else { vec![] }, "{clock} {has_time}");
    }
}

#[tokio::test]
async fn an_answer_of_a_new_engine_does_not_make_an_old_graphic_young() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "a")).await.unwrap();
    // Away for 11 minutes. The record still says that it is on air when the new engine answers.
    fake.restart();
    fake.pass(11 * MINUTE);
    assert_eq!(titles(&air), one(37, "a"));
    fake.orders();
    assert!(seen(&air, &fake).await, "the new engine has to be checked");
    assert!(fake.orders().is_empty() && air.on_air().is_empty() && fake.state().kept.is_empty());

    // After the check of the new engine the time moves on again.
    take(&air, &fake, &fake.save("breaking", "b")).await.unwrap();
    fake.restart();
    air.reconcile(&fake).await;
    fake.pass(HOUR);
    assert!(!seen(&air, &fake).await);
    fake.restart();
    air.reconcile(&fake).await;
    assert_eq!((titles(&air), fake.picture()), (one(37, "b"), one(37, "b")));
}

#[tokio::test]
async fn a_connection_that_was_made_again_unseen_does_not_stop_the_time() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
    fake.orders();
    // The same engine, and nobody else heard of it.
    fake.state().connection += 1;
    assert!(seen(&air, &fake).await);
    assert!(fake.orders().is_empty());
    fake.pass(HOUR);
    assert!(!seen(&air, &fake).await);
    fake.restart();
    air.reconcile(&fake).await;
    assert_eq!((titles(&air), fake.picture()), (one(38, "c"), one(38, "c")));
}

/// `amcp.rs` opens the connection again after half an answer. The engine is the same one.
#[tokio::test]
async fn a_new_connection_to_the_same_engine_loads_no_graphic_again() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
    let (before, told) = (fake.picture(), fake.state().told.len());
    fake.orders();
    fake.state().connection += 1;
    assert!(seen(&air, &fake).await);
    assert!(!seen(&air, &fake).await);
    assert_eq!((fake.orders(), fake.picture(), fake.state().told.len()), (vec![], before, told));
}

fn written_and_told(fake: &Fake) -> (usize, usize) {
    let state = fake.state();
    (state.keeps, state.told.len())
}

#[tokio::test]
async fn seen_tells_no_screen_waits_for_no_take_and_seldom_writes() {
    let (fake, air) = (Fake::new(), Air::default());
    // Nothing is up.
    for _ in 0..20 {
        fake.pass(5 * SECOND);
        assert!(!seen(&air, &fake).await);
    }
    assert_eq!(fake.state().keeps, 0);
    take(&air, &fake, &fake.save("clock", "c")).await.unwrap();
    assert_eq!(written_and_told(&fake), (1, 1));
    // Five minutes of heartbeats.
    for _ in 0..60 {
        fake.pass(5 * SECOND);
        assert!(!seen(&air, &fake).await);
    }
    assert_eq!(written_and_told(&fake), (11, 1));
    // The time in the checkpoint is never much behind.
    let seen_at = fake.state().kept[0].seen_at;
    assert!(fake.now() - seen_at < 31 * SECOND);
    // A check that finds everything as it was says nothing to the screens either.
    air.reconcile(&fake).await;
    assert_eq!(fake.state().told.len(), 1);

    let title = fake.save("lower_third", "a");
    fake.state().hold = Some("ADD 36");
    let meanwhile = async {
        fake.0.held.notified().await;
        fake.pass(MINUTE);
        assert!(!seen(&air, &fake).await);
        let seen_at = fake.state().kept[0].seen_at;
        assert!(fake.now() - seen_at < SECOND, "in the middle of a take");
        fake.0.release.notify_one();
    };
    in_time(async { tokio::join!(take(&air, &fake, &title), meanwhile) }).await.0.unwrap();
}

#[tokio::test]
async fn a_layer_that_the_engine_does_not_tell_about_keeps_an_old_graphic() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("breaking", "a")).await.unwrap();
    fake.orders();
    fake.pass(HOUR);
    fake.state().odd_answers = vec![CUT_OFF; 100];
    air.reconcile(&fake).await;
    assert!(fake.orders().is_empty() && air.on_air().is_empty());
    assert_eq!(fake.state().kept.len(), 1);
    // It was there all the time.
    fake.state().odd_answers.clear();
    air.reconcile(&fake).await;
    assert!(fake.orders().is_empty());
    assert_eq!(titles(&air), one(37, "a"));
}

/// Both are in the checkpoint, and the one that was taken last is too old to come back: the other
/// one was thrown away for it, and the place stayed empty.
#[tokio::test]
async fn one_that_is_too_old_does_not_take_the_place_of_the_other() {
    let fake = Fake::new();
    let now = fake.now();
    let shown = |layer: u16, title: &str, since: i64, seen_at: i64| Shown {
        graphic: AirGraphic { layer, id: title.into(), version: 1, kind: "x".into(), name: title.into(), title: title.into(), since, requested_by: String::new(), approved_by: None },
        data: json!({ "title": title }),
        seen_at,
        until: None,
    };
    for (old, young) in [(36, 37), (37, 36)] {
        fake.restart();
        let air = Air::new(vec![shown(old, "old", now - 20 * 60 * SECOND, now - 15 * 60 * SECOND), shown(young, "young", now - 40 * 60 * SECOND, now - 30 * SECOND)]);
        air.reconcile(&fake).await;
        assert_eq!((fake.picture(), titles(&air)), (one(young, "young"), one(young, "young")));
        // Both young: the one taken last.
        fake.restart();
        let air = Air::new(vec![shown(old, "last", now - SECOND, now - SECOND), shown(young, "first", now - 40 * SECOND, now - SECOND)]);
        air.reconcile(&fake).await;
        assert_eq!((fake.picture(), titles(&air)), (one(old, "last"), one(old, "last")));
        // The engine still has the old one: it stays.
        let air = Air::new(vec![shown(old, "last", now - 20 * 60 * SECOND, now - 15 * 60 * SECOND), shown(young, "first", now - 40 * 60 * SECOND, now - SECOND)]);
        air.reconcile(&fake).await;
        assert_eq!(titles(&air), one(old, "last"));
        // At the same moment: breaking news.
        fake.restart();
        let air = Air::new(vec![shown(old, "one", now - SECOND, now - SECOND), shown(young, "other", now - SECOND, now - SECOND)]);
        air.reconcile(&fake).await;
        assert_eq!(titles(&air).iter().map(|(layer, _)| *layer).collect::<Vec<_>>(), [37]);
    }
}

/// The operator hears that it comes by itself when it does, and only then.
#[tokio::test]
async fn a_take_with_a_lost_reply_says_whether_it_still_comes() {
    for (up, next, comes_on) in [
        (None, "lower_third", None),
        (Some("lower_third"), "next_up", Some(36)),
        (Some("lower_third"), "breaking", Some(37)),
        (Some("breaking"), "lower_third", Some(36)),
        (Some("overlay"), "lower_third", None),
    ] {
        for did_run in [false, true] {
            let case = format!("{next} over {up:?}, ran {did_run}");
            let (fake, air) = (Fake::new(), Air::default());
            if let Some(up) = up {
                take(&air, &fake, &fake.save(up, "a")).await.unwrap();
            }
            let b = fake.save(next, "b");
            fake.state().lose = Some(("ADD", did_run));
            let not = air.take(&fake, b.clone(), None, "operator").await.unwrap_err();
            assert_eq!(not.waiting.map(|up| (up.id, up.layer)), comes_on.map(|layer| (b, layer)), "{case}");
            air.reconcile(&fake).await;
            tokio::time::sleep(LEFT).await;
            assert_eq!(titles(&air).iter().any(|(_, title)| title == "b"), comes_on.is_some(), "{case}");
        }
    }
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    fake.state().refuse = Some(("ADD", 501));
    assert_eq!(air.take(&fake, fake.save("breaking", "b"), None, "operator").await.unwrap_err().waiting, None);
}

/// Down on the message empties the place of the one that waits. Whatever was taken after it stays.
#[tokio::test]
async fn only_the_one_that_waits_is_cancelled() {
    for (first, second) in [("lower_third", "next_up"), ("lower_third", "breaking"), ("breaking", "lower_third")] {
        for did_run in [false, true] {
            for newer in [None, Some("lower_third"), Some("breaking"), Some("overlay")] {
                let case = format!("{first}, {second}, ran {did_run}, then {newer:?}");
                let (fake, air) = (Fake::new(), Air::default());
                take(&air, &fake, &fake.save(first, "a")).await.unwrap();
                let b = fake.save(second, "b");
                fake.state().lose = Some(("ADD", did_run));
                let waiting = take_error(&air, &fake, &b).await.waiting.unwrap();
                if let Some(newer) = newer {
                    take(&air, &fake, &fake.save(newer, "c")).await.unwrap();
                }
                let is_there = newer.is_none() || newer == Some("overlay");
                assert_eq!(air.cancel(&fake, &b, waiting.since).await, Ok(is_there), "{case}");
                air.reconcile(&fake).await;
                tokio::time::sleep(LEFT).await;
                let left: Vec<_> = titles(&air).into_iter().map(|(_, title)| title).collect();
                assert_eq!(left, newer.map(|_| "c").into_iter().collect::<Vec<_>>(), "{case}");
                assert_eq!(fake.state().layers.range(36..).count(), left.len(), "{case}");
            }
        }
    }
}

/// With the engine away the cancel fails, and still it does not come.
#[tokio::test]
async fn a_cancel_without_an_answer_holds() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    let b = fake.save("breaking", "b");
    fake.state().lose = Some(("ADD", false));
    let waiting = take_error(&air, &fake, &b).await.waiting.unwrap();
    fake.state().is_away = true;
    air.cancel(&fake, &b, waiting.since).await.unwrap_err();
    fake.state().is_away = false;
    air.reconcile(&fake).await;
    tokio::time::sleep(LEFT).await;
    assert_eq!(titles(&air), []);
}

async fn take_error(air: &Air, fake: &Fake, id: &str) -> super::air::NotTaken {
    air.take(fake, id.to_owned(), None, "operator").await.unwrap_err()
}

/// It is pressed again, or another one is, and that fails too: the one that the operator hears of
/// is the one that comes.
#[tokio::test]
async fn a_take_that_fails_says_what_waits_from_before() {
    for (first, second) in [("lower_third", "next_up"), ("lower_third", "breaking"), ("breaking", "lower_third")] {
        for (again, refused) in [("b", false), ("b", true), ("c", false), ("c", true)] {
            let case = format!("{first}, {second}, then {again}, refused {refused}");
            let (fake, air) = (Fake::new(), Air::default());
            take(&air, &fake, &fake.save(first, "a")).await.unwrap();
            let b = fake.save(second, "b");
            fake.state().lose = Some(("ADD", false));
            take(&air, &fake, &b).await.unwrap_err();
            let next = if again == "b" { b.clone() } else { fake.save(first, "c") };
            if refused {
                fake.state().refuse = Some(("", 501));
            } else {
                fake.state().is_away = true;
            }
            let not = air.take(&fake, next, None, "operator").await.unwrap_err();
            let said = not.waiting.expect(&case);
            assert!(again == "c" || said.id == b, "{case}");
            fake.state().refuse = None;
            fake.state().is_away = false;
            air.reconcile(&fake).await;
            tokio::time::sleep(LEFT).await;
            assert_eq!(titles(&air), [(said.layer, said.title.clone())], "{case}");
        }
    }
}

/// Nobody knows which of the two is up: both ways down take it off, and it does not come back.
#[tokio::test]
async fn a_take_with_a_lost_reply_can_be_lowered() {
    for (is_stop, did_run) in [(false, false), (false, true), (true, false), (true, true)] {
        let (fake, air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        fake.state().lose = Some(("ADD", did_run));
        take(&air, &fake, &fake.save("next_up", "b")).await.unwrap_err();
        fake.orders();
        if is_stop {
            air.all_down(&fake, true).await.unwrap();
        } else {
            air.down(&fake, 36).await.unwrap();
        }
        assert_eq!(fake.orders()[0], "STOP 36");
        tokio::time::sleep(LEFT).await;
        air.reconcile(&fake).await;
        assert!(fake.picture().is_empty() && air.on_air().is_empty() && fake.state().kept.is_empty(), "stop {is_stop}, ran {did_run}");
    }
}

/// Title and breaking news: the engine has room for both layers, and the place only for one.
#[tokio::test]
async fn a_take_with_a_lost_reply_takes_the_place_of_the_one_beside_it() {
    for (first, second, from, to) in [("lower_third", "breaking", 36, 37), ("breaking", "lower_third", 37, 36)] {
        for (did_run, restarts) in [(false, false), (true, false), (false, true), (true, true)] {
            let case = format!("{first}, then {second}, ran {did_run}, new engine {restarts}");
            let (fake, air) = (Fake::new(), Air::default());
            take(&air, &fake, &fake.save(first, "a")).await.unwrap();
            fake.state().log.clear();
            fake.state().lose = Some(("ADD", did_run));
            take(&air, &fake, &fake.save(second, "b")).await.unwrap_err();
            assert_eq!(titles(&air), one(from, "a"), "{case}");
            if restarts {
                fake.restart();
            }
            air.reconcile(&fake).await;
            tokio::time::sleep(LEFT).await;
            assert_eq!((fake.picture(), titles(&air)), (one(to, "b"), one(to, "b")), "{case}");
        }
    }
}

/// The operator empties the place: the take that failed does not come up by itself.
#[tokio::test]
async fn a_down_of_the_older_one_takes_the_one_with_the_lost_reply_with_it() {
    for (first, second, from) in [("lower_third", "breaking", 36), ("breaking", "lower_third", 37)] {
        for (did_run, restarts) in [(false, false), (true, false), (false, true), (true, true)] {
            let (fake, air) = (Fake::new(), Air::default());
            take(&air, &fake, &fake.save(first, "a")).await.unwrap();
            fake.state().lose = Some(("ADD", did_run));
            take(&air, &fake, &fake.save(second, "b")).await.unwrap_err();
            assert_eq!(air.down(&fake, from).await.unwrap().unwrap().title, "a");
            if restarts {
                fake.restart();
            }
            air.reconcile(&fake).await;
            tokio::time::sleep(LEFT).await;
            let case = format!("{first}, then {second}, ran {did_run}, new engine {restarts}");
            assert!(fake.picture().is_empty() && air.on_air().is_empty() && fake.state().kept.is_empty(), "{case}");
        }
    }
}

#[tokio::test]
async fn the_last_of_two_takes_with_a_lost_reply_wins() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b) = (fake.save("lower_third", "a"), fake.save("breaking", "b"));
    take(&air, &fake, &a).await.unwrap();
    fake.state().lose = Some(("ADD", true));
    take(&air, &fake, &b).await.unwrap_err();
    fake.state().lose = Some(("UPDATE", true));
    take(&air, &fake, &a).await.unwrap_err();
    fake.state().log.clear();
    air.reconcile(&fake).await;
    tokio::time::sleep(LEFT).await;
    assert_eq!((fake.picture(), titles(&air)), (one(36, "a"), one(36, "a")));
}

/// The yes of the operator to a program has an end. With the reply lost, the graphic comes on air
/// before it or not at all, also when Aether starts again in between.
#[tokio::test]
async fn a_take_with_an_end_does_not_come_on_air_after_it() {
    for case in 0..16 {
        let [is_late, starts_again, did_run] = [1, 2, 4].map(|bit| case & bit != 0);
        let next = if case & 8 == 0 { "next_up" } else { "breaking" };
        let case = format!("late {is_late}, starts again {starts_again}, ran {did_run}, {next}");
        let (fake, mut air) = (Fake::new(), Air::default());
        take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
        let b = fake.save(next, "b");
        fake.state().lose = Some(("ADD", did_run));
        let by = By { requested: "claude", approved: Some("operator"), until: Some(fake.now() + 30 * SECOND) };
        air.take_if(&fake, b, None, by, |_| Ok(())).await.unwrap_err();
        if is_late {
            fake.pass(31 * SECOND);
        }
        if starts_again {
            air = relaunched(&fake);
        }
        air.reconcile(&fake).await;
        tokio::time::sleep(LEFT).await;
        let has = |title: &str| fake.picture().iter().any(|(_, shown)| shown == title);
        assert_eq!(has("b"), !is_late, "{case}");
        assert_eq!(titles(&air).iter().any(|(_, title)| title == "b"), !is_late, "{case}");
        // The one beside it has a layer of its own, and it is known.
        assert_eq!(has("a"), is_late && next == "breaking", "{case}");
        // Once it is there it stays, and comes back with the engine like any other.
        if !is_late {
            fake.pass(MINUTE);
            fake.restart();
            air.reconcile(&fake).await;
            assert!(has("b"), "{case}");
        }
    }
}

/// The engine answers, but after the end of the order.
#[tokio::test]
async fn a_slow_engine_does_not_bring_a_take_after_its_end() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b) = (fake.save("lower_third", "a"), fake.save("next_up", "b"));
    take(&air, &fake, &a).await.unwrap();
    let by = |fake: &Fake| By { requested: "claude", approved: Some("operator"), until: Some(fake.now() + 5 * SECOND) };
    fake.state().slow_paths = 8 * SECOND;
    let why = air.take_if(&fake, b.clone(), None, by(&fake), |_| Ok(())).await.unwrap_err();
    assert!(why.message.contains("time") && why.waiting.is_none());
    air.reconcile(&fake).await;
    assert_eq!((fake.picture(), titles(&air)), (one(36, "a"), one(36, "a")));

    fake.state().slow_paths = 3 * SECOND;
    air.take_if(&fake, b, None, by(&fake), |_| Ok(())).await.unwrap();
    assert_eq!(fake.picture(), one(36, "b"));
    assert_eq!(fake.state().approved, [None, Some("operator".to_string())]);
}

/// It went up though its answer was lost, Aether started again, and the end comes during the check.
#[tokio::test]
async fn a_take_whose_end_comes_during_the_check_comes_down() {
    let (fake, air) = (Fake::new(), Air::default());
    take(&air, &fake, &fake.save("lower_third", "a")).await.unwrap();
    let b = fake.save("next_up", "b");
    fake.state().lose = Some(("ADD", true));
    let by = By { requested: "claude", approved: Some("operator"), until: Some(fake.now() + 30 * SECOND) };
    air.take_if(&fake, b, None, by, |_| Ok(())).await.unwrap_err();
    let air = relaunched(&fake);
    fake.pass(28 * SECOND);
    fake.state().slow_paths = 8 * SECOND;
    air.reconcile(&fake).await;
    // Nobody asks for a check: the next answer of the engine starts it.
    fake.pass(MINUTE);
    air.seen(&fake).await;
    tokio::time::sleep(LEFT).await;
    assert_eq!((fake.picture(), titles(&air)), (vec![], vec![]));
}

#[tokio::test]
async fn only_the_take_that_was_meant_is_lowered() {
    let (fake, air) = (Fake::new(), Air::default());
    let (a, b) = (fake.save("lower_third", "a"), fake.save("next_up", "b"));
    let first = take(&air, &fake, &a).await.unwrap().graphic.since;
    take(&air, &fake, &b).await.unwrap();
    fake.pass(SECOND);
    let second = take(&air, &fake, &a).await.unwrap().graphic.since;
    let by = By { requested: "claude", approved: Some("operator"), until: None };
    assert_eq!(air.lower_this(&fake, &a, first, by).await, Ok(false));
    assert_eq!(titles(&air), one(36, "a"));
    assert_eq!(air.lower_this(&fake, &a, second, by).await, Ok(true));
    assert!(titles(&air).is_empty());
}

#[test]
fn a_checkpoint_of_an_earlier_build_is_read_and_the_new_parts_are_left_out() {
    let old = json!({ "layer": 36, "id": "g", "version": 2, "kind": "clock", "name": "n", "title": "t", "since": 5, "requestedBy": "operator", "data": {}, "seenAt": 7 });
    let shown: Shown = serde_json::from_value(old.clone()).unwrap();
    assert_eq!((shown.until, shown.graphic.approved_by.clone()), (None, None));
    assert_eq!(serde_json::to_value(&shown).unwrap(), old);
}
