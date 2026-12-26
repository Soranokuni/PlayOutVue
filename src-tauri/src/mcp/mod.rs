//! MCP: another program on this PC, such as Claude Desktop, can look at what is on air.
//!
//! A module that starts off, and then there is no port, no thread and no key. On, it listens on
//! 127.0.0.1 only, and whoever comes needs the key of Settings, MCP. It talks to the same graphics
//! service as the window; it has no way to the rundown, to CasparCG itself or to the settings.

mod door;
mod server;
#[cfg(test)]
mod server_tests;
mod tools;

use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::secrets::OwnKey;
use door::{Door, Permission};
use tools::{Action, Actions, Backend, Caller, Handler, ToolInfo};

/// Fixed, because the clients have it in their settings.
const PORT: u16 = 4383;
/// A test instance runs next to the one on air.
const PORT_OF_A_PROFILE: u16 = 4384;

fn port() -> u16 {
    if crate::app_identity::has_profile() { PORT_OF_A_PROFILE } else { PORT }
}

pub struct McpState {
    door: Arc<Door>,
    actions: Arc<Actions>,
    /// Held while it starts or stops.
    running: tokio::sync::Mutex<Option<server::Running>>,
    /// Why it does not listen although it is on.
    problem: Mutex<Option<String>>,
}

impl Default for McpState {
    fn default() -> Self {
        Self {
            door: Arc::new(Door::new(OwnKey::named("mcpToken"))),
            actions: Arc::default(),
            running: tokio::sync::Mutex::default(),
            problem: Mutex::default(),
        }
    }
}

/// Starts or stops as the settings say. Looks at them under the lock, so that a save that finishes
/// late cannot undo a newer one.
pub async fn follow_settings<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<McpState>();
    let mut running = state.running.lock().await;
    let wanted = crate::runtime_settings::get_modules(app).mcp;
    if !wanted {
        *state.problem.lock() = None;
    }
    if wanted == running.is_some() {
        return;
    }
    if let Some(server) = running.take() {
        let _ = tauri::async_runtime::spawn_blocking(|| server.stop()).await;
        log::info!("[MCP] Off.");
        return;
    }
    let door = state.door.clone();
    let handler = Handler { backend: Arc::new(Aether(app.clone())), actions: state.actions.clone() };
    let started = tauri::async_runtime::spawn_blocking(move || {
        door.open()?;
        server::start(port(), door, handler, server::LIMITS)
            .map_err(|why| format!("Port {} is taken by another program. Close it and try again. ({why})", port()))
    })
    .await
    .unwrap_or_else(|why| Err(why.to_string()));
    *state.problem.lock() = match started {
        Ok(server) => {
            log::info!("[MCP] Listening on 127.0.0.1:{}", server.port);
            *running = Some(server);
            None
        }
        Err(why) => {
            log::warn!("[MCP] Not started: {why}");
            Some(why)
        }
    };
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    port: u16,
    is_running: bool,
    /// Why it does not listen although it is on, or what is wrong with the key.
    problem: Option<String>,
    /// What the key may do. `None`: there is no key, so nobody comes in.
    permission: Option<Permission>,
    /// The newest first.
    actions: Vec<Action>,
}

#[tauri::command]
pub async fn mcp_status(state: State<'_, McpState>) -> Result<McpStatus, String> {
    let is_running = state.running.lock().await.is_some();
    let door = state.door.clone();
    let permission = tauri::async_runtime::spawn_blocking(move || door.permission()).await.map_err(|e| e.to_string())?;
    Ok(McpStatus {
        port: port(),
        is_running,
        problem: permission.as_ref().err().cloned().or_else(|| state.problem.lock().clone()),
        permission: permission.unwrap_or_default(),
        actions: state.actions.all(),
    })
}

/// Once more, after the port was taken.
#[tauri::command]
pub async fn mcp_retry<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    follow_settings(&app).await;
    Ok(())
}

/// The token is told here and never again. The old one stops working at once.
#[tauri::command(async)]
pub fn mcp_new_token(state: State<'_, McpState>, may_prepare: bool) -> Result<String, String> {
    state.door.new_token(if may_prepare { Permission::Prepare } else { Permission::Read })
}

#[tauri::command(async)]
pub fn mcp_revoke(state: State<'_, McpState>) -> Result<(), String> {
    state.door.revoke()
}

struct Aether<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Backend for Aether<R> {
    fn call<'a>(&'a self, tool: &'static ToolInfo, _arguments: Value, _caller: &'a Caller) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            match tool.name {
                "get_status" => Ok(json!({
                    "aether": env!("CARGO_PKG_VERSION"),
                    "graphicsOnAir": crate::graphics::air::graphics_on_air(self.0.clone()).await?,
                })),
                name => Err(format!("{name} is not there yet.")),
            }
        })
    }
}
