//! The card of the operator: what a program asked for, and the four answers to it.

use futures_util::future::BoxFuture;
use serde::Serialize;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime, State};

use super::requests::{Answered, Card, Check, Desk, Subject};
use super::McpState;
use crate::graphics::air::{air, ends_after, By, NotTaken, Taken};

const REQUESTS_EVENT: &str = "mcp://requests";
/// Aether does not know who sits in front of it.
const OPERATOR: Option<&str> = Some("operator");

impl<R: Runtime> Desk for AppHandle<R> {
    fn take(&self, subject: &Subject, client: String, left: Duration, check: Check) -> BoxFuture<'static, Result<Taken, NotTaken>> {
        let (app, id, version, until) = (self.clone(), subject.id.clone(), subject.version, ends_after(left));
        Box::pin(async move { air(&app).take_if(&app, id, Some(version), By { requested: &client, approved: OPERATOR, until }, |now| check(now)).await })
    }

    fn down(&self, subject: &Subject, client: String) -> BoxFuture<'static, Result<bool, String>> {
        let (app, up) = (self.clone(), subject.up.clone());
        Box::pin(async move {
            let Some(up) = up else { return Ok(false) };
            air(&app).lower_this(&app, &up.id, up.since, By { requested: &client, approved: OPERATOR, until: None }).await
        })
    }

    fn show(&self, cards: Vec<Card>) {
        if let Err(why) = self.emit(REQUESTS_EVENT, cards) {
            log::warn!("[MCP] The window was not told about a request: {why}");
        }
    }
}

/// For a window that opens later than the request came.
#[tauri::command]
pub fn mcp_requests(state: State<'_, McpState>) -> Vec<Card> {
    state.requests.cards()
}

#[tauri::command]
pub async fn mcp_approve<R: Runtime>(app: AppHandle<R>, state: State<'_, McpState>, id: String, sha256: String) -> Result<Answered, NotTaken> {
    state.requests.approve(&app, &id, &sha256).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PutAside {
    /// It is in the bin of the bank: only programs had worked on it.
    is_deleted: bool,
}

/// `keep`: it stays in the bank for later. Otherwise a graphic that only a program made goes too.
#[tauri::command]
pub async fn mcp_put_aside<R: Runtime>(app: AppHandle<R>, state: State<'_, McpState>, id: String, keep: bool) -> Result<PutAside, String> {
    let subject = state.requests.put_aside(&app, &id, keep)?;
    if subject.up.is_some() {
        return Ok(PutAside { is_deleted: false });
    }
    let (subject_id, graphic) = (subject.id.clone(), subject.id);
    let is_deleted = crate::graphics::run(&app, move |bank| if keep { bank.keep_proposal(&graphic).map(|()| false) } else { bank.delete_proposal(&graphic) });
    // It is answered all the same.
    let is_deleted = is_deleted.await.unwrap_or_else(|why| {
        log::warn!("[MCP] The bank did not hear the answer about a graphic: {why}");
        false
    });
    if is_deleted {
        state.requests.binned(&id);
        crate::graphics::changed(&app, Some(&subject_id));
    }
    Ok(PutAside { is_deleted })
}

/// The undo of a refusal: the graphic is back in the bank, if the refusal had put it in the bin.
/// `false`: only that, the time of the request is over.
#[tauri::command]
pub async fn mcp_bring_back<R: Runtime>(app: AppHandle<R>, state: State<'_, McpState>, id: String) -> Result<bool, String> {
    if let Some(graphic) = state.requests.in_bin(&id)? {
        crate::graphics::change(&app, move |bank| bank.undelete(&graphic)).await?;
    }
    Ok(state.requests.bring_back(&app, &id))
}
