//! What a program asks the operator for: to put a graphic on air, or to take one off.
//!
//! A request waits for one press of the operator, and that press counts once. It is for one version
//! with one content: when the graphic changes, or the time is over, nothing goes on air. Requests
//! live in memory only, so an Aether that starts again has none.

use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::tools::short;
use crate::graphics::air::{AirGraphic, NotTaken, Taken};
use crate::graphics::GraphicContent;

/// Without a wish of the program, and what it can wish for.
pub const WAITS: Duration = Duration::from_secs(120);
pub const SHORTEST: u64 = 30;
pub const LONGEST: u64 = 600;
/// The operator works through them one by one.
const MAX_WAITING: usize = 5;
const MAX_KEPT: usize = 50;
pub const MAX_MESSAGE_CHARS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Waiting,
    /// Approved, and on its way.
    Going,
    Done,
    Saved,
    Refused,
    Expired,
    /// The graphic is not the one that was asked for any more.
    Changed,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Wish {
    Take,
    Down,
}

/// The graphic as it was when it was asked for. The card shows this and nothing else.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Subject {
    pub id: String,
    pub version: i64,
    pub kind: String,
    pub name: String,
    pub folder: String,
    pub data: Value,
    pub style: Value,
    /// Of all that goes to the page.
    pub sha256: String,
    /// For a wish to take it off: which take of it.
    pub up: Option<AirGraphic>,
}

impl Subject {
    pub fn of(content: &GraphicContent) -> Self {
        let graphic = &content.graphic;
        Self {
            id: graphic.id.clone(),
            version: content.content.version,
            kind: graphic.kind.clone(),
            name: graphic.name.clone(),
            folder: graphic.folder.clone(),
            data: content.data.clone(),
            style: content.style.clone(),
            sha256: fingerprint(content),
            up: None,
        }
    }

    pub fn on_air(content: &GraphicContent, up: AirGraphic) -> Self {
        Self { up: Some(up), ..Self::of(content) }
    }

    /// The same content, and for one that is on air the same take of it.
    fn is(&self, other: &Self) -> bool {
        let since = |subject: &Self| subject.up.as_ref().map(|up| up.since);
        (&self.id, self.version, &self.sha256, since(self)) == (&other.id, other.version, &other.sha256, since(other))
    }
}

fn fingerprint(content: &GraphicContent) -> String {
    let all = json!([content.graphic.kind, content.graphic.template_id, content.data, content.style]);
    Sha256::digest(all.to_string().as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone, Debug)]
struct Request {
    id: String,
    client: String,
    message: String,
    wish: Wish,
    subject: Subject,
    ends: Instant,
    state: State,
    why: Option<String>,
    /// The refusal put the graphic in the bin, so the undo of it brings the graphic back.
    is_binned: bool,
}

/// For the card.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub client: String,
    pub message: String,
    pub wish: Wish,
    pub subject: Subject,
    pub state: State,
    pub left_ms: u64,
}

/// Looked at with the turn of the graphics in hand, right before anything is sent.
pub type Check = Arc<dyn Fn(&GraphicContent) -> Result<(), String> + Send + Sync>;

/// What a request needs from outside. The tests have an air of their own.
pub trait Desk: Clone + Send + Sync + 'static {
    /// `left`: how long the yes is good for, also when the answer of the engine is lost.
    fn take(&self, subject: &Subject, client: String, left: Duration, check: Check) -> BoxFuture<'static, Result<Taken, NotTaken>>;
    /// Only this take of it. `false`: it is not there any more.
    fn down(&self, subject: &Subject, client: String) -> BoxFuture<'static, Result<bool, String>>;
    /// Those that the operator has to see.
    fn show(&self, cards: Vec<Card>);
}

/// What a yes has done, for the window.
#[derive(Clone, Debug, Serialize)]
pub struct Answered {
    pub taken: Option<Taken>,
    pub lowered: Option<AirGraphic>,
}

/// The second lock is the turn of the lists that go to the card. See `show`.
#[derive(Clone, Default)]
pub struct Requests(Arc<Mutex<Vec<Request>>>, Arc<Mutex<()>>);

const GONE: &str = "There is no such request. Aether forgets them when it closes.";

