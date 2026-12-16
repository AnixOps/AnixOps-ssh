//! The MCP server inside the app: the user's own AI client (Claude Desktop,
//! Claude Code, Cursor, VS Code) connects to it and can look at and act on
//! hosts and sessions, with the user's approval in this window.
//!
//! The protocol, tools, permission rules and scrubbing live in `easyssh-mcp`.
//! This module is the app side: settings, the loopback listener, the bridge
//! to the window (terminal tabs only exist there), the approval dialog and
//! the daemon requests (exec, files, monitor).
//!
//! Off by default. Nothing here calls an AI provider.

mod backend;
mod stdio;

pub use stdio::run_if_requested;

use crate::hosts::open_store;
use crate::vault::app_vault;
use backend::{AppBackend, Bridge};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use easyssh_mcp::endpoint::{self, Endpoint};
use easyssh_mcp::http::{self, Running};
use easyssh_mcp::token;
use easyssh_mcp::{Activity, ActivityLog, ApprovalDecision, Level, Policy, Server};
use easyssh_store::Store;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};

const SETTINGS_KEY: &str = "mcp";
const TOKEN_KEY: &str = "mcp_token";
const TOKEN_AAD: &[u8] = b"easyssh/v1/mcp-token";

/// What is kept between runs. The run-time allowance is never kept.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
struct Saved {
    enabled: bool,
    /// Chosen once, when MCP is first turned on, and kept.
    port: Option<u16>,
    level: Level,
}

impl Default for Saved {
    fn default() -> Self {
        Saved {
            enabled: false,
            port: None,
            level: Level::Ask,
        }
    }
}

