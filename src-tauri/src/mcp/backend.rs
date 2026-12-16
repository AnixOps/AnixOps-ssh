//! The app's answers to the MCP server: hosts from the store, terminal tabs
//! through the window, exec, files and the monitor through the daemon, and
//! the approval dialog.

use crate::daemon::DaemonState;
use crate::hosts;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use easyssh_mcp::backend::{
    ApprovalDecision, ApprovalRequest, Backend, ExecResult, FileEntry, FileRead, HostInfo,
    SessionInfo, ToolError, ToolResult,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

/// How long the window gets to answer a question about its tabs.
const WINDOW_TIMEOUT: Duration = Duration::from_secs(10);
/// At most this many questions wait for the window at once.
const MAX_PENDING: usize = 64;

type Answer = Result<Value, String>;

/// Requests waiting for the window (tabs) and approvals waiting for the user.
#[derive(Default)]
pub struct Bridge {
    next: AtomicU64,
    requests: Mutex<HashMap<String, oneshot::Sender<Answer>>>,
    approvals: Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Bridge {
    fn id(&self) -> String {
        format!("mcp-{}", self.next.fetch_add(1, Ordering::Relaxed))
    }

    pub fn answer_request(&self, id: &str, result: Option<Value>, error: Option<String>) {
        if let Some(sender) = lock(&self.requests).remove(id) {
            let _ = sender.send(match error {
                Some(error) => Err(error),
                None => Ok(result.unwrap_or(Value::Null)),
            });
        }
    }

    pub fn answer_approval(&self, id: &str, decision: ApprovalDecision) {
        if let Some(sender) = lock(&self.approvals).remove(id) {
            let _ = sender.send(decision);
        }
    }
}

/// Answers every waiting approval with "deny" (MCP was turned off).
pub fn deny_pending(app: &AppHandle, bridge: &Bridge) {
    let waiting: Vec<_> = lock(&bridge.approvals).drain().collect();
    for (id, sender) in waiting {
        let _ = sender.send(ApprovalDecision::Deny);
        let _ = app.emit("mcp://approval-cancel", json!({ "id": id }));
    }
}

/// Removes a question that was not answered (the server gave up on it).
struct Forget<'a> {
    bridge: &'a Bridge,
    app: &'a AppHandle,
    id: String,
    approval: bool,
}

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        let removed = if self.approval {
            lock(&self.bridge.approvals).remove(&self.id).is_some()
        } else {
            lock(&self.bridge.requests).remove(&self.id).is_some()
        };
        if removed && self.approval {
            let _ = self
                .app
                .emit("mcp://approval-cancel", json!({ "id": self.id }));
        }
    }
}

#[derive(Serialize)]
struct Approval<'a> {
    id: &'a str,
    #[serde(flatten)]
    request: &'a ApprovalRequest,
}

pub struct AppBackend {
    app: AppHandle,
    bridge: std::sync::Arc<Bridge>,
}

impl AppBackend {
    pub fn new(app: AppHandle, bridge: std::sync::Arc<Bridge>) -> Self {
        AppBackend { app, bridge }
    }

