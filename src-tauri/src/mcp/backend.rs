//! The work behind the tools, on the same graphics service as the window.

use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

use super::requests::{Subject, Wish, LONGEST, MAX_MESSAGE_CHARS, SHORTEST, WAITS};
use super::tools::{Answer, Backend, Caller, ToolInfo};
use super::{preview, window};
use crate::graphics;

pub struct Aether<R: Runtime>(pub AppHandle<R>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nothing {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    query: Option<String>,
    kind: Option<String>,
    folder: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct One {
    id: String,
    version: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Copy {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Restore {
    id: String,
    /// The one that the client has read.
    version: i64,
    restore: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ask {
    id: String,
    #[serde(default)]
    message: String,
    seconds: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct About {
    request_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Picture {
    name: String,
    base64: String,
}

pub(super) fn read<T: DeserializeOwned>(arguments: Value) -> Result<T, String> {
    serde_json::from_value(arguments).map_err(|why| format!("The arguments are not right: {why}"))
}

impl<R: Runtime> Backend for Aether<R> {
    fn call<'a>(&'a self, tool: &'static ToolInfo, arguments: Value, caller: &'a Caller) -> BoxFuture<'a, Result<Answer, String>> {
        Box::pin(async move {
            match tool.name {
                "render_preview" => self.preview(arguments).await,
                name => self.work(name, arguments, caller).await.map(Answer::from),
            }
        })
    }
}

impl<R: Runtime> Aether<R> {
    async fn preview(&self, arguments: Value) -> Result<Answer, String> {
        let One { id, version } = read(arguments)?;
        let data = graphics::air::page_data(&self.0, id.clone(), version).await?;
        let folder = self.0.path().app_local_data_dir().map_err(|why| why.to_string())?.join("preview");
        let says = json!({ "id": id, "version": data["version"], "width": 1920, "height": 1080 });
        Ok(Answer { says, picture: Some(preview::draw(folder, data).await?) })
    }

    async fn work(&self, tool: &'static str, arguments: Value, caller: &Caller) -> Result<Value, String> {
        let app = &self.0;
        match tool {
            "get_status" => {
                read::<Nothing>(arguments)?;
                // Without the window there is still something to say.
                let mut status = window::ask(app, "status").await.unwrap_or_else(|why| json!({ "rundownUnknown": why }));
                status["graphicsOnAir"] = json!(graphics::air::graphics_on_air(app.clone()).await?);
                status["aether"] = env!("CARGO_PKG_VERSION").into();
                Ok(status)
            }
            "get_rundown" => {
                read::<Nothing>(arguments)?;
                window::ask(app, "rundown").await
            }
            "list_graphics" => {
                let List { query, kind, folder, limit } = read(arguments)?;
                let filter = graphics::ListFilter { query, kind, folder, include_deleted: false };
                let (found, total) = graphics::run(app, move |bank| bank.seen_by_client(&filter, limit.unwrap_or(50).min(200))).await?;
                Ok(json!({ "graphics": found, "total": total }))
            }
            "get_graphic" => {
                let One { id, version } = read(arguments)?;
                Ok(json!(graphics::run(app, move |bank| bank.content_for_client(&id, version)).await?))
            }
            "list_templates" => {
                read::<Nothing>(arguments)?;
                Ok(templates())
            }
            "get_brand_kit" => {
                read::<Nothing>(arguments)?;
                graphics::brand_for_client(app).await
            }
            "create_graphic" => {
                let new = read(arguments)?;
                self.saved(caller, move |bank, still_wanted| bank.create_for_client(new, still_wanted)).await
            }
            "update_graphic" => {
                let change = read(arguments)?;
                self.saved(caller, move |bank, still_wanted| bank.change_for_client(change, still_wanted)).await
            }
            "duplicate_graphic" => {
                let Copy { id } = read(arguments)?;
                self.saved(caller, move |bank, still_wanted| bank.copy_for_client(&id, still_wanted)).await
            }
            "restore_version" => {
                let Restore { id, version, restore } = read(arguments)?;
                self.saved(caller, move |bank, still_wanted| bank.restore_for_client(&id, version, restore, still_wanted)).await
            }
            "import_asset" => {
                let Picture { name, base64 } = read(arguments)?;
                let picture = graphics::picture_for_client(app, name, base64, still_wanted(caller)).await?;
                Ok(json!({
                    "sha256": picture.asset.sha256, "type": picture.asset.mime, "width": picture.asset.width,
                    "height": picture.asset.height, "hasTransparency": picture.asset.has_alpha, "warnings": picture.warnings,
                }))
            }
            "request_air" => {
                let Ask { id, message, seconds } = read(arguments)?;
                let content = graphics::run(app, move |bank| bank.get(&id, None)).await?;
                // The same reasons for which a take would fail, told before the operator is asked.
                graphics::air::page_data(app, content.graphic.id.clone(), None).await?;
                self.ask(caller, &message, seconds, Wish::Take, Subject::of(&content))
            }
            "request_off_air" => {
                let Ask { id, message, seconds } = read(arguments)?;
                let up = graphics::air::air(app).on_air().into_iter().find(|up| up.id == id).ok_or("This graphic is not on air.")?;
                let version = up.version;
                let content = graphics::run(app, move |bank| bank.get(&id, Some(version))).await?;
                self.ask(caller, &message, seconds, Wish::Down, Subject::on_air(&content, up))
            }
            "get_request" => {
                let About { request_id } = read(arguments)?;
                app.state::<super::McpState>().requests.look(&request_id)
            }
            name => Err(format!("{name} is not there.")),
        }
    }

    /// The card opens whole or not at all: nothing waits between the look at the key and the card.
    fn ask(&self, caller: &Caller, message: &str, seconds: Option<u64>, wish: Wish, subject: Subject) -> Result<Value, String> {
        if caller.ended.is_cancelled() {
            return Err("Nobody was asked: the key was revoked, or the client left.".into());
        }
        let waits = seconds.map_or(WAITS, |seconds| Duration::from_secs(seconds.clamp(SHORTEST, LONGEST)));
        let message: String = graphics::one_line(message).chars().take(MAX_MESSAGE_CHARS).collect();
        self.0.state::<super::McpState>().requests.ask(&self.0, &caller.client, &message, wish, subject, waits)
    }

    async fn saved(
        &self,
        caller: &Caller,
        work: impl FnOnce(&graphics::Bank, graphics::StillWanted<'_>) -> graphics::BankResult<graphics::Graphic> + Send + 'static,
    ) -> Result<Value, String> {
        let still_wanted = still_wanted(caller);
        Ok(json!(graphics::Seen::from(&graphics::change(&self.0, move |bank| work(bank, &still_wanted)).await?)))
    }
}

/// What the bank asks right before it writes.
fn still_wanted(caller: &Caller) -> impl Fn() -> graphics::BankResult<()> + Send + 'static {
    let ended = caller.ended.clone();
    move || if ended.is_cancelled() { Err(graphics::BankError::Refused("Nothing was saved: the key was revoked, or the client left.".into())) } else { Ok(()) }
}

fn templates() -> Value {
    let one = |kind: &str, place: &str, title: &str, subtitle: &str| json!({ "kind": kind, "place": place, "title": title, "subtitle": subtitle });
    json!({
        "templates": [
            one("lower_third", "Low on the left. Covers breaking news, and the reverse.", "A name.", "What they are."),
            one("next_up", "The same place as lower_third.", "What comes.", "Above it, for example the time."),
            one("breaking", "A band over the whole width, low.", "The news, on one line.", "The label at its left end."),
            one("overlay", "The top right corner, below the rating badge.", "One or two words.", "A line under it."),
        ],
        "color": "The colour of the box. The text on it is white.",
        "long texts": "One line each. A text that does not fit gets smaller and then ends in dots.",
    })
}
