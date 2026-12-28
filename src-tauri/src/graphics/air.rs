//! The graphics of the bar on air: layers 36 to 38, one graphic on each. A title (36) and breaking
//! news (37) cover the same part of the picture, so a take on one lowers what is up on the other.
//!
//! What is up is kept here and in the recovery checkpoint, with the data that were sent, so it
//! comes back after a restart also without the bank. One order at a time: a take, a down and the
//! check after a connect wait for each other. No other layer is ever named here.

use super::bank::{now_ms, GraphicContent, OnAirEntry};
use crate::amcp::{cg_add_cmd, cg_stop_cmd, cg_update_cmd, clear_layer_cmd, AmcpClient, AmcpResponse};
use crate::caspar_layers::{CasparLayer, PROGRAM_CHANNEL};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// The payload is the whole list of what is on air.
const AIR_EVENT: &str = "graphics://air";
const TEMPLATE: &str = "playout/overlay";
const LAYERS: [u16; 3] = [CasparLayer::Titles.layer(), CasparLayer::Breaking.layer(), CasparLayer::Corner.layer()];
/// The layers whose graphics cover the same part of the picture.
const SAME_PLACE: [u16; 2] = [CasparLayer::Titles.layer(), CasparLayer::Breaking.layer()];
/// A graphic leaves in 0.4 s; after this its page goes too.
const LEAVE_TIME: Duration = Duration::from_millis(600);
/// After these a layer that `INFO` did not tell about is asked again. Then the next connect asks.
const ASK_AGAIN: [Duration; 3] = [Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];
/// A layer that is empty gets its graphic back only if it was on air this recently: old breaking news
/// must not come up by itself. In milliseconds, as `Shown::seen_at`.
const COMES_BACK_WITHIN: i64 = 10 * 60 * 1000;
/// `Air::seen` writes the checkpoint no more often than this.
const KEEP_SEEN_EVERY: i64 = 30 * 1000;
/// How soon a heartbeat asks again what a layer has, when the last answer was lost.
const ASK_EVERY: i64 = 30 * 1000;
/// The page makes a long text fit. This only keeps the command short.
const MAX_TEXT_CHARS: usize = 300;
const MAX_REQUESTER_CHARS: usize = 60;
/// What `overlay.html` needs of the look on air, to stay clear of the rating badge and the logo.
const LOOK_KEYS: [&str; 6] = ["anchorPosition", "topOffsetPx", "badgeSizePx", "textOffsetYPx", "logoTopPx", "logoSize"];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AirGraphic {
    pub layer: u16,
    pub id: String,
    pub version: i64,
    pub kind: String,
    pub name: String,
    pub title: String,
    /// UTC, in milliseconds.
    pub since: i64,
    pub requested_by: String,
    /// Who said yes, when a program asked for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_by: Option<String>,
}

/// Whose order it is.
#[derive(Clone, Copy, Debug)]
pub struct By<'a> {
    pub requested: &'a str,
    pub approved: Option<&'a str>,
    /// The order is not good after this, in milliseconds of UTC. The operator's own has no end.
    pub until: Option<i64>,
}

/// The `until` of an order that is good for so long.
pub fn ends_after(left: Duration) -> Option<i64> {
    Some(now_ms().saturating_add(i64::try_from(left.as_millis()).unwrap_or(i64::MAX)))
}

impl<'a> By<'a> {
    pub const fn operator(requested: &'a str) -> Self {
        Self { requested, approved: None, until: None }
    }

    fn of(graphic: &'a AirGraphic) -> Self {
        Self { requested: &graphic.requested_by, approved: graphic.approved_by.as_deref(), until: None }
    }
}

const OPERATOR: By<'static> = By::operator("operator");

/// A graphic with the data its page got. This is what the checkpoint keeps.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Shown {
    #[serde(flatten)]
    pub graphic: AirGraphic,
    pub data: Value,
    /// When it was last known to be on air: UTC, in milliseconds. 0 in the checkpoint of an earlier build.
    pub seen_at: i64,
    /// Only while nobody knows whether its take ran: it does not come on air after this.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
}

impl Shown {
    /// Too long off air to come back by itself. A time in the future, after the clock of the PC went
    /// back, is recent.
    fn is_old(&self, now: i64) -> bool {
        let last = if self.seen_at == 0 { self.graphic.since } else { self.seen_at };
        now.saturating_sub(last) > COMES_BACK_WITHIN
    }

    fn has_ended(&self, now: i64) -> bool {
        self.until.is_some_and(|until| now >= until)
    }
}

/// What a take should have lowered, and may still be up over it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StillUp {
    pub layer: u16,
    /// `None`: nobody knows what it is, only that something may be there.
    pub graphic: Option<AirGraphic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Taken {
    pub graphic: AirGraphic,
    /// What it took the place of, on its own layer and on the other one of the same place. Not the
    /// same version of itself.
    pub replaced: Vec<AirGraphic>,
    /// It is on air, but this did not come down. The log says why.
    pub still_up: Option<StillUp>,
}