impl Requests {
    /// The one that waits already, if the same is asked for twice. `may_ask` is looked at together with
    /// the list, so a key that is revoked before that opens no card, and after it `drop_all` finds the card.
    pub fn ask<D: Desk>(&self, desk: &D, (client, may_ask): (&str, &dyn Fn() -> bool), message: &str, wish: Wish, subject: Subject, waits: Duration) -> Result<Value, String> {
        let id = {
            let mut all = self.0.lock();
            if !may_ask() {
                return Err("Nobody was asked: the key was revoked, or the client left.".into());
            }
            expire(&mut all);
            let is_same = |r: &&Request| r.state == State::Waiting && r.wish == wish && r.subject.is(&subject);
            if let Some(same) = all.iter().find(is_same) {
                return Ok(answer(same));
            }
            // A newer version of the same graphic: the operator should not see both.
            let is_older = |r: &Request| r.wish == wish && r.subject.id == subject.id;
            if all.iter().filter(|r| r.state == State::Waiting && !is_older(r)).count() >= MAX_WAITING {
                return Err(format!("{MAX_WAITING} requests wait for the operator already. Try again when one is answered."));
            }
            for old in all.iter_mut().filter(|r| r.state == State::Waiting && is_older(r)) {
                old.end(State::Changed, Some("A newer request for the same graphic came.".into()));
            }
            let id: String = rand::random::<[u8; 8]>().iter().map(|b| format!("{b:02x}")).collect();
            let request = Request {
                id: id.clone(), client: client.into(), message: message.into(), wish, subject, ends: Instant::now() + waits,
                state: State::Waiting, why: None, is_binned: false,
            };
            request.log();
            all.push(request);
            // Never one that the operator still sees, however often a program asks anew.
            let is_answered = |r: &Request| !matches!(r.state, State::Waiting | State::Going);
            while all.len() > MAX_KEPT {
                let Some(oldest) = all.iter().position(is_answered) else { break };
                all.remove(oldest);
            }
            id
        };
        self.show(desk);
        let (requests, desk) = (self.clone(), desk.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(waits).await;
            requests.show(&desk);
        });
        self.look(&id)
    }

    /// How it is going, for the program.
    pub fn look(&self, id: &str) -> Result<Value, String> {
        let mut all = self.0.lock();
        expire(&mut all);
        all.iter().find(|r| r.id == id).map(answer).ok_or_else(|| GONE.into())
    }

    pub fn cards(&self) -> Vec<Card> {
        let mut all = self.0.lock();
        expire(&mut all);
        let now = Instant::now();
        all.iter()
            .filter(|r| matches!(r.state, State::Waiting | State::Going))
            .map(|r| Card {
                id: r.id.clone(), client: r.client.clone(), message: r.message.clone(), wish: r.wish, subject: r.subject.clone(),
                state: r.state, left_ms: u64::try_from(r.ends.saturating_duration_since(now).as_millis()).unwrap_or(u64::MAX),
            })
            .collect()
    }

    /// Read and sent as one thing: a list that was read earlier never comes to the card later.
    fn show<D: Desk>(&self, desk: &D) {
        let _turn = self.1.lock();
        desk.show(self.cards());
    }

    /// From `Waiting` to `next`, for one caller only.
    fn claim(&self, id: &str, next: State) -> Result<(Wish, Subject, String), String> {
        let mut all = self.0.lock();
        expire(&mut all);
        let request = all.iter_mut().find(|r| r.id == id).ok_or(GONE)?;
        if request.state != State::Waiting {
            return Err(match request.state {
                State::Expired => "The time of this request is over. Nothing went on air.".into(),
                State::Changed => "The graphic has changed since it was asked for. Nothing went on air.".into(),
                _ => "This request was answered already.".into(),
            });
        }
        request.end(next, None);
        Ok((request.wish, request.subject.clone(), request.client.clone()))
    }

    fn left(&self, id: &str) -> Duration {
        self.0.lock().iter().find(|r| r.id == id).map_or(Duration::ZERO, |r| r.ends.saturating_duration_since(Instant::now()))
    }

    fn end(&self, id: &str, state: State, why: Option<String>) {
        if let Some(request) = self.0.lock().iter_mut().find(|r| r.id == id) {
            request.end(state, why);
        }
    }

    /// The press of the operator. `sha256` is what their card shows.
    pub async fn approve<D: Desk>(&self, desk: &D, id: &str, sha256: &str) -> Result<Answered, NotTaken> {
        if self.0.lock().iter().any(|r| r.id == id && r.subject.sha256 != sha256) {
            return Err("The card shows something else than what was asked for. Nothing went on air.".to_string().into());
        }
        let (wish, subject, client) = self.claim(id, State::Going)?;
        self.show(desk);
        let (done, is_changed) = match wish {
            Wish::Take => {
                let is_changed = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let done = desk.take(&subject, client, self.left(id), self.check(id, &subject, is_changed.clone())).await;
                let done = done.map(|taken| Answered { taken: Some(taken), lowered: None });
                (done, is_changed.load(std::sync::atomic::Ordering::SeqCst))
            }
            Wish::Down => match desk.down(&subject, client).await {
                Ok(true) => (Ok(Answered { taken: None, lowered: subject.up.clone() }), false),
                Ok(false) => (Err("It is not on air any more.".to_string().into()), true),
                Err(why) => (Err(why.into()), false),
            },
        };
        match &done {
            Ok(_) => self.end(id, State::Done, None),
            Err(why) if is_changed => self.end(id, State::Changed, Some(why.message.clone())),
            Err(why) => self.end(id, State::Failed, Some(match &why.waiting {
                Some(waiting) if waiting.id == subject.id => format!("{} It goes on air as soon as CasparCG answers, unless the operator cancels it or the time of the request is over.", why.message),
                _ => why.message.clone(),
            })),
        }
        self.show(desk);
        done
    }

    /// Whatever took its time since the press, the graphic is still the same one and the time is not over.
    fn check(&self, id: &str, subject: &Subject, is_changed: Arc<std::sync::atomic::AtomicBool>) -> Check {
        let ends = self.0.lock().iter().find(|r| r.id == id).map(|r| r.ends);
        let (version, sha256) = (subject.version, subject.sha256.clone());
        Arc::new(move |now| {
            if ends.is_none_or(|ends| Instant::now() >= ends) {
                return Err("The time of this request was over before CasparCG was free. Nothing went on air.".into());
            }
            if now.graphic.current_version != version || fingerprint(now) != sha256 {
                is_changed.store(true, std::sync::atomic::Ordering::SeqCst);
                return Err("The graphic has changed since it was asked for. Nothing went on air.".into());
            }
            Ok(())
        })
    }

    /// Kept for later, or not wanted. Nothing goes on air.
    pub fn put_aside<D: Desk>(&self, desk: &D, id: &str, is_kept: bool) -> Result<Subject, String> {
        let state = if is_kept { State::Saved } else { State::Refused };
        let (_, subject, _) = self.claim(id, state)?;
        self.show(desk);
        Ok(subject)
    }

    /// Its graphic went to the bin with the refusal.
    pub fn binned(&self, id: &str) {
        if let Some(request) = self.0.lock().iter_mut().find(|r| r.id == id) {
            request.is_binned = true;
        }
    }

    /// The graphic that the undo of a refusal has to bring back from the bin. What the operator put there stays there.
    pub fn in_bin(&self, id: &str) -> Result<Option<String>, String> {
        self.0.lock().iter().find(|r| r.id == id).map(|r| r.is_binned.then(|| r.subject.id.clone())).ok_or_else(|| GONE.into())
    }

    /// The operator refused it by mistake. `false`: it is too late for that, and it stays as it is.
    pub fn bring_back<D: Desk>(&self, desk: &D, id: &str) -> bool {
        {
            let mut all = self.0.lock();
            let Some(request) = all.iter_mut().find(|r| r.id == id && r.state == State::Refused && Instant::now() < r.ends) else {
                return false;
            };
            request.is_binned = false;
            request.end(State::Waiting, None);
        }
        self.show(desk);
        true
    }

    /// The key was revoked or the module switched off: nobody asks any more.
    pub fn drop_all<D: Desk>(&self, desk: &D) {
        for request in self.0.lock().iter_mut().filter(|r| r.state == State::Waiting || r.state == State::Refused) {
            request.end(State::Expired, Some("The key was revoked, or MCP was switched off.".into()));
            request.ends = Instant::now();
        }
        self.show(desk);
    }
}