    /// Asks the window about its tabs and waits for the answer.
    async fn window(&self, op: &str, params: Value) -> ToolResult<Value> {
        let id = self.bridge.id();
        let (sender, receiver) = oneshot::channel();
        {
            let mut requests = lock(&self.bridge.requests);
            if requests.len() >= MAX_PENDING {
                return Err(ToolError::new(
                    "too many requests are waiting for the window",
                ));
            }
            requests.insert(id.clone(), sender);
        }
        let _forget = Forget {
            bridge: &self.bridge,
            app: &self.app,
            id: id.clone(),
            approval: false,
        };
        self.app
            .emit(
                "mcp://request",
                json!({"id": id, "op": op, "params": params}),
            )
            .map_err(|_| ToolError::new("the AnixOps SSH window is not available"))?;
        match tokio::time::timeout(WINDOW_TIMEOUT, receiver).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(message))) => Err(ToolError::new(message)),
            Ok(Err(_)) => Err(ToolError::new("the AnixOps SSH window did not answer")),
            Err(_) => Err(ToolError::new(
                "the AnixOps SSH window did not answer in time",
            )),
        }
    }

    /// A daemon request, with failures put the way an AI client can act on.
    async fn daemon(&self, kind: &str, payload: Value) -> ToolResult<Value> {
        let state = self.app.state::<DaemonState>();
        let link = state.link().ok_or_else(|| {
            ToolError::new(
                "the background session service is not available; the built-in SSH engine is needed for this tool",
            )
        })?;
        link.request(kind, payload).await.map_err(|error| {
            ToolError::new(match error.code.as_str() {
                "not_connected" => "the host is not connected. Call open_session for it, wait until list_sessions shows it connected, then try again".to_owned(),
                "wrong_engine" => format!("this host uses the OpenSSH engine, which this tool cannot use: {}", error.message),
                _ => error.message,
            })
        })
    }

    fn bring_forward(&self) {
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn b64(value: &Value) -> Vec<u8> {
    value
        .as_str()
        .and_then(|text| STANDARD.decode(text).ok())
        .unwrap_or_default()
}

fn permission_text(bits: Option<u64>, kind: &str) -> String {
    let mut text = String::from(match kind {
        "dir" => 'd',
        "symlink" => 'l',
        "file" => '-',
        _ => '?',
    });
    let bits = bits.unwrap_or(0);
    for (index, symbol) in "rwxrwxrwx".chars().enumerate() {
        text.push(if bits & (1 << (8 - index)) != 0 {
            symbol
        } else {
            '-'
        });
    }
    text
}

impl Backend for AppBackend {
    async fn list_hosts(&self) -> ToolResult<Vec<HostInfo>> {
        let state = self.app.state::<DaemonState>();
        let snapshot = hosts::hosts_snapshot(&state)
            .await
            .map_err(ToolError::new)?;
        let group_name = |id: &Option<String>| {
            id.as_ref().and_then(|id| {
                snapshot
                    .groups
                    .iter()
                    .find(|g| &g.id == id)
                    .map(|g| g.name.clone())
            })
        };
        Ok(snapshot
            .hosts
            .iter()
            .map(|host| HostInfo {
                id: host.id.clone(),
                name: host.name.clone(),
                group: group_name(&host.group_id),
                tags: host.tags.clone(),
                environment: host
                    .environment
                    .as_ref()
                    .and_then(|e| serde_json::to_value(e).ok())
                    .and_then(|v| v.as_str().map(str::to_owned)),
            })
            .collect())
    }

    async fn list_sessions(&self) -> ToolResult<Vec<SessionInfo>> {
        let value = self.window("list_sessions", json!({})).await?;
        serde_json::from_value(value)
            .map_err(|_| ToolError::new("the window sent an unreadable list"))
    }

    async fn read_terminal(&self, session_id: &str, max_lines: usize) -> ToolResult<String> {
        let value = self
            .window(
                "read_terminal",
                json!({"session_id": session_id, "max_lines": max_lines}),
            )
            .await?;
        Ok(value.as_str().unwrap_or_default().to_owned())
    }

    async fn open_session(&self, host_id: &str) -> ToolResult<String> {
        let value = self
            .window("open_session", json!({"host_id": host_id}))
            .await?;
        value["session_id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| ToolError::new("the window did not open a terminal"))
    }

    async fn run_command(
        &self,
        host_id: &str,
        command: &str,
        timeout_secs: u64,
    ) -> ToolResult<ExecResult> {
        let value = self
            .daemon(
                "exec.run",
                json!({"host_id": host_id, "command": command, "timeout_secs": timeout_secs,
                       "max_bytes": 2 * easyssh_mcp::tools::MAX_OUTPUT_BYTES}),
            )
            .await?;
        Ok(ExecResult {
            stdout: b64(&value["stdout_b64"]),
            stderr: b64(&value["stderr_b64"]),
            exit_code: value["exit_code"].as_i64(),
            signal: value["signal"].as_str().map(str::to_owned),
            timed_out: value["timed_out"].as_bool().unwrap_or(false),
        })
    }

    async fn send_input(&self, session_id: &str, data: &str) -> ToolResult<()> {
        self.window(
            "send_input",
            json!({"session_id": session_id, "data": data}),
        )
        .await
        .map(drop)
    }

    async fn list_files(&self, host_id: &str, path: &str) -> ToolResult<Vec<FileEntry>> {
        let opened = self
            .daemon("sftp.open", json!({"host_id": host_id}))
            .await?;
        let sftp_id = opened["sftp_id"]
            .as_str()
            .ok_or_else(|| ToolError::new("the file session did not open"))?
            .to_owned();
        let listed = self
            .daemon("sftp.list", json!({"sftp_id": sftp_id, "path": path}))
            .await;
        // Closed whatever the listing did.
        let _ = self.daemon("sftp.close", json!({"sftp_id": sftp_id})).await;
        let listed = listed?;
        Ok(listed["entries"]
            .as_array()
            .map(|entries| {
                entries
                    .iter()
                    .map(|entry| {
                        let kind = entry["kind"].as_str().unwrap_or("other");
                        FileEntry {
                            name: entry["name"].as_str().unwrap_or_default().to_owned(),
                            kind: kind.to_owned(),
                            size: entry["size"].as_u64().unwrap_or(0),
                            modified: entry["modified"].as_i64(),
                            permissions: permission_text(entry["permissions"].as_u64(), kind),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    async fn read_file(&self, host_id: &str, path: &str, limit: usize) -> ToolResult<FileRead> {
        let value = self
            .daemon(
                "file.read",
                json!({"host_id": host_id, "path": path, "max_bytes": limit}),
            )
            .await?;
        Ok(FileRead {
            size: value["size"].as_u64().unwrap_or(0),
            data: b64(&value["data_b64"]),
        })
    }

    async fn write_file(&self, host_id: &str, path: &str, data: &[u8]) -> ToolResult<()> {
        self.daemon(
            "file.write",
            json!({"host_id": host_id, "path": path, "data_b64": STANDARD.encode(data)}),
        )
        .await
        .map(drop)
    }

    async fn server_status(&self, host_id: &str) -> ToolResult<Value> {
        let value = self
            .daemon(
                "monitor.sample",
                json!({"host_id": host_id, "detail": false}),
            )
            .await?;
        Ok(easyssh_mcp::status::summarize(
            value["output"].as_str().unwrap_or_default(),
            value["latency_ms"].as_f64(),
        ))
    }

    async fn request_approval(&self, request: ApprovalRequest) -> ApprovalDecision {
        let id = self.bridge.id();
        let (sender, receiver) = oneshot::channel();
        lock(&self.bridge.approvals).insert(id.clone(), sender);
        let _forget = Forget {
            bridge: &self.bridge,
            app: &self.app,
            id: id.clone(),
            approval: true,
        };
        self.bring_forward();
        let payload = serde_json::to_value(Approval {
            id: &id,
            request: &request,
        })
        .unwrap_or(Value::Null);
        if self.app.emit("mcp://approval", payload).is_err() {
            return ApprovalDecision::Deny;
        }
        receiver.await.unwrap_or(ApprovalDecision::Deny)
    }

    fn driven(&self, session_id: &str, client: &str) {
        let _ = self.app.emit(
            "mcp://driven",
            json!({"sessionId": session_id, "client": client}),
        );
    }
}