/// Why a take is not on air.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotTaken {
    pub message: String,
    /// The reply to the take of this one was lost, now or before, and the next check puts it in the
    /// place that was asked for. A down cancels that.
    pub waiting: Option<Box<AirGraphic>>,
}

impl From<String> for NotTaken {
    fn from(message: String) -> Self {
        Self { message, waiting: None }
    }
}

/// What the graphics need from outside. The tests have an engine of their own.
pub(crate) trait Station: Clone + Send + Sync + 'static {
    fn send(&self, cmd: String) -> impl Future<Output = Result<AmcpResponse, String>> + Send;
    fn content(&self, id: String, version: Option<i64>) -> impl Future<Output = Result<GraphicContent, String>> + Send;
    fn look(&self) -> impl Future<Output = Option<Value>> + Send;
    /// Does not wait, and a failure stops nothing.
    fn log(&self, entry: OnAirEntry);
    /// Goes to the checkpoint. Called with the slots locked, so that the last one is the newest.
    fn keep(&self, kept: Vec<Shown>);
    /// Goes to the screens.
    fn changed(&self, on_air: Vec<AirGraphic>);
    /// The number of the connection to the engine. An engine that started again has another one.
    fn connection(&self) -> u64;
    fn now(&self) -> i64 {
        now_ms()
    }
    fn wait(&self, time: Duration) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(time)
    }
}

#[derive(Default, Clone, PartialEq)]
struct Slot {
    up: Option<Shown>,
    /// The engine has it. `false`: not known yet, or the engine refused to take it back. The next
    /// connect or deploy tries again.
    confirmed: bool,
    /// The reply to a command was lost: the layer may have something else than `up`.
    doubt: bool,
    /// The operator asked for it to come down, and no reply came. The next check does it.
    leaving: bool,
    /// The reply to its take was lost. The log hears of it when it is known to be on air.
    is_unlogged: bool,
    /// How many times a page was loaded. The clear after a down compares it.
    loads: u64,
    /// The connection on which it was confirmed.
    connection: u64,
}

impl Slot {
    fn on_air(&self) -> Option<&Shown> {
        self.up.as_ref().filter(|_| self.confirmed)
    }
}

enum Failure {
    /// The engine did not answer, and the layer was not touched.
    Unreachable(String),
    /// The engine, or its template folder, said no. The layer is as it was.
    Refused(String),
    /// Nobody knows whether the command ran.
    Lost(String),
}

impl Failure {
    fn why(self) -> String {
        match self {
            Self::Refused(why) => why,
            Self::Unreachable(why) | Self::Lost(why) => format!("CasparCG did not answer: {why}"),
        }
    }
}

/// What a layer has, from the answer to `INFO`.
#[derive(Debug, PartialEq)]
enum Found {
    Empty,
    Ours,
    Other,
}

#[derive(Default)]
struct Inner {
    turn: tokio::sync::Mutex<()>,
    slots: parking_lot::Mutex<[Slot; 3]>,
    /// How many times `reconcile` was called: a newer one ends the one that still asks.
    checks: AtomicU64,
    /// When the checkpoint was last given what is up.
    kept_at: AtomicI64,
    /// When the last check began.
    asked_at: AtomicI64,
    /// It ended without an answer about every layer.
    gave_up: AtomicBool,
}

#[derive(Clone, Default)]
pub(crate) struct Air(Arc<Inner>);

impl Air {
    /// `left` is what the last session had on air.
    pub fn new(left: Vec<Shown>) -> Self {
        let air = Self::default();
        for shown in left {
            if let Some(i) = LAYERS.iter().position(|layer| *layer == shown.graphic.layer) {
                air.0.slots.lock()[i].up = Some(shown);
            }
        }
        air
    }

    pub fn on_air(&self) -> Vec<AirGraphic> {
        self.0.slots.lock().iter().filter_map(|slot| slot.on_air()).map(|shown| shown.graphic.clone()).collect()
    }

    fn slot(&self, layer: u16) -> Slot {
        LAYERS.iter().position(|l| *l == layer).map(|i| self.0.slots.lock()[i].clone()).unwrap_or_default()
    }

    /// What the next check will put into the place of this layer, although no screen shows it now.
    fn waiting(&self, layer: u16) -> Option<AirGraphic> {
        std::iter::once(layer)
            .chain(other_of_place(layer))
            .map(|layer| self.slot(layer))
            .filter(|slot| slot.doubt && !slot.confirmed && !slot.leaving)
            .filter_map(|slot| slot.up)
            .map(|up| up.graphic)
            .max_by_key(|up| up.since)
    }