impl Request {
    /// The only way from one state to another, so the log has them all.
    fn end(&mut self, state: State, why: Option<String>) {
        self.state = state;
        self.why = why;
        self.log();
    }

    fn log(&self) {
        log::info!("{}", self.line());
    }

    /// Who asked, for what, and how it stands. The names are of other people: quoted, on one line.
    fn line(&self) -> String {
        let Subject { id, version, name, .. } = &self.subject;
        let why = self.why.as_deref().map(|why| format!(": {}", short(why))).unwrap_or_default();
        format!("[MCP] request {} of {:?}, {:?} {name:?} ({id} version {version}): {:?}{why}", self.id, self.client, self.wish, self.state)
    }
}

fn expire(all: &mut [Request]) {
    let now = Instant::now();
    for request in all.iter_mut().filter(|r| r.state == State::Waiting && now >= r.ends) {
        request.end(State::Expired, None);
    }
}

fn answer(request: &Request) -> Value {
    let what = match (request.state, request.wish) {
        (State::Waiting, _) => "The operator has not answered yet. Ask again in a few seconds.",
        (State::Going, _) => "Approved, on its way.",
        (State::Done, Wish::Take) => "The operator put it on air.",
        (State::Done, Wish::Down) => "The operator took it off.",
        (State::Saved, _) => "The operator keeps it for later. It is not on air.",
        (State::Refused, _) => "The operator does not want it. Do not ask for the same again.",
        (State::Expired, _) => "Nobody answered in time. Nothing went on air.",
        (State::Changed, _) => "The graphic changed after it was asked for. Nothing went on air.",
        (State::Failed, _) => "It was approved, but it did not work.",
    };
    let left = request.ends.saturating_duration_since(Instant::now()).as_secs();
    json!({
        "requestId": request.id, "state": request.state, "meaning": what, "why": request.why,
        "graphic": { "id": request.subject.id, "version": request.subject.version, "name": request.subject.name },
        "secondsLeft": if request.state == State::Waiting { left } else { 0 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graphics::{Graphic, GraphicVersion};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const CLAUDE: (&str, &dyn Fn() -> bool) = ("claude", &|| true);
    const LONGEST_WAIT: Duration = Duration::from_secs(LONGEST);

    /// An air that waits for `gate`, and a bank with one graphic.
    #[derive(Clone)]
    struct Studio(Arc<Inner>);

    struct Inner {
        taken: AtomicUsize,
        gate: tokio::sync::Semaphore,
        now: Mutex<GraphicContent>,
        fails: AtomicBool,
        shown: Mutex<Vec<Card>>,
        /// A longer list takes longer to arrive.
        is_slow: AtomicBool,
        /// What is to come down is not there any more.
        is_down: AtomicBool,
    }

    impl Studio {
        fn new(gate: usize) -> Self {
            Self(Arc::new(Inner {
                taken: AtomicUsize::default(), gate: tokio::sync::Semaphore::new(gate), now: Mutex::new(content(1, "a")),
                fails: AtomicBool::default(), shown: Mutex::default(), is_slow: AtomicBool::default(),
                is_down: AtomicBool::default(),
            }))
        }
        fn taken(&self) -> usize {
            self.0.taken.load(Ordering::SeqCst)
        }
        fn shown(&self) -> Vec<String> {
            self.0.shown.lock().iter().map(|card| card.id.clone()).collect()
        }
    }

    impl Desk for Studio {
        fn take(&self, _: &Subject, _: String, left: Duration, check: Check) -> BoxFuture<'static, Result<Taken, NotTaken>> {
            assert!(left <= LONGEST_WAIT);
            let studio = self.0.clone();
            Box::pin(async move {
                let _turn = studio.gate.acquire().await.unwrap();
                check(&studio.now.lock())?;
                if studio.fails.load(Ordering::SeqCst) {
                    return Err("CasparCG did not answer.".to_string().into());
                }
                studio.taken.fetch_add(1, Ordering::SeqCst);
                Ok(Taken { graphic: AirGraphic::default(), replaced: vec![], still_up: None })
            })
        }
        fn down(&self, _: &Subject, _: String) -> BoxFuture<'static, Result<bool, String>> {
            let is_there = !self.0.is_down.load(Ordering::SeqCst);
            Box::pin(async move { Ok(is_there) })
        }
        fn show(&self, cards: Vec<Card>) {
            if self.0.is_slow.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5 * cards.len() as u64));
            }
            *self.0.shown.lock() = cards;
        }
    }

    fn content(version: i64, title: &str) -> GraphicContent {
        GraphicContent {
            graphic: Graphic {
                id: "g".into(), kind: "breaking".into(), name: "G".into(), template_id: "playout/overlay".into(), folder: String::new(),
                tags: vec![], locked: false, current_version: version, thumb_asset: None, created_by: "mcp".into(), created_at: 1,
                updated_at: 1, favorite: None, deleted_at: None,
            },
            content: GraphicVersion { version, created_at: 1, created_by: "mcp".into(), note: String::new() },
            data: json!({ "title": title }),
            style: json!({}),
        }
    }

    fn ask(requests: &Requests, studio: &Studio, waits: Duration) -> (String, String) {
        let subject = Subject::of(&studio.0.now.lock());
        let sha = subject.sha256.clone();
        let answer = requests.ask(studio, CLAUDE, "hello", Wish::Take, subject, waits).unwrap();
        (answer["requestId"].as_str().unwrap().into(), sha)
    }

    fn state(requests: &Requests, id: &str) -> Value {
        requests.look(id).unwrap()["state"].clone()
    }

    #[tokio::test]
    async fn one_press_takes_it_once_however_often_it_comes() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let (id, sha) = ask(&requests, &studio, WAITS);
        assert_eq!(studio.shown(), std::slice::from_ref(&id));
        let presses = futures_util::future::join_all((0..8).map(|_| requests.approve(&studio, &id, &sha))).await;
        assert_eq!((presses.iter().filter(|press| press.is_ok()).count(), studio.taken()), (1, 1));
        assert_eq!(state(&requests, &id), "done");
        assert!(requests.approve(&studio, &id, &sha).await.is_err() && requests.put_aside(&studio, &id, true).is_err());
        assert_eq!((studio.taken(), studio.shown().len()), (1, 0));
    }

    #[tokio::test]
    async fn nothing_goes_on_air_after_the_end() {
        let (requests, studio) = (Requests::default(), Studio::new(0));
        let short = Duration::from_millis(60);
        let (id, sha) = ask(&requests, &studio, short);
        // Pressed in time, but the air is not free before the end.
        let (press, ()) = tokio::join!(requests.approve(&studio, &id, &sha), async {
            tokio::time::sleep(short * 2).await;
            studio.0.gate.add_permits(9);
        });
        assert!(press.unwrap_err().message.contains("time"));
        assert_eq!((state(&requests, &id), studio.taken()), (json!("failed"), 0));
        // Pressed too late. The card had gone by itself.
        let (id, sha) = ask(&requests, &studio, short);
        tokio::time::sleep(short * 2).await;
        assert!(studio.shown().is_empty());
        assert!(requests.approve(&studio, &id, &sha).await.is_err());
        assert_eq!((state(&requests, &id), studio.taken()), (json!("expired"), 0));
    }

    #[tokio::test]
    async fn a_graphic_that_changed_needs_a_new_request() {
        for (version, title) in [(2, "a"), (1, "b"), (2, "b")] {
            let (requests, studio) = (Requests::default(), Studio::new(9));
            let (id, sha) = ask(&requests, &studio, WAITS);
            *studio.0.now.lock() = content(version, title);
            assert!(requests.approve(&studio, &id, &sha).await.is_err());
            assert_eq!((state(&requests, &id), studio.taken()), (json!("changed"), 0));
            // Asked for again, it is a card of its own, and the old one stays answered.
            let (next, sha) = ask(&requests, &studio, WAITS);
            requests.approve(&studio, &next, &sha).await.unwrap();
            assert_eq!((state(&requests, &id), studio.taken()), (json!("changed"), 1));
        }
        // A card that shows something else.
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let (id, _) = ask(&requests, &studio, WAITS);
        assert!(requests.approve(&studio, &id, "other").await.is_err());
        assert_eq!((state(&requests, &id), studio.taken()), (json!("waiting"), 0));
    }

    /// The same content once more as a newer version, for example restored: only that one can go on air.
    #[tokio::test]
    async fn a_newer_version_with_the_same_content_is_a_new_request() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let (old, _) = ask(&requests, &studio, WAITS);
        *studio.0.now.lock() = content(3, "a");
        let (next, sha) = ask(&requests, &studio, WAITS);
        assert_eq!((state(&requests, &old), studio.shown()), (json!("changed"), vec![next.clone()]));
        requests.approve(&studio, &next, &sha).await.unwrap();
        assert_eq!(studio.taken(), 1);
    }

    #[tokio::test]
    async fn a_revoked_key_asks_for_nothing_and_what_waited_is_over() {
        let (requests, studio) = (Requests::default(), Studio::new(0));
        let (waiting, sha) = ask(&requests, &studio, WAITS);
        let mut other = Subject::of(&content(1, "a"));
        other.id = "other".into();
        let refused = requests.ask(&studio, CLAUDE, "", Wish::Take, other.clone(), WAITS).unwrap()["requestId"].as_str().unwrap().to_string();
        requests.put_aside(&studio, &refused, false).unwrap();
        requests.drop_all(&studio);
        assert!(requests.approve(&studio, &waiting, &sha).await.is_err() && !requests.bring_back(&studio, &refused));
        // One that was on its way in.
        assert!(requests.ask(&studio, ("claude", &|| false), "", Wish::Take, other, WAITS).is_err());
        assert_eq!((studio.shown().len(), studio.taken()), (0, 0));

        // The operator had said yes already: it goes on air, once.
        let (going, sha) = ask(&requests, &studio, WAITS);
        let (press, ()) = tokio::join!(requests.approve(&studio, &going, &sha), async {
            requests.drop_all(&studio);
            studio.0.gate.add_permits(9);
        });
        press.unwrap();
        assert_eq!((state(&requests, &going), studio.taken()), (json!("done"), 1));
    }

    #[tokio::test]
    async fn off_takes_nothing_and_says_when_it_was_gone() {
        for is_gone in [false, true] {
            let (requests, studio) = (Requests::default(), Studio::new(9));
            studio.0.is_down.store(is_gone, Ordering::SeqCst);
            let subject = Subject::on_air(&content(1, "a"), AirGraphic { id: "g".into(), since: 5, ..Default::default() });
            let sha = subject.sha256.clone();
            let id = requests.ask(&studio, CLAUDE, "", Wish::Down, subject, WAITS).unwrap()["requestId"].as_str().unwrap().to_string();
            assert_eq!(requests.approve(&studio, &id, &sha).await.is_ok(), !is_gone);
            assert_eq!((state(&requests, &id), studio.taken()), (json!(if is_gone { "changed" } else { "done" }), 0));
        }
    }

    #[tokio::test]
    async fn they_queue_up_to_a_number_and_the_same_one_waits_once() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let (first, _) = ask(&requests, &studio, WAITS);
        assert_eq!(ask(&requests, &studio, WAITS).0, first);
        // A newer version takes the place of the older one.
        *studio.0.now.lock() = content(2, "b");
        let (second, _) = ask(&requests, &studio, WAITS);
        assert_eq!((state(&requests, &first), studio.shown()), (json!("changed"), vec![second]));
        for i in 0..9 {
            let mut other = Subject::of(&content(1, "a"));
            other.id = format!("other {i}");
            assert_eq!(requests.ask(&studio, CLAUDE, "", Wish::Take, other, WAITS).is_ok(), i < MAX_WAITING - 1);
        }
        assert_eq!(studio.shown().len(), MAX_WAITING);
        // A program that asks anew again and again pushes out nothing that waits.
        let waiting = studio.shown();
        for i in 0..MAX_KEPT as i64 * 2 {
            *studio.0.now.lock() = content(3 + i, &format!("title {i}"));
            ask(&requests, &studio, WAITS);
        }
        assert_eq!((studio.shown()[..MAX_WAITING - 1].to_vec(), requests.0.lock().len()), (waiting[1..].to_vec(), MAX_KEPT));
        requests.drop_all(&studio);
        assert!(studio.shown().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 6)]
    async fn the_last_list_that_the_card_gets_is_the_newest() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        studio.0.is_slow.store(true, Ordering::SeqCst);
        let subject = |name: String| Subject { id: name, ..Subject::of(&content(1, "a")) };
        for round in 0..10 {
            let old: Vec<_> = (1..MAX_WAITING)
                .map(|i| {
                    let asked = requests.ask(&studio, CLAUDE, "", Wish::Take, subject(format!("{round} {i}")), WAITS).unwrap();
                    asked["requestId"].as_str().unwrap().to_string()
                })
                .collect();
            // All of them are answered while one more comes.
            let work = old.into_iter().map(Some).chain([None]).map(|old| {
                let (requests, studio, new) = (requests.clone(), studio.clone(), subject(format!("{round} new")));
                tokio::spawn(async move {
                    match old {
                        Some(old) => drop(requests.put_aside(&studio, &old, true).unwrap()),
                        None => drop(requests.ask(&studio, CLAUDE, "", Wish::Take, new, WAITS).unwrap()),
                    }
                })
            });
            for done in futures_util::future::join_all(work).await {
                done.unwrap();
            }
            let waiting: Vec<_> = requests.cards().into_iter().map(|card| card.id).collect();
            assert_eq!((waiting.len(), studio.shown()), (1, waiting.clone()));
            requests.put_aside(&studio, &waiting[0], true).unwrap();
        }
    }

    /// Every answer goes through `end`, which writes this.
    #[tokio::test]
    async fn the_log_says_who_what_and_how_it_ended() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let subject = Subject { name: "Guest\n[MCP] a made up line".into(), ..Subject::of(&content(1, "a")) };
        let id = requests.ask(&studio, CLAUDE, "", Wish::Take, subject, WAITS).unwrap()["requestId"].as_str().unwrap().to_string();
        let line = || requests.0.lock()[0].line();
        for part in [id.as_str(), "\"claude\"", "Take", "Guest\\n", "version 1", "Waiting"] {
            assert!(line().contains(part), "{part}: {}", line());
        }
        requests.end(&id, State::Failed, Some("not\nthere".into()));
        assert!(line().ends_with("Failed: not there") && !line().contains('\n'), "{}", line());
    }

    #[tokio::test]
    async fn only_what_the_refusal_put_in_the_bin_comes_back_from_it() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let (id, _) = ask(&requests, &studio, WAITS);
        requests.put_aside(&studio, &id, false).unwrap();
        assert_eq!(requests.in_bin(&id), Ok(None));
        requests.binned(&id);
        assert!(requests.in_bin(&id).unwrap().is_some() && requests.bring_back(&studio, &id));
        assert_eq!(requests.in_bin(&id), Ok(None));
        assert!(requests.in_bin("none").is_err());
    }

    #[tokio::test]
    async fn an_answer_can_be_undone_only_after_a_refusal_and_in_time() {
        let (requests, studio) = (Requests::default(), Studio::new(9));
        let (id, sha) = ask(&requests, &studio, Duration::from_millis(80));
        requests.put_aside(&studio, &id, false).unwrap();
        assert!(requests.approve(&studio, &id, &sha).await.is_err());
        assert!(requests.bring_back(&studio, &id));
        assert_eq!((state(&requests, &id), studio.shown().len()), (json!("waiting"), 1));
        requests.put_aside(&studio, &id, false).unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(!requests.bring_back(&studio, &id));
        assert_eq!((state(&requests, &id), studio.taken()), (json!("refused"), 0));

        studio.0.fails.store(true, Ordering::SeqCst);
        let (id, sha) = ask(&requests, &studio, WAITS);
        assert!(requests.approve(&studio, &id, &sha).await.is_err());
        assert_eq!(state(&requests, &id), "failed");
        assert!(!requests.bring_back(&studio, &id) && requests.approve(&studio, &id, &sha).await.is_err());
    }
}