fn load_saved(store: &Store) -> Saved {
    let mut saved: Saved = store
        .get_setting_as(SETTINGS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default();
    saved.level = saved.level.persisted();
    saved
}

fn save(store: &Store, saved: &Saved) -> Result<(), String> {
    store
        .set_setting_as(SETTINGS_KEY, saved)
        .map_err(|error| error.to_string())
}

/// The token, created on first use. Sealed by the vault in the database.
fn read_or_create_token(store: &Store) -> Result<String, String> {
    let vault = app_vault();
    if let Some(encoded) = store
        .get_setting_as::<String>(TOKEN_KEY)
        .map_err(|e| e.to_string())?
    {
        let blob = STANDARD.decode(encoded).map_err(|e| e.to_string())?;
        let plain = vault
            .open_value(TOKEN_AAD, &blob)
            .map_err(|e| e.to_string())?;
        if let Ok(text) = String::from_utf8(plain.to_vec()) {
            if token::is_well_formed(&text) {
                return Ok(text);
            }
        }
    }
    replace_token(store)
}

fn replace_token(store: &Store) -> Result<String, String> {
    let fresh = token::generate();
    let blob = app_vault()
        .seal_value(TOKEN_AAD, fresh.as_bytes())
        .map_err(|e| e.to_string())?;
    store
        .set_setting_as(TOKEN_KEY, &STANDARD.encode(blob))
        .map_err(|e| e.to_string())?;
    Ok(fresh)
}

/// Where the stdio proxy finds the running app.
pub fn endpoint_path() -> PathBuf {
    easyssh_core::ConfigStore::default_path()
        .ok()
        .and_then(|store| store.path().parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
        .join("mcp-endpoint.json")
}

struct Live {
    running: Running,
    port: u16,
}

/// Shared by the commands, the listener and the window bridge.
pub struct Mcp {
    policy: Arc<Policy>,
    activity: Arc<ActivityLog>,
    bridge: Arc<Bridge>,
    live: tokio::sync::Mutex<Option<Live>>,
    /// Why the listener is not running although MCP is on.
    error: Mutex<Option<String>>,
    /// Starting, stopping and changing the token happen one at a time.
    change: tokio::sync::Mutex<()>,
}

impl Default for Mcp {
    fn default() -> Self {
        Mcp {
            policy: Arc::new(Policy::new(Level::Ask)),
            activity: Arc::new(ActivityLog::default()),
            bridge: Arc::new(Bridge::default()),
            live: tokio::sync::Mutex::new(None),
            error: Mutex::new(None),
            change: tokio::sync::Mutex::new(()),
        }
    }
}

impl Mcp {
    fn set_error(&self, error: Option<String>) {
        if let Ok(mut slot) = self.error.lock() {
            *slot = error;
        }
    }

    /// Starts the listener on the saved port (choosing and saving one the
    /// first time) and writes the endpoint file.
    async fn start(&self, app: &AppHandle) -> Result<u16, String> {
        let store = open_store()?;
        let mut saved = load_saved(&store);
        let secret = read_or_create_token(&store)?;
        let server = Arc::new(Server::new(
            AppBackend::new(app.clone(), self.bridge.clone()),
            self.policy.clone(),
            self.activity.clone(),
            env!("CARGO_PKG_VERSION"),
        ));
        let mut last_error = None;
        // The saved port first; if something else took it, a new one.
        for wanted in [saved.port.unwrap_or(0), 0] {
            let mut attempts = if wanted == 0 { 1 } else { 10 };
            loop {
                match http::serve(server.clone(), wanted, secret.clone()).await {
                    Ok(running) => {
                        let port = running.addr.port();
                        endpoint::write(
                            &endpoint_path(),
                            &Endpoint {
                                port,
                                token: secret.clone(),
                            },
                        )
                        .map_err(|e| format!("cannot write the MCP endpoint file: {e}"))?;
                        if saved.port != Some(port) {
                            saved.port = Some(port);
                            save(&store, &saved)?;
                        }
                        *self.live.lock().await = Some(Live { running, port });
                        self.set_error(None);
                        return Ok(port);
                    }
                    Err(error) => {
                        last_error = Some(error.to_string());
                        attempts -= 1;
                        if attempts == 0 {
                            break;
                        }
                        // The old listener of a restart may still be closing.
                        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    }
                }
            }
        }
        Err(format!(
            "cannot listen on 127.0.0.1: {}",
            last_error.unwrap_or_default()
        ))
    }

    async fn stop(&self, app: &AppHandle) {
        if let Some(live) = self.live.lock().await.take() {
            drop(live.running);
        }
        endpoint::remove(&endpoint_path());
        backend::deny_pending(app, &self.bridge);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusView {
    enabled: bool,
    running: bool,
    port: Option<u16>,
    /// `read_only`, `ask` or `allow_run`.
    level: Level,
    error: Option<String>,
    /// This executable, for the Claude Desktop config.
    exe_path: String,
}

async fn status(mcp: &Mcp) -> Result<StatusView, String> {
    let store = open_store()?;
    let saved = load_saved(&store);
    let live = mcp.live.lock().await;
    Ok(StatusView {
        enabled: saved.enabled,
        running: live.is_some(),
        port: live.as_ref().map(|l| l.port).or(saved.port),
        level: mcp.policy.level(),
        error: mcp.error.lock().ok().and_then(|e| e.clone()),
        exe_path: std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
    })
}

/// Called once at startup: clears what the removed AI feature stored, and
/// starts the server if the user had turned it on.
pub fn start_background(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Ok(store) = open_store() {
            // Once, best effort: a failure is tried again at the next start.
            match easyssh_store::legacy::purge_legacy_ai(&store) {
                Ok(0) => {}
                Ok(count) => eprintln!("removed {count} setting(s) of the old built-in AI"),
                Err(error) => eprintln!("could not clear the old AI settings: {error}"),
            }
            let saved = load_saved(&store);
            let mcp = app.state::<Mcp>();
            mcp.policy.set_level(saved.level);
            if saved.enabled {
                let _change = mcp.change.lock().await;
                if let Err(error) = mcp.start(&app).await {
                    mcp.set_error(Some(error));
                }
            }
        }
    });
}

/// Removes the endpoint file when the app exits.
pub fn shutdown() {
    endpoint::remove(&endpoint_path());
}

#[tauri::command]
pub async fn mcp_status(mcp: State<'_, Mcp>) -> Result<StatusView, String> {
    status(&mcp).await
}

#[tauri::command]
pub async fn mcp_set_enabled(
    app: AppHandle,
    mcp: State<'_, Mcp>,
    enabled: bool,
) -> Result<StatusView, String> {
    let _change = mcp.change.lock().await;
    let store = open_store()?;
    let mut saved = load_saved(&store);
    if enabled {
        mcp.start_if_needed(&app).await?;
    } else {
        mcp.stop(&app).await;
        mcp.set_error(None);
        // "Allow until restart" does not outlive turning MCP off.
        if mcp.policy.level() == Level::AllowRun {
            mcp.policy.set_level(Level::Ask);
        }
    }
    saved.enabled = enabled;
    save(&store, &saved)?;
    status(&mcp).await
}

impl Mcp {
    async fn start_if_needed(&self, app: &AppHandle) -> Result<(), String> {
        if self.live.lock().await.is_some() {
            return Ok(());
        }
        match self.start(app).await {
            Ok(_) => Ok(()),
            Err(error) => {
                self.set_error(Some(error.clone()));
                Err(error)
            }
        }
    }
}

#[tauri::command]
pub async fn mcp_set_level(mcp: State<'_, Mcp>, level: Level) -> Result<StatusView, String> {
    mcp.policy.set_level(level);
    let store = open_store()?;
    let mut saved = load_saved(&store);
    saved.level = level.persisted();
    save(&store, &saved)?;
    status(&mcp).await
}

/// The token, for showing and copying. Only the settings page asks for it.
#[tauri::command]
pub async fn mcp_token_reveal() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| read_or_create_token(&open_store()?))
        .await
        .map_err(|e| e.to_string())?
}

/// A new token; AI clients using the old one are refused from now on.
#[tauri::command]
pub async fn mcp_token_regenerate(
    app: AppHandle,
    mcp: State<'_, Mcp>,
) -> Result<StatusView, String> {
    let _change = mcp.change.lock().await;
    let store = open_store()?;
    replace_token(&store)?;
    let running = mcp.live.lock().await.is_some();
    if running {
        mcp.stop(&app).await;
        if let Err(error) = mcp.start(&app).await {
            mcp.set_error(Some(error.clone()));
            return Err(error);
        }
    }
    status(&mcp).await
}

#[tauri::command]
pub fn mcp_activity(mcp: State<'_, Mcp>) -> Vec<Activity> {
    mcp.activity.list()
}

#[tauri::command]
pub fn mcp_activity_clear(mcp: State<'_, Mcp>) {
    mcp.activity.clear();
}

#[tauri::command]
pub fn mcp_approval_reply(mcp: State<'_, Mcp>, id: String, decision: String) {
    let decision = match decision.as_str() {
        "once" => ApprovalDecision::AllowOnce,
        "run" => ApprovalDecision::AllowRun,
        _ => ApprovalDecision::Deny,
    };
    mcp.bridge.answer_approval(&id, decision);
}

#[tauri::command]
pub fn mcp_bridge_reply(
    mcp: State<'_, Mcp>,
    id: String,
    result: Option<serde_json::Value>,
    error: Option<String>,
) {
    mcp.bridge.answer_request(&id, result, error);
}