    /// Only with the turn.
    fn set<S: Station>(&self, station: &S, layer: u16, slot: Slot) {
        let Some(i) = LAYERS.iter().position(|l| *l == layer) else { return };
        let before = {
            let mut slots = self.0.slots.lock();
            let before = std::mem::replace(&mut slots[i], slot.clone());
            if before.up != slot.up || before.leaving != slot.leaving {
                self.keep(station, &slots);
            }
            before
        };
        let shown = |slot: &Slot| slot.up.as_ref().map(|up| (up.graphic.clone(), up.data.clone()));
        if before.confirmed != slot.confirmed || shown(&before) != shown(&slot) {
            station.changed(self.on_air());
        }
    }

    fn keep<S: Station>(&self, station: &S, slots: &[Slot; 3]) {
        self.0.kept_at.store(station.now(), Ordering::SeqCst);
        station.keep(slots.iter().filter(|slot| !slot.leaving).filter_map(|slot| slot.up.clone()).collect());
    }

    /// The engine answered. A connect can happen inside a command, and nobody else hears of it: then
    /// the check starts here. Also when the last one ended without an answer, or a reply was lost:
    /// somebody has to ask what is there. But not each time.
    pub async fn seen<S: Station>(&self, station: &S) {
        let is_open = self.0.gave_up.load(Ordering::SeqCst) || self.0.slots.lock().iter().any(|slot| slot.doubt);
        let is_time = station.now().abs_diff(self.0.asked_at.load(Ordering::SeqCst)) >= ASK_EVERY.unsigned_abs();
        if self.still_up(station) || (is_open && is_time) {
            self.reconcile(station).await;
        }
    }

    /// What is confirmed is still on air. Does not wait for the turn. Only for what was confirmed on
    /// this very connection: another engine may answer now, and until the check nobody knows what
    /// that one has. `true`: that check is needed.
    fn still_up<S: Station>(&self, station: &S) -> bool {
        let (now, connection) = (station.now(), station.connection());
        let mut slots = self.0.slots.lock();
        let (mut is_any, mut is_other) = (false, false);
        for slot in slots.iter_mut().filter(|slot| slot.confirmed) {
            match &mut slot.up {
                Some(up) if slot.connection == connection => {
                    up.seen_at = now;
                    is_any = true;
                }
                Some(_) => is_other |= !slot.doubt,
                None => {}
            }
        }
        if is_any && now.abs_diff(self.0.kept_at.load(Ordering::SeqCst)) >= KEEP_SEEN_EVERY.unsigned_abs() {
            self.keep(station, &slots);
        }
        is_other
    }

    pub async fn take<S: Station>(&self, station: &S, id: String, version: Option<i64>, requested_by: &str) -> Result<Taken, NotTaken> {
        self.take_if(station, id, version, By::operator(requested_by), |_| Ok(())).await
    }

    /// `check` sees the graphic when it is its turn, right before anything is sent. Its error leaves
    /// the air as it is.
    pub async fn take_if<S: Station>(
        &self,
        station: &S,
        id: String,
        version: Option<i64>,
        by: By<'_>,
        check: impl Fn(&GraphicContent) -> Result<(), String> + Send,
    ) -> Result<Taken, NotTaken> {
        // First of all: what is pressed after this, a STOP too, comes after it.
        let _turn = self.0.turn.lock().await;
        let content = station.content(id, version).await?;
        let name = &content.graphic.name;
        if content.graphic.deleted_at.is_some() {
            return Err(format!("{name} has been deleted.").into());
        }
        let Some(layer) = CasparLayer::of_graphic(&content.graphic.kind).map(CasparLayer::layer) else {
            return Err(format!("{name} is not a graphic of the bar.").into());
        };
        let data = data_for(&content, station.look().await.as_ref())?;
        check(&content)?;
        let slot = self.slot(layer);
        let before = slot.on_air().map(|shown| shown.graphic.clone());
        let is_page_there = !slot.doubt && before.as_ref().is_some_and(|g| g.kind == content.graphic.kind);

        let mut loads = slot.loads;
        let mut sent = Err(Failure::Refused(String::new()));
        if is_page_there {
            sent = order(station, cg_update_cmd(PROGRAM_CHANNEL, layer, 1, &data.to_string())).await;
        }
        // No page of ours, or one that went away.
        if let Err(Failure::Refused(_)) = sent {
            sent = add(station, layer, &data, by.until).await;
            loads += 1;
        }
        let is_same = before.as_ref().is_some_and(|g| g.id == content.graphic.id && g.version == content.content.version);
        let other = other_of_place(layer);
        let beside = other.and_then(|other| self.slot(other).up).map(|shown| shown.graphic);
        let graphic = match &before {
            // Beside another one it was taken last again, and `since` has to say so.
            Some(same) if is_same && beside.is_none() => same.clone(),
            _ => AirGraphic {
                layer,
                id: content.graphic.id.clone(),
                version: content.content.version,
                kind: content.graphic.kind.clone(),
                name: name.clone(),
                title: data["title"].as_str().unwrap_or_default().to_string(),
                // Later than what is up there, also when the clock of the PC went back.
                since: station.now().max(beside.as_ref().map_or(0, |up| up.since + 1)),
                requested_by: plain(by.requested, MAX_REQUESTER_CHARS),
                approved_by: by.approved.map(|who| plain(who, MAX_REQUESTER_CHARS)),
            },
        };
        if let Err(failure) = sent {
            if matches!(failure, Failure::Lost(_)) {
                // In the place of another one: the engine may have either. The one that was asked for
                // last is put there by the next check, and not the one that it was to replace.
                let next = if beside.is_some() || (!is_same && slot.up.is_some()) {
                    Slot {
                        up: Some(Shown { graphic, data, seen_at: station.now(), until: by.until }),
                        confirmed: false,
                        doubt: true,
                        leaving: false,
                        is_unlogged: !is_same,
                        ..slot
                    }
                } else {
                    Slot { doubt: true, ..slot }
                };
                self.set(station, layer, next);
            }
            return Err(NotTaken { message: failure.why(), waiting: self.waiting(layer).map(Box::new) });
        }

        self.set(station, layer, Slot {
            up: Some(Shown { graphic: graphic.clone(), data, seen_at: station.now(), until: None }),
            confirmed: true,
            doubt: false,
            leaving: false,
            is_unlogged: false,
            loads,
            connection: station.connection(),
        });
        if !is_same {
            log(station, &graphic, if before.is_some() { "replace" } else { "take" }, By::of(&graphic));
        }
        let mut replaced: Vec<_> = before.filter(|_| !is_same).into_iter().collect();
        let mut still_up = None;
        if let Some(other) = other {
            match self.lower(station, other, false, By::of(&graphic)).await {
                Ok(lowered) => replaced.extend(lowered),
                Err(why) => {
                    let what = beside.as_ref().map_or("something", |up| &up.name);
                    log::warn!("[Graphics] '{what}' on layer {other} did not come down for '{}': {why}", graphic.name);
                    still_up = Some(StillUp { layer: other, graphic: beside });
                }
            }
        }
        Ok(Taken { graphic, replaced, still_up })
    }

    pub async fn down<S: Station>(&self, station: &S, layer: u16) -> Result<Option<AirGraphic>, String> {
        if !LAYERS.contains(&layer) {
            return Err(format!("Layer {layer} has no graphic of the bar."));
        }
        let _turn = self.0.turn.lock().await;
        // The reply to the take of one beside it was lost: the bar does not show it, and the next
        // check would put it into the place that the operator just emptied.
        if let Some(other) = other_of_place(layer).filter(|other| self.slot(*other).is_unlogged) {
            if let Err(why) = self.lower(station, other, false, OPERATOR).await {
                log::warn!("[Graphics] layer {other} did not come down with layer {layer}: {why}");
            }
        }
        self.lower(station, layer, false, OPERATOR).await
    }

    /// The one that waits after a take without a reply (`NotTaken::waiting`) does not come any more,
    /// and its place is empty: also of the one it was to replace. False when it is not there any
    /// more. What was taken after it stays.
    pub async fn cancel<S: Station>(&self, station: &S, id: &str, since: i64) -> Result<bool, String> {
        self.lower_this(station, id, since, OPERATOR).await
    }

    /// One take of a graphic and nothing that came after it.
    pub async fn lower_this<S: Station>(&self, station: &S, id: &str, since: i64, by: By<'_>) -> Result<bool, String> {
        let _turn = self.0.turn.lock().await;
        let since_of = |layer| self.slot(layer).up.map(|up| (up.graphic.id, up.graphic.since));
        let Some(layer) = LAYERS.into_iter().find(|layer| since_of(*layer).is_some_and(|up| up.0 == id && up.1 == since)) else {
            return Ok(false);
        };
        let first = self.lower(station, layer, false, by).await;
        let older = other_of_place(layer).filter(|other| since_of(*other).is_none_or(|up| up.1 < since));
        let second = match older {
            Some(other) => self.lower(station, other, false, by).await,
            None => Ok(None),
        };
        first.and(second).map(|_| true)
    }

    /// Every layer is tried, also after one that fails. With `is_stop` nothing comes back later,
    /// even if the engine is away now: the operator pressed STOP.
    pub async fn all_down<S: Station>(&self, station: &S, is_stop: bool) -> Result<Vec<AirGraphic>, String> {
        let _turn = self.0.turn.lock().await;
        let mut down = Vec::new();
        let mut failed = None;
        for layer in LAYERS {
            match self.lower(station, layer, is_stop, OPERATOR).await {
                Ok(graphic) => down.extend(graphic),
                Err(why) => failed = Some(why),
            }
        }
        failed.map_or(Ok(down), Err)
    }

    /// Only with the turn.
    async fn lower<S: Station>(&self, station: &S, layer: u16, is_stop: bool, by: By<'_>) -> Result<Option<AirGraphic>, String> {
        let slot = self.slot(layer);
        if slot.up.is_none() && !slot.doubt {
            return Ok(None);
        }
        // A refusal means that there is nothing on the layer.
        let (was_there, lost) = match order(station, cg_stop_cmd(PROGRAM_CHANNEL, layer, 1)).await {
            Ok(()) => (true, None),
            Err(Failure::Refused(_)) => (false, None),
            Err(failure) => (false, Some(failure.why())),
        };
        if let Some(why) = lost.as_ref().filter(|_| !is_stop) {
            self.set(station, layer, Slot { doubt: true, leaving: slot.up.is_some(), ..slot });
            return Err(why.clone());
        }
        let graphic = slot.up.as_ref().filter(|_| slot.confirmed || was_there).map(|shown| shown.graphic.clone());
        self.set(station, layer, Slot { up: None, confirmed: false, doubt: lost.is_some(), leaving: false, is_unlogged: false, ..slot });
        if let Some(graphic) = &graphic {
            log(station, graphic, "down", by);
        }
        self.clear_later(station, layer, slot.loads);
        Ok(graphic)
    }

    /// Takes the page away when the graphic has left, unless another one came meanwhile.
    fn clear_later<S: Station>(&self, station: &S, layer: u16, loads: u64) {
        let (air, station) = (self.clone(), station.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LEAVE_TIME).await;
            let _turn = air.0.turn.lock().await;
            if air.slot(layer).loads == loads {
                air.clear(&station, layer).await;
            }
        });
    }

    /// Only with the turn, and for a layer with nothing up.
    async fn clear<S: Station>(&self, station: &S, layer: u16) {
        match order(station, clear_layer_cmd(PROGRAM_CHANNEL, layer)).await {
            Ok(()) | Err(Failure::Refused(_)) => self.set(station, layer, Slot { doubt: false, ..self.slot(layer) }),
            Err(failure) => {
                self.set(station, layer, Slot { doubt: true, ..self.slot(layer) });
                log::warn!("[Graphics] layer {layer} was not cleared: {}", failure.why());
            }
        }
    }

    /// After a connect and after a deploy: makes the engine and this record agree. An engine that
    /// started again gets what was up a short time ago (`COMES_BACK_WITHIN`); one that kept running
    /// has it, however old it is, and gets nothing. Of two in the same place only the one taken last
    /// stays, and one that was asked to come down does. A layer that the engine does not tell about is asked again for a few seconds, and
    /// meanwhile nobody says that its graphic is on air.
    pub async fn reconcile<S: Station>(&self, station: &S) {
        let mine = self.0.checks.fetch_add(1, Ordering::SeqCst) + 1;
        self.0.gave_up.store(false, Ordering::SeqCst);
        self.0.asked_at.store(station.now(), Ordering::SeqCst);
        let mut open = LAYERS.map(|layer| (layer, None)).to_vec();
        let mut pauses = ASK_AGAIN.into_iter();
        loop {
            {
                let _turn = self.0.turn.lock().await;
                if self.0.checks.load(Ordering::SeqCst) != mine {
                    return;
                }
                // After a take or a down the layer is known.
                open.retain(|(layer, left): &(u16, Option<Slot>)| left.as_ref().is_none_or(|left| *left == self.slot(*layer)));
                open = self.check(station, open.iter().map(|(layer, _)| *layer).collect()).await;
            }
            if open.is_empty() {
                return;
            }
            let Some(pause) = pauses.next() else {
                self.0.gave_up.store(true, Ordering::SeqCst);
                log::warn!("[Graphics] CasparCG did not say what is on layers {:?}", open.iter().map(|(layer, _)| layer).collect::<Vec<_>>());
                return;
            };
            station.wait(pause).await;
        }
    }

    /// Only with the turn. Returns the layers that are still not known, and how it left them.
    async fn check<S: Station>(&self, station: &S, layers: Vec<u16>) -> Vec<(u16, Option<Slot>)> {
        let mut unknown = Vec::new();
        let look = station.look().await;
        let since = |layer| self.slot(layer).up.map(|shown| shown.graphic.since);
        // Of two in the same place the one taken last goes first: if it is too old to come back,
        // the other one may.
        let mut layers = layers;
        layers.sort_by_key(|layer| std::cmp::Reverse(other_of_place(*layer).and_then(|_| since(*layer))));
        for layer in layers {
            let found = match station.send(format!("INFO {PROGRAM_CHANNEL}-{layer}")).await {
                Ok(reply) if reply.is_ok() => find_on_layer(&reply.body, layer),
                Ok(reply) if reply.code == 404 => Some(Found::Empty),
                _ => None,
            };
            let slot = self.slot(layer);
            let Some(found) = found else {
                let slot = Slot { confirmed: false, ..slot };
                self.set(station, layer, slot.clone());
                unknown.push((layer, Some(slot)));
                continue;
            };
            let Some(up) = slot.up.clone() else {
                match found {
                    // Of a take whose reply was lost, or from before a STOP. No screen shows it.
                    Found::Ours => self.clear(station, layer).await,
                    Found::Empty | Found::Other => self.set(station, layer, Slot { doubt: false, ..slot }),
                }
                continue;
            };
            let is_beaten = other_of_place(layer).and_then(since).is_some_and(|other| {
                // At the same moment: breaking news.
                other > up.graphic.since || (other == up.graphic.since && layer == SAME_PLACE[0])
            });
            // Then nobody knows which one the layer has, and it is emptied.
            let has_ended = up.has_ended(station.now());
            if has_ended {
                log::warn!("[Graphics] the time to take '{}' was over before CasparCG answered", up.graphic.name);
            }
            if is_beaten || slot.leaving || has_ended {
                match found {
                    Found::Ours => {
                        if let Err(why) = self.lower(station, layer, false, OPERATOR).await {
                            log::warn!("[Graphics] '{}' did not come down: {why}", up.graphic.name);
                        }
                    }
                    Found::Empty | Found::Other => {
                        self.set(station, layer, Slot { up: None, confirmed: false, doubt: false, leaving: false, ..slot });
                    }
                }
                continue;
            }
            let mut data = up.data.clone();
            data["look"] = look_for(look.as_ref());
            let now = Shown { data, seen_at: station.now(), ..up.clone() };
            match found {
                // After a new start of Aether the end alone says that it was never seen there.
                Found::Ours if !slot.doubt && up.until.is_none() => {
                    // The badge may have moved to where the graphic is.
                    let moved = now.data != up.data
                        && order(station, cg_update_cmd(PROGRAM_CHANNEL, layer, 1, &now.data.to_string())).await.is_ok();
                    self.set(station, layer, Slot {
                        up: Some(if moved { now } else { Shown { seen_at: now.seen_at, ..up } }),
                        confirmed: true,
                        connection: station.connection(),
                        ..slot
                    });
                }
                Found::Empty if up.is_old(now.seen_at) => {
                    log::warn!("[Graphics] '{}' was last on air too long ago to come back on layer {layer}", up.graphic.name);
                    self.set(station, layer, Slot { up: None, confirmed: false, doubt: false, ..slot });
                }
                Found::Ours | Found::Empty => {
                    let next = match add(station, layer, &now.data, up.until).await {
                        Ok(()) => Slot {
                            up: Some(Shown { seen_at: station.now(), until: None, ..now }),
                            confirmed: true,
                            doubt: false,
                            leaving: false,
                            is_unlogged: false,
                            loads: slot.loads + 1,
                            connection: station.connection(),
                        },
                        Err(Failure::Lost(_)) => Slot { confirmed: false, doubt: true, ..slot },
                        // Also when it is refused: the next deploy may bring the page that is missing.
                        Err(Failure::Unreachable(why) | Failure::Refused(why)) => {
                            log::warn!("[Graphics] '{}' did not come back on layer {layer}: {why}", up.graphic.name);
                            // One with an end may be up already. The next check looks at it again and takes it off after the end.
                            Slot { confirmed: false, doubt: slot.doubt || up.until.is_some(), ..slot }
                        }
                    };
                    if slot.is_unlogged && next.confirmed {
                        log(station, &up.graphic, "replace", By::of(&up.graphic));
                    }
                    self.set(station, layer, next);
                }
                Found::Other => {
                    log::warn!("[Graphics] layer {layer} has something that Aether did not put there; '{}' is not on air", up.graphic.name);
                    self.set(station, layer, Slot { up: None, confirmed: false, doubt: false, ..slot });
                }
            }
        }
        unknown
    }
}

/// The other layer of the same place, if there is one.
fn other_of_place(layer: u16) -> Option<u16> {
    SAME_PLACE.contains(&layer).then(|| if layer == SAME_PLACE[0] { SAME_PLACE[1] } else { SAME_PLACE[0] })
}

fn log<S: Station>(station: &S, graphic: &AirGraphic, action: &str, by: By<'_>) {
    station.log(OnAirEntry {
        at: now_ms(),
        graphic_id: graphic.id.clone(),
        version: Some(graphic.version),
        layer: graphic.layer.into(),
        action: action.to_string(),
        requested_by: by.requested.to_string(),
        approved_by: by.approved.map(str::to_string),
    });
}

async fn order<S: Station>(station: &S, cmd: String) -> Result<(), Failure> {
    match station.send(cmd).await {
        Ok(reply) if reply.is_ok() => Ok(()),
        Ok(reply) if reply.code == 404 => Err(Failure::Refused(format!(
            "CasparCG did not find the graphics page {TEMPLATE}. Press «Deploy templates» in the Settings and try again."
        ))),
        Ok(reply) => Err(Failure::Refused(format!("CasparCG refused the graphic (code {}).", reply.code))),
        Err(why) => Err(Failure::Lost(why)),
    }
}

/// Loads the page with its data. Older files in the template folder stop it before anything is sent.
async fn add<S: Station>(station: &S, layer: u16, data: &Value, until: Option<i64>) -> Result<(), Failure> {
    let paths = station.send("INFO PATHS".into()).await.map_err(Failure::Unreachable)?;
    if let Some(problem) = crate::caspar_config::engine_page_problem(&paths.body, &crate::caspar_config::OVERLAY).await {
        return Err(Failure::Refused(format!(
            "The template folder of CasparCG does not have the page of these graphics ({problem}). Press «Deploy templates» in the Settings and try again."
        )));
    }
    // A busy engine can take seconds for the question above.
    if until.is_some_and(|until| station.now() >= until) {
        return Err(Failure::Refused("The time of this request was over before CasparCG was free. Nothing went on air.".into()));
    }
    order(station, cg_add_cmd(PROGRAM_CHANNEL, layer, 1, TEMPLATE, true, &data.to_string())).await
}

/// What `INFO` says about one layer. CasparCG 2.5 answers with the whole channel, whatever layer
/// was asked; `layerAnswer` in `graphicsLayers.ts` makes the same cut. `None`: it does not tell.
fn find_on_layer(info: &str, layer: u16) -> Option<Found> {
    fn inside<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
        let start = text.find(&format!("<{tag}>"))? + tag.len() + 2;
        let len = text[start..].find(&format!("</{tag}>"))?;
        Some(&text[start..start + len])
    }
    let text = info.to_ascii_lowercase();
    let own = if text.contains("<channel>") {
        // Cut off on the way: what is missing is not empty.
        if !text.contains("</channel>") {
            return None;
        }
        match inside(&text, &format!("layer_{layer}")).and_then(|own| inside(own, "foreground")) {
            Some(own) => own,
            // A cleared layer has no part of its own.
            None => return Some(Found::Empty),
        }
    } else {
        inside(&text, "foreground").unwrap_or(&text)
    };
    if own.contains("<producer/>") {
        return Some(Found::Empty);
    }
    let producer = inside(own, "producer")?.trim();
    if producer.is_empty() || producer.contains("empty") {
        return Some(Found::Empty);
    }
    let path = own.replace("%5c", "/").replace("%2f", "/").replace('\\', "/");
    if producer.contains("html") && path.contains(&format!("{TEMPLATE}.html")) {
        Some(Found::Ours)
    } else {
        Some(Found::Other)
    }
}

/// One line, without the control characters that no command may have.
fn plain(text: &str, max: usize) -> String {
    let text = text.replace(char::is_control, " ");
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

/// What the page would get if this graphic went on air now. Without a `version`, the current one.
pub(crate) async fn page_data<R: Runtime>(app: &AppHandle<R>, id: String, version: Option<i64>) -> Result<Value, String> {
    let content = app.content(id, version).await?;
    let name = &content.graphic.name;
    if content.graphic.deleted_at.is_some() {
        return Err(format!("{name} has been deleted."));
    }
    if CasparLayer::of_graphic(&content.graphic.kind).is_none() {
        return Err(format!("{name} is not a graphic of the bar."));
    }
    data_for(&content, app.look().await.as_ref())
}

/// The data of `overlay.html`.
fn data_for(content: &GraphicContent, look: Option<&Value>) -> Result<Value, String> {
    let text = |from: &Value, key: &str| plain(from[key].as_str().unwrap_or_default(), MAX_TEXT_CHARS);
    let (title, subtitle) = (text(&content.data, "title"), text(&content.data, "subtitle"));
    if title.is_empty() && subtitle.is_empty() {
        return Err(format!("{} has no text to show.", content.graphic.name));
    }
    Ok(json!({
        "kind": content.graphic.kind,
        "title": title,
        "subtitle": subtitle,
        "color": text(&content.style, "color"),
        "version": content.content.version,
        "look": look_for(look),
    }))
}

fn look_for(look: Option<&Value>) -> Value {
    let look = look.unwrap_or(&Value::Null);
    let older = |key| match key {
        "anchorPosition" => &look["anchor"],
        "badgeSizePx" => &look["ratingSize"],
        _ => &Value::Null,
    };
    LOOK_KEYS
        .iter()
        .map(|key| (key.to_string(), if look[*key].is_null() { older(*key) } else { &look[*key] }))
        .filter(|(_, value)| value.is_number() || value.as_str().is_some_and(|text| text.len() <= 20 && !text.contains(char::is_control)))
        .map(|(key, value)| (key, value.clone()))
        .collect::<serde_json::Map<_, _>>()
        .into()
}

impl<R: Runtime> Station for AppHandle<R> {
    async fn send(&self, cmd: String) -> Result<AmcpResponse, String> {
        let client = self.state::<AmcpClient>().inner().clone();
        client.send(&cmd).await
    }

    async fn content(&self, id: String, version: Option<i64>) -> Result<GraphicContent, String> {
        super::run(self, move |bank| bank.get(&id, version)).await
    }

    async fn look(&self) -> Option<Value> {
        let app = self.clone();
        tauri::async_runtime::spawn_blocking(move || crate::studio_server::load_saved_default_preset(&app)).await.ok().flatten()
    }

    fn log(&self, entry: OnAirEntry) {
        let app = self.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(why) = super::run(&app, move |bank| bank.log_onair(&entry)).await {
                log::warn!("[Graphics] what went on air is not in the log of the bank: {why}");
            }
        });
    }

    fn keep(&self, kept: Vec<Shown>) {
        if let Some(recovery) = self.try_state::<crate::recovery::RecoveryState>() {
            recovery.set_overlays(kept);
        }
    }

    fn changed(&self, on_air: Vec<AirGraphic>) {
        if let Err(e) = self.emit(AIR_EVENT, on_air) {
            log::warn!("[Graphics] the change on air was not announced: {e}");
        }
    }

    fn connection(&self) -> u64 {
        self.state::<AmcpClient>().connection()
    }
}

pub(crate) fn air<R: Runtime>(app: &AppHandle<R>) -> &'static Air {
    static AIR: OnceLock<Air> = OnceLock::new();
    AIR.get_or_init(|| Air::new(app.try_state::<crate::recovery::RecoveryState>().map(|r| r.overlays()).unwrap_or_default()))
}

/// Without a `version`, the current one.
#[tauri::command]
pub async fn graphics_take<R: Runtime>(app: AppHandle<R>, id: String, version: Option<i64>, requested_by: String) -> Result<Taken, NotTaken> {
    air(&app).take(&app, id, version, &requested_by).await
}

/// Returns what came down, if there was anything.
#[tauri::command]
pub async fn graphics_down<R: Runtime>(app: AppHandle<R>, layer: u16) -> Result<Option<AirGraphic>, String> {
    air(&app).down(&app, layer).await
}

#[tauri::command]
pub async fn graphics_cancel<R: Runtime>(app: AppHandle<R>, id: String, since: i64) -> Result<bool, String> {
    air(&app).cancel(&app, &id, since).await
}

/// `stop`: the operator pressed STOP (`Air::all_down`).
#[tauri::command]
pub async fn graphics_all_down<R: Runtime>(app: AppHandle<R>, stop: Option<bool>) -> Result<Vec<AirGraphic>, String> {
    air(&app).all_down(&app, stop.unwrap_or(false)).await
}

#[tauri::command]
pub async fn graphics_on_air<R: Runtime>(app: AppHandle<R>) -> Result<Vec<AirGraphic>, String> {
    Ok(air(&app).on_air())
}

/// For `services/caspar.ts`, after every connect and deploy.
#[tauri::command]
pub async fn graphics_reconcile<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    air(&app).reconcile(&app).await;
    Ok(())
}

/// For `services/caspar.ts`, after every heartbeat that the engine answered.
#[tauri::command]
pub async fn graphics_seen<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    air(&app).seen(&app).await;
    Ok(())
}

#[cfg(test)]
mod info_tests {
    use super::{find_on_layer, Found};

    #[test]
    fn one_layer_is_read_out_of_the_whole_channel() {
        let layer = |n: u16, foreground: &str| format!("<layer_{n}><background><producer>html</producer></background><foreground>{foreground}</foreground></layer_{n}>");
        let page = |path: &str| format!("<file><path>{path}</path></file><paused>false</paused><producer>html</producer>");
        let channel = format!(
            "201 INFO OK\r\n<?xml version=\"1.0\"?>\n<channel><stage><layer>{}{}{}<layer_38><event><seq>2</seq></event></layer_38></layer></stage></channel>",
            layer(32, &page("file://C:/t/playout/advisory.html")),
            layer(36, &page("file://C:/t/playout/overlay.html")),
            layer(37, "<producer>empty</producer>"),
        );
        assert_eq!(find_on_layer(&channel, 32), Some(Found::Other));
        assert_eq!(find_on_layer(&channel, 36), Some(Found::Ours));
        for empty in [37, 38, 3, 6] {
            assert_eq!(find_on_layer(&channel, empty), Some(Found::Empty), "{empty}");
        }
        // An answer about one layer only.
        assert_eq!(find_on_layer(&page("C:\\t\\Playout%5cOverlay.html"), 36), Some(Found::Ours));
        assert_eq!(find_on_layer("<foreground><producer><type>empty-producer</type></producer></foreground>", 36), Some(Found::Empty));
        assert_eq!(find_on_layer("<producer/>", 36), Some(Found::Empty));
        assert_eq!(find_on_layer("<producer>image</producer>", 36), Some(Found::Other));
        assert_eq!(find_on_layer("201 INFO OK", 36), None);
        // Cut off, wherever that is.
        let start = channel.find("<channel>").unwrap() + "<channel>".len();
        for end in (start..channel.len()).filter(|end| channel.is_char_boundary(*end)) {
            for asked in [36, 38] {
                assert_eq!(find_on_layer(&channel[..end], asked), None, "{asked} of {}", &channel[..end]);
            }
        }
    }
}
