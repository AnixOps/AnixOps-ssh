//! The MCP protocol: JSON-RPC 2.0 handling for protocol versions 2025-11-25
//! (and the two before it, which look the same for tools) and 2026-07-28
//! (stateless: no handshake, the version and client ride in every request).
//! One request in, one reply out; the transport lives elsewhere.

use crate::activity::{now_ms, Activity, ActivityLog, Verdict};
use crate::backend::{
    ApprovalDecision, ApprovalRequest, Backend, HostInfo, SessionInfo, ToolError, ToolResult,
};
use crate::policy::{Gate, Policy};
use crate::scrub::scrub;
use crate::tools::{self, Call, Tool};
use base64::Engine as _;
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The stateless revision: no `initialize`, no session id.
pub const STATELESS_VERSION: &str = "2026-07-28";
/// Revisions with the `initialize` handshake that this server speaks.
pub const LEGACY_VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
/// A request body above this is refused (a 1 MiB file is up to ~1.4 MiB of
/// base64 plus the envelope).
pub const MAX_BODY_BYTES: usize = 3 * 1024 * 1024;
const MAX_SESSIONS: usize = 128;
const MAX_LIST_ENTRIES: usize = 2000;

const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT: &str = "io.modelcontextprotocol/clientInfo";
const META_SERVER: &str = "io.modelcontextprotocol/serverInfo";

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const UNSUPPORTED_VERSION: i64 = -32022;

const INSTRUCTIONS: &str = "AnixOps SSH lets you look at and act on the user's SSH hosts. Start with list_hosts. Actions (open_session, run_command, send_input, write_file) need the user's approval in the app and may be refused. Production hosts always ask.";

/// What the transport knows about a request.
#[derive(Debug, Clone, Default)]
pub struct Context {
    /// The `Mcp-Session-Id` header.
    pub session_id: Option<String>,
    /// The `MCP-Protocol-Version` header.
    pub header_version: Option<String>,
}

/// What the transport sends back.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    /// A JSON body; none for an accepted notification.
    pub body: Option<Value>,
    /// Set on a successful `initialize`: the `Mcp-Session-Id` to send.
    pub session_id: Option<String>,
}

impl Reply {
    fn accepted() -> Reply {
        Reply {
            status: 202,
            body: None,
            session_id: None,
        }
    }

    fn json(status: u16, body: Value) -> Reply {
        Reply {
            status,
            body: Some(body),
            session_id: None,
        }
    }
}

fn error_body(id: &Value, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut error = json!({"code": code, "message": message});
    if let Some(data) = data {
        error["data"] = data;
    }
    json!({"jsonrpc": "2.0", "id": id, "error": error})
}

fn supported_versions() -> Vec<&'static str> {
    let mut all = vec![STATELESS_VERSION];
    all.extend(LEGACY_VERSIONS);
    all
}

pub struct Server<B: Backend> {
    backend: B,
    policy: Arc<Policy>,
    activity: Arc<ActivityLog>,
    app_version: String,
    /// Session id and the client's name, oldest first.
    sessions: Mutex<VecDeque<(String, String)>>,
}

/// What a tool call resolved its arguments to.
#[derive(Default)]
struct Target {
    host: Option<HostInfo>,
    session: Option<SessionInfo>,
}

impl Target {
    fn host_name(&self) -> Option<String> {
        self.host
            .as_ref()
            .map(|h| h.name.clone())
            .or_else(|| self.session.as_ref().map(|s| s.host.clone()))
    }

    fn host_id(&self) -> Option<String> {
        self.host
            .as_ref()
            .map(|h| h.id.clone())
            .or_else(|| self.session.as_ref().map(|s| s.host_id.clone()))
    }

    fn production(&self) -> bool {
        self.host.as_ref().is_some_and(HostInfo::is_production)
    }
}

impl<B: Backend> Server<B> {
    pub fn new(
        backend: B,
        policy: Arc<Policy>,
        activity: Arc<ActivityLog>,
        app_version: &str,
    ) -> Self {
        Server {
            backend,
            policy,
            activity,
            app_version: app_version.to_owned(),
            sessions: Mutex::new(VecDeque::new()),
        }
    }

    pub fn backend(&self) -> &B {
        &self.backend
    }

    pub fn policy(&self) -> &Arc<Policy> {
        &self.policy
    }

    pub fn activity(&self) -> &Arc<ActivityLog> {
        &self.activity
    }

    /// Ends a session (`DELETE`). False when it is not known.
    pub fn end_session(&self, id: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let before = sessions.len();
        sessions.retain(|(known, _)| known != id);
        sessions.len() != before
    }

    fn client_of_session(&self, id: Option<&str>) -> String {
        let Some(id) = id else { return String::new() };
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions
            .iter()
            .find(|(known, _)| known == id)
            .map(|(_, name)| name.clone())
            .unwrap_or_default()
    }

    fn open_session_id(&self, client: &str) -> String {
        let mut bytes = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if sessions.len() >= MAX_SESSIONS {
            sessions.pop_front();
        }
        sessions.push_back((id.clone(), client.to_owned()));
        id
    }

    fn server_info(&self) -> Value {
        json!({"name": "anixops-ssh", "title": "AnixOps SSH", "version": self.app_version})
    }

    /// Handles one HTTP body (or one stdio line).
    pub async fn handle(&self, body: &[u8], ctx: &Context) -> Reply {
        if body.len() > MAX_BODY_BYTES {
            return Reply::json(
                413,
                error_body(
                    &Value::Null,
                    INVALID_REQUEST,
                    "the request is too large",
                    None,
                ),
            );
        }
        let message: Value = match serde_json::from_slice(body) {
            Ok(value) => value,
            Err(_) => {
                return Reply::json(
                    400,
                    error_body(&Value::Null, PARSE_ERROR, "invalid JSON", None),
                )
            }
        };
        let Value::Object(message) = message else {
            return Reply::json(
                400,
                error_body(
                    &Value::Null,
                    INVALID_REQUEST,
                    "send one JSON-RPC message, not a batch or a bare value",
                    None,
                ),
            );
        };
        let id = message.get("id").cloned();
        let method = message.get("method").and_then(Value::as_str);
        let Some(method) = method else {
            // A response to a request the server never sends, or garbage.
            return if message.contains_key("result") || message.contains_key("error") {
                Reply::accepted()
            } else {
                Reply::json(
                    400,
                    error_body(&Value::Null, INVALID_REQUEST, "missing method", None),
                )
            };
        };
        if message.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Reply::json(
                400,
                error_body(
                    &id.unwrap_or(Value::Null),
                    INVALID_REQUEST,
                    "jsonrpc must be \"2.0\"",
                    None,
                ),
            );
        }
        let Some(id) = id else {
            // A notification: nothing to answer, whatever it is.
            return Reply::accepted();
        };
        if !(id.is_string() || id.is_number()) {
            return Reply::json(
                400,
                error_body(
                    &Value::Null,
                    INVALID_REQUEST,
                    "id must be a string or a number",
                    None,
                ),
            );
        }
        if let Some(version) = &ctx.header_version {
            if !supported_versions().contains(&version.as_str()) {
                return Reply::json(400, unsupported(&id, version));
            }
        }

        let params = message.get("params");
        let meta = params.and_then(|p| p.get("_meta"));
        let meta_version = meta
            .and_then(|m| m.get(META_VERSION))
            .and_then(Value::as_str);
        if let Some(version) = meta_version {
            if !supported_versions().contains(&version) {
                return Reply::json(400, unsupported(&id, version));
            }
        }
        let stateless = meta_version == Some(STATELESS_VERSION);
        let client = if stateless {
            meta.and_then(|m| m.get(META_CLIENT))
                .and_then(|c| c.get("name"))
                .and_then(Value::as_str)
                .map(|name| name.chars().take(80).collect())
                .unwrap_or_default()
        } else {
            self.client_of_session(ctx.session_id.as_deref())
        };

        match method {
            "initialize" => self.initialize(&id, params),
            "ping" => Reply::json(200, json!({"jsonrpc": "2.0", "id": id, "result": {}})),
            "server/discover" => Reply::json(
                200,
                self.result(
                    &id,
                    true,
                    json!({
                        "supportedVersions": supported_versions(),
                        "capabilities": {"tools": {"listChanged": false}},
                        "instructions": INSTRUCTIONS,
                        "ttlMs": 60_000,
                        "cacheScope": "public",
                    }),
                ),
            ),
            "tools/list" => {
                let mut result = json!({"tools": tools::definitions()});
                if stateless {
                    result["ttlMs"] = json!(60_000);
                    result["cacheScope"] = json!("public");
                }
                Reply::json(200, self.result(&id, stateless, result))
            }
            "tools/call" => {
                let name = params.and_then(|p| p.get("name")).and_then(Value::as_str);
                let Some(tool) = name.and_then(Tool::from_name) else {
                    return Reply::json(
                        200,
                        error_body(
                            &id,
                            INVALID_PARAMS,
                            "unknown tool",
                            Some(json!({"name": name})),
                        ),
                    );
                };
                let arguments = params.and_then(|p| p.get("arguments"));
                let result = self.call(&client, tool, arguments).await;
                Reply::json(200, self.result(&id, stateless, result))
            }
            _ => Reply::json(
                200,
                error_body(
                    &id,
                    METHOD_NOT_FOUND,
                    "method not found",
                    Some(json!({"method": method})),
                ),
            ),
        }
    }

    fn result(&self, id: &Value, stateless: bool, mut result: Value) -> Value {
        if stateless {
            result["resultType"] = json!("complete");
            result["_meta"] = json!({ META_SERVER: self.server_info() });
        }
        json!({"jsonrpc": "2.0", "id": id, "result": result})
    }

    fn initialize(&self, id: &Value, params: Option<&Value>) -> Reply {
        let requested = params
            .and_then(|p| p.get("protocolVersion"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let version = LEGACY_VERSIONS
            .into_iter()
            .find(|v| *v == requested)
            .unwrap_or(LEGACY_VERSIONS[0]);
        let client = params
            .and_then(|p| p.get("clientInfo"))
            .and_then(|c| c.get("name"))
            .and_then(Value::as_str)
            .map(|name| name.chars().take(80).collect::<String>())
            .unwrap_or_default();
        let session = self.open_session_id(&client);
        let mut reply = Reply::json(
            200,
            json!({"jsonrpc": "2.0", "id": id, "result": {
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": self.server_info(),
                "instructions": INSTRUCTIONS,
            }}),
        );
        reply.session_id = Some(session);
        reply
    }

    // ---- tools ---------------------------------------------------------

    async fn call(&self, client: &str, tool: Tool, arguments: Option<&Value>) -> Value {
        let call = match tools::parse(tool, arguments) {
            Ok(call) => call,
            Err(message) => {
                self.log(client, tool, None, Verdict::Allowed, "invalid_arguments");
                return tool_error(&message);
            }
        };
        let target = match self.resolve(&call).await {
            Ok(target) => target,
            Err(error) => {
                self.log(client, tool, None, Verdict::Allowed, "error");
                return tool_error(&error.0);
            }
        };
        let host_name = target.host_name();
        if tool.is_act() {
            let request = ApprovalRequest {
                client: client.to_owned(),
                tool: tool.name().to_owned(),
                host_id: target.host_id(),
                host: host_name.clone().unwrap_or_default(),
                production: target.production(),
                detail: describe(&call),
            };
            if let Err(reason) = self.authorize(request).await {
                self.log(client, tool, host_name, Verdict::Denied, reason);
                return tool_error(match reason {
                    "read_only" => "denied: AnixOps SSH is in read-only mode for AI clients",
                    "timeout" => "denied: the user did not answer the approval request in time",
                    _ => "denied: the user declined this action",
                });
            }
        }
        let outcome = self.execute(client, call).await;
        match outcome {
            Ok(value) => {
                self.log(client, tool, host_name, Verdict::Allowed, "ok");
                tool_ok(value)
            }
            Err(error) => {
                self.log(client, tool, host_name, Verdict::Allowed, "error");
                tool_error(&error.0)
            }
        }
    }

    fn log(&self, client: &str, tool: Tool, host: Option<String>, verdict: Verdict, result: &str) {
        self.activity.push(Activity {
            time_ms: now_ms(),
            client: client.to_owned(),
            tool: tool.name().to_owned(),
            host,
            verdict,
            result: result.to_owned(),
        });
    }

    /// Finds the host or session a call is about.
    async fn resolve(&self, call: &Call) -> ToolResult<Target> {
        let host_of = |id: String| async move {
            let hosts = self.backend.list_hosts().await?;
            hosts
                .into_iter()
                .find(|h| h.id == id)
                .ok_or_else(|| ToolError::new("unknown host_id; call list_hosts"))
        };
        match call {
            Call::ListHosts | Call::ListSessions => Ok(Target::default()),
            Call::OpenSession { host_id }
            | Call::RunCommand { host_id, .. }
            | Call::ListFiles { host_id, .. }
            | Call::ReadFile { host_id, .. }
            | Call::WriteFile { host_id, .. }
            | Call::ServerStatus { host_id } => Ok(Target {
                host: Some(host_of(host_id.clone()).await?),
                session: None,
            }),
            Call::ReadTerminal { session_id, .. } | Call::SendInput { session_id, .. } => {
                let session = self
                    .backend
                    .list_sessions()
                    .await?
                    .into_iter()
                    .find(|s| &s.id == session_id)
                    .ok_or_else(|| ToolError::new("unknown session_id; call list_sessions"))?;
                let host = self
                    .backend
                    .list_hosts()
                    .await?
                    .into_iter()
                    .find(|h| h.id == session.host_id);
                Ok(Target {
                    host,
                    session: Some(session),
                })
            }
        }
    }

    /// Applies the permission level; `Err` carries the reason code.
    async fn authorize(&self, request: ApprovalRequest) -> Result<(), &'static str> {
        match self.policy.gate(request.production) {
            Gate::Deny => Err("read_only"),
            Gate::Allow => Ok(()),
            Gate::Ask { offer_run } => {
                let asked = self.backend.request_approval(request);
                match tokio::time::timeout(self.policy.approval_timeout(), asked).await {
                    Err(_) => Err("timeout"),
                    Ok(ApprovalDecision::Deny) => Err("declined"),
                    Ok(ApprovalDecision::AllowOnce) => Ok(()),
                    Ok(ApprovalDecision::AllowRun) => {
                        if offer_run {
                            self.policy.grant_run();
                        }
                        Ok(())
                    }
                }
            }
        }
    }

    async fn execute(&self, client: &str, call: Call) -> ToolResult<Value> {
        let b = &self.backend;
        let mut redacted = 0usize;
        let mut value = match call {
            Call::ListHosts => json!({"hosts": b.list_hosts().await?}),
            Call::ListSessions => json!({"sessions": b.list_sessions().await?}),
            Call::ReadTerminal {
                session_id,
                max_lines,
            } => {
                let text = b.read_terminal(&session_id, max_lines).await?;
                let lines: Vec<&str> = text.lines().collect();
                let skip = lines.len().saturating_sub(max_lines);
                let (text, cut) = tail_bytes(&lines[skip..].join("\n"), tools::MAX_OUTPUT_BYTES);
                json!({
                    "session_id": session_id,
                    "text": text,
                    "truncated": skip > 0 || cut,
                })
            }
            Call::OpenSession { host_id } => {
                let session_id = b.open_session(&host_id).await?;
                b.driven(&session_id, client);
                json!({"session_id": session_id})
            }
            Call::RunCommand {
                host_id,
                command,
                timeout_secs,
            } => {
                let limit = Duration::from_secs(timeout_secs + 15);
                let run = b.run_command(&host_id, &command, timeout_secs);
                let out = tokio::time::timeout(limit, run)
                    .await
                    .map_err(|_| ToolError::new("the command did not finish in time"))??;
                let (stdout, stdout_truncated) = head_bytes(
                    &String::from_utf8_lossy(&out.stdout),
                    tools::MAX_OUTPUT_BYTES,
                );
                let (stderr, stderr_truncated) = head_bytes(
                    &String::from_utf8_lossy(&out.stderr),
                    tools::MAX_OUTPUT_BYTES,
                );
                json!({
                    "exit_code": out.exit_code,
                    "signal": out.signal,
                    "timed_out": out.timed_out,
                    "stdout": stdout,
                    "stdout_truncated": stdout_truncated,
                    "stderr": stderr,
                    "stderr_truncated": stderr_truncated,
                })
            }
            Call::SendInput {
                session_id,
                text,
                enter,
            } => {
                let data = if enter { format!("{text}\r") } else { text };
                b.send_input(&session_id, &data).await?;
                b.driven(&session_id, client);
                json!({"sent_chars": data.chars().count(), "enter": enter})
            }
            Call::ListFiles { host_id, path } => {
                let mut entries = b.list_files(&host_id, &path).await?;
                let truncated = entries.len() > MAX_LIST_ENTRIES;
                entries.truncate(MAX_LIST_ENTRIES);
                json!({"path": path, "entries": entries, "truncated": truncated})
            }
            Call::ReadFile {
                host_id,
                path,
                base64,
            } => {
                let read = b
                    .read_file(&host_id, &path, tools::MAX_FILE_BYTES + 1)
                    .await?;
                if read.size > tools::MAX_FILE_BYTES as u64
                    || read.data.len() > tools::MAX_FILE_BYTES
                {
                    return Err(ToolError::new(format!(
                        "the file is {} bytes; the limit is 1 MiB",
                        read.size
                    )));
                }
                let text = std::str::from_utf8(&read.data)
                    .ok()
                    .filter(|t| !t.contains('\0'));
                if base64 {
                    // Encoded bytes cannot be scrubbed, so a file that would
                    // have been scrubbed as text is refused in this form.
                    if let Some(text) = text {
                        if !scrub(text).1.is_empty() {
                            return Err(ToolError::new(
                                "the file contains secrets; read it as utf8 to get a scrubbed copy",
                            ));
                        }
                    }
                    json!({
                        "path": path,
                        "size": read.size,
                        "encoding": "base64",
                        "content": base64::engine::general_purpose::STANDARD.encode(&read.data),
                    })
                } else {
                    let Some(text) = text else {
                        return Err(ToolError::new(
                            "the file is binary; ask for encoding base64",
                        ));
                    };
                    json!({"path": path, "size": read.size, "encoding": "utf8", "content": text})
                }
            }
            Call::WriteFile {
                host_id,
                path,
                content,
            } => {
                b.write_file(&host_id, &path, &content).await?;
                json!({"path": path, "bytes_written": content.len()})
            }
            Call::ServerStatus { host_id } => b.server_status(&host_id).await?,
        };
        // The one rule for everything that leaves: strings are scrubbed. Base64
        // content is data, not text, and is checked above instead.
        scrub_value(&mut value, &mut redacted);
        if redacted > 0 {
            value["redactions"] = json!(redacted);
        }
        Ok(value)
    }
}

fn unsupported(id: &Value, version: &str) -> Value {
    error_body(
        id,
        UNSUPPORTED_VERSION,
        "unsupported protocol version",
        Some(json!({"requested": version, "supported": supported_versions()})),
    )
}

fn describe(call: &Call) -> String {
    match call {
        Call::OpenSession { .. } => String::new(),
        Call::RunCommand { command, .. } => command.clone(),
        Call::SendInput { text, enter, .. } => {
            if *enter {
                format!("{text}\u{21b5}")
            } else {
                text.clone()
            }
        }
        Call::WriteFile { path, content, .. } => format!("{path} ({} bytes)", content.len()),
        _ => String::new(),
    }
}

fn scrub_value(value: &mut Value, redacted: &mut usize) {
    match value {
        Value::String(text) => {
            let (clean, removed) = scrub(text);
            if !removed.is_empty() {
                *redacted += removed.iter().map(|r| r.count).sum::<usize>();
                *text = clean;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| scrub_value(v, redacted)),
        Value::Object(map) => {
            let skip_content = map.get("encoding").and_then(Value::as_str) == Some("base64");
            for (key, v) in map.iter_mut() {
                if skip_content && key == "content" {
                    continue;
                }
                scrub_value(v, redacted);
            }
        }
        _ => {}
    }
}

fn tool_ok(value: Value) -> Value {
    let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_owned());
    json!({"content": [{"type": "text", "text": text}], "isError": false})
}

fn tool_error(message: &str) -> Value {
    let (clean, _) = scrub(message);
    json!({"content": [{"type": "text", "text": clean}], "isError": true})
}

/// The first `max` bytes at a character boundary.
pub fn head_bytes(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_owned(), false);
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

/// The last `max` bytes at a character boundary.
pub fn tail_bytes(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_owned(), false);
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    (text[start..].to_owned(), true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::ExecResult;
    use crate::mock::{Answer, Mock};
    use crate::policy::Level;

    fn server(level: Level) -> Server<Mock> {
        Server::new(
            Mock::default(),
            Arc::new(Policy::new(level).with_approval_timeout(Duration::from_millis(80))),
            Arc::new(ActivityLog::default()),
            "9.9.9",
        )
    }

    async fn send(server: &Server<Mock>, message: Value) -> Value {
        send_with(server, message, &Context::default())
            .await
            .body
            .unwrap()
    }

    async fn send_with(server: &Server<Mock>, message: Value, ctx: &Context) -> Reply {
        server.handle(message.to_string().as_bytes(), ctx).await
    }

    fn call(name: &str, arguments: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
    }

    fn payload(reply: &Value) -> Value {
        assert_eq!(reply["result"]["isError"], false, "{reply}");
        serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    fn error_text(reply: &Value) -> String {
        assert_eq!(reply["result"]["isError"], true, "{reply}");
        reply["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[tokio::test]
    async fn the_2025_handshake_issues_a_session_and_remembers_the_client() {
        let s = server(Level::Ask);
        let reply = send_with(
            &s,
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "Claude Desktop", "version": "1"}}}),
            &Context::default(),
        )
        .await;
        let body = reply.body.unwrap();
        assert_eq!(body["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(body["result"]["serverInfo"]["name"], "anixops-ssh");
        assert!(body["result"]["capabilities"]["tools"].is_object());
        assert!(body["result"].get("resultType").is_none());
        let session = reply.session_id.unwrap();
        assert_eq!(session.len(), 32);

        let initialized = send_with(
            &s,
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            &Context {
                session_id: Some(session.clone()),
                header_version: None,
            },
        )
        .await;
        assert_eq!((initialized.status, initialized.body), (202, None));

        let ctx = Context {
            session_id: Some(session.clone()),
            header_version: Some("2025-11-25".into()),
        };
        let reply = send_with(
            &s,
            call(
                "run_command",
                json!({"host_id": "dev", "command": "echo hello"}),
            ),
            &ctx,
        )
        .await;
        assert_eq!(payload(&reply.body.unwrap())["stdout"], "hello\n");
        assert_eq!(s.activity().list()[0].client, "Claude Desktop");
        assert_eq!(
            s.backend().approvals.lock().unwrap()[0].client,
            "Claude Desktop"
        );
        assert!(s.end_session(&session));
        assert!(!s.end_session(&session));
    }

    #[tokio::test]
    async fn an_unknown_requested_version_gets_our_latest_legacy_one() {
        let s = server(Level::Ask);
        let body = send(&s, json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})).await;
        assert_eq!(body["result"]["protocolVersion"], "2025-11-25");
        let body = send(&s, json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})).await;
        assert_eq!(body["result"]["protocolVersion"], "2025-06-18");
    }

    fn stateless(method: &str, params: Value) -> Value {
        let mut params = params;
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {"name": "Cursor", "version": "3"},
            "io.modelcontextprotocol/clientCapabilities": {}
        });
        json!({"jsonrpc": "2.0", "id": 5, "method": method, "params": params})
    }

    #[tokio::test]
    async fn the_2026_version_is_stateless_and_discoverable() {
        let s = server(Level::Ask);
        let discover = send(
            &s,
            json!({"jsonrpc": "2.0", "id": 1, "method": "server/discover"}),
        )
        .await;
        let versions = discover["result"]["supportedVersions"].as_array().unwrap();
        assert!(versions.contains(&json!("2026-07-28")) && versions.contains(&json!("2025-11-25")));
        assert_eq!(discover["result"]["resultType"], "complete");
        assert_eq!(
            discover["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["version"],
            "9.9.9"
        );
        assert_eq!(discover["result"]["cacheScope"], "public");

        let list = send(&s, stateless("tools/list", json!({}))).await;
        assert_eq!(list["result"]["resultType"], "complete");
        assert_eq!(list["result"]["cacheScope"], "public");
        assert!(list["result"]["ttlMs"].as_u64().unwrap() > 0);
        assert_eq!(
            list["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            "anixops-ssh"
        );

        // No session, no handshake: the client name comes from the request.
        let reply = send(
            &s,
            stateless("tools/call", json!({"name": "list_hosts", "arguments": {}})),
        )
        .await;
        assert_eq!(reply["result"]["resultType"], "complete");
        assert_eq!(s.activity().list()[0].client, "Cursor");
    }

    #[tokio::test]
    async fn unsupported_versions_are_refused_with_the_supported_list() {
        let s = server(Level::Ask);
        let mut message = stateless("tools/list", json!({}));
        message["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"] = json!("2030-01-01");
        let reply = send_with(&s, message, &Context::default()).await;
        assert_eq!(reply.status, 400);
        let body = reply.body.unwrap();
        assert_eq!(body["error"]["code"], -32022);
        assert!(body["error"]["data"]["supported"].as_array().unwrap().len() >= 4);

        let ctx = Context {
            session_id: None,
            header_version: Some("1999-01-01".into()),
        };
        let reply = send_with(
            &s,
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            &ctx,
        )
        .await;
        assert_eq!(reply.status, 400);
    }

    #[tokio::test]
    async fn tools_list_has_every_tool_in_order() {
        let s = server(Level::Ask);
        let list = send(
            &s,
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
        )
        .await;
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names.len(), 10);
        assert_eq!(names[0], "list_hosts");
        assert_eq!(names[9], "server_status");
        assert!(
            list["result"].get("ttlMs").is_none(),
            "only the stateless version has it"
        );
        let again = send(
            &s,
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        )
        .await;
        assert_eq!(list["result"]["tools"], again["result"]["tools"]);
    }

    #[tokio::test]
    async fn malformed_and_unknown_messages() {
        let s = server(Level::Ask);
        let ctx = Context::default();
        let reply = s.handle(b"{not json", &ctx).await;
        assert_eq!(
            (reply.status, reply.body.unwrap()["error"]["code"].clone()),
            (400, json!(-32700))
        );
        let reply = s.handle(b"[1,2]", &ctx).await;
        assert_eq!(reply.body.unwrap()["error"]["code"], -32600);
        let reply = s.handle(b"42", &ctx).await;
        assert_eq!(reply.status, 400);
        let reply = s
            .handle(br#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#, &ctx)
            .await;
        assert_eq!(reply.body.unwrap()["error"]["code"], -32600);
        let reply = s
            .handle(br#"{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}"#, &ctx)
            .await;
        assert_eq!(reply.status, 400);
        let reply = s.handle(br#"{"jsonrpc":"2.0","id":1}"#, &ctx).await;
        assert_eq!(reply.status, 400);
        // A response from the client is accepted and ignored.
        let reply = s
            .handle(br#"{"jsonrpc":"2.0","id":1,"result":{}}"#, &ctx)
            .await;
        assert_eq!(reply.status, 202);
        let body = send(
            &s,
            json!({"jsonrpc": "2.0", "id": 9, "method": "resources/list"}),
        )
        .await;
        assert_eq!(body["error"]["code"], -32601);
        assert_eq!(body["id"], 9);
        let body = send(&s, call("rm_rf", json!({}))).await;
        assert_eq!(body["error"]["code"], -32602);
        let body = send(&s, json!({"jsonrpc": "2.0", "id": 3, "method": "ping"})).await;
        assert_eq!(body["result"], json!({}));
        let big = vec![b' '; MAX_BODY_BYTES + 1];
        assert_eq!(s.handle(&big, &ctx).await.status, 413);
    }

    #[tokio::test]
    async fn read_tools_never_ask_even_when_read_only() {
        let s = server(Level::ReadOnly);
        let hosts = payload(&send(&s, call("list_hosts", json!({}))).await);
        assert_eq!(hosts["hosts"].as_array().unwrap().len(), 2);
        assert_eq!(hosts["hosts"][0]["environment"], "development");
        let text = hosts["hosts"][0].to_string();
        assert!(
            !text.contains("password") && !text.contains("key"),
            "{text}"
        );
        let sessions = payload(&send(&s, call("list_sessions", json!({}))).await);
        assert_eq!(sessions["sessions"][0]["id"], "s-dev");
        let term = payload(
            &send(
                &s,
                call(
                    "read_terminal",
                    json!({"session_id": "s-dev", "max_lines": 1}),
                ),
            )
            .await,
        );
        assert_eq!(term["text"], "file", "only the last line");
        assert_eq!(term["truncated"], true);
        let files = payload(&send(&s, call("list_files", json!({"host_id": "dev"}))).await);
        assert_eq!(files["entries"][0]["name"], "a.txt");
        let file = payload(
            &send(
                &s,
                call("read_file", json!({"host_id": "dev", "path": "/x"})),
            )
            .await,
        );
        assert_eq!(file["content"], "line\n");
        let status = payload(&send(&s, call("server_status", json!({"host_id": "dev"}))).await);
        assert_eq!(status["cpu_percent"], 3.5);
        assert!(s.backend().approvals.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn the_permission_matrix_for_act_tools() {
        // (level, host, answer) -> allowed?
        let cases = [
            (Level::ReadOnly, "dev", Answer::Once, false, 0),
            (Level::ReadOnly, "prod", Answer::Once, false, 0),
            (Level::Ask, "dev", Answer::Once, true, 1),
            (Level::Ask, "dev", Answer::Deny, false, 1),
            (Level::Ask, "dev", Answer::Never, false, 1),
            (Level::Ask, "prod", Answer::Once, true, 1),
            (Level::Ask, "prod", Answer::Deny, false, 1),
            (Level::AllowRun, "dev", Answer::Deny, true, 0),
            (Level::AllowRun, "prod", Answer::Deny, false, 1),
            (Level::AllowRun, "prod", Answer::Once, true, 1),
        ];
        for (level, host, answer, allowed, asked) in cases {
            let s = server(level);
            s.backend().set_answer(answer);
            let reply = send(
                &s,
                call("run_command", json!({"host_id": host, "command": "uptime"})),
            )
            .await;
            let ran = s
                .backend()
                .calls()
                .iter()
                .any(|c| c.starts_with("run_command"));
            assert_eq!(ran, allowed, "{level:?} {host} {}", reply);
            assert_eq!(reply["result"]["isError"], !allowed);
            assert_eq!(
                s.backend().approvals.lock().unwrap().len(),
                asked,
                "{level:?} {host}"
            );
            let entry = &s.activity().list()[0];
            assert_eq!(entry.verdict == Verdict::Allowed, allowed);
        }
    }

    #[tokio::test]
    async fn denial_reasons_are_told_and_logged() {
        let s = server(Level::ReadOnly);
        let reply = send(
            &s,
            call(
                "write_file",
                json!({"host_id": "dev", "path": "/x", "content": "a"}),
            ),
        )
        .await;
        assert!(error_text(&reply).contains("read-only"));
        assert_eq!(s.activity().list()[0].result, "read_only");

        let s = server(Level::Ask);
        s.backend().set_answer(Answer::Never);
        let reply = send(
            &s,
            call("send_input", json!({"session_id": "s-dev", "text": "x"})),
        )
        .await;
        assert!(error_text(&reply).contains("did not answer"));
        assert_eq!(s.activity().list()[0].result, "timeout");

        s.backend().set_answer(Answer::Deny);
        let reply = send(&s, call("open_session", json!({"host_id": "dev"}))).await;
        assert!(error_text(&reply).contains("declined"));
        assert_eq!(s.activity().list()[0].result, "declined");
        assert!(s.backend().calls().is_empty(), "nothing ran");
    }

    #[tokio::test]
    async fn allow_until_restart_sticks_but_not_for_production() {
        let s = server(Level::Ask);
        s.backend().set_answer(Answer::Run);
        send(
            &s,
            call("run_command", json!({"host_id": "dev", "command": "a"})),
        )
        .await;
        assert_eq!(s.policy().level(), Level::AllowRun);
        s.backend().set_answer(Answer::Deny);
        let reply = send(
            &s,
            call("run_command", json!({"host_id": "dev", "command": "b"})),
        )
        .await;
        assert_eq!(reply["result"]["isError"], false, "no second question");
        // Production still asks (and is denied here).
        let reply = send(
            &s,
            call("run_command", json!({"host_id": "prod", "command": "c"})),
        )
        .await;
        assert_eq!(reply["result"]["isError"], true);

        // "Allow until restart" answered for a production host is only once.
        let s = server(Level::Ask);
        s.backend().set_answer(Answer::Run);
        send(
            &s,
            call("run_command", json!({"host_id": "prod", "command": "a"})),
        )
        .await;
        assert_eq!(s.policy().level(), Level::Ask);
    }

    #[tokio::test]
    async fn the_approval_shows_the_exact_command_text_and_path() {
        let s = server(Level::Ask);
        send(
            &s,
            call(
                "run_command",
                json!({"host_id": "prod", "command": "rm -rf /tmp/x"}),
            ),
        )
        .await;
        send(
            &s,
            call(
                "send_input",
                json!({"session_id": "s-prod", "text": "yes", "enter": true}),
            ),
        )
        .await;
        send(
            &s,
            call(
                "write_file",
                json!({"host_id": "dev", "path": "/etc/motd", "content": "hi"}),
            ),
        )
        .await;
        let asked = s.backend().approvals.lock().unwrap().clone();
        assert_eq!(asked[0].detail, "rm -rf /tmp/x");
        assert!(asked[0].production && asked[0].host == "host prod");
        assert_eq!(asked[1].detail, "yes\u{21b5}");
        assert!(asked[1].production, "the session's host decides");
        assert_eq!(asked[2].detail, "/etc/motd (2 bytes)");
        assert_eq!(s.backend().calls()[1], "send_input s-prod \"yes\\r\"");
    }

    #[tokio::test]
    async fn enter_is_added_only_when_asked_and_the_tab_is_marked() {
        let s = server(Level::AllowRun);
        send_with(
            &s,
            call("send_input", json!({"session_id": "s-dev", "text": "ls"})),
            &Context::default(),
        )
        .await;
        send(
            &s,
            call(
                "send_input",
                json!({"session_id": "s-dev", "text": "ls", "enter": true}),
            ),
        )
        .await;
        let calls = s.backend().calls();
        assert_eq!(calls[0], "send_input s-dev \"ls\"");
        assert_eq!(calls[1], "send_input s-dev \"ls\\r\"");
        assert_eq!(s.backend().driven.lock().unwrap().len(), 2);
        let opened = payload(&send(&s, call("open_session", json!({"host_id": "dev"}))).await);
        assert_eq!(opened["session_id"], "s-new-dev");
    }

    #[tokio::test]
    async fn output_is_scrubbed_everywhere() {
        let s = server(Level::AllowRun);
        *s.backend().exec.lock().unwrap() = ExecResult {
            stdout: b"DB_PASSWORD=hunter2\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n".to_vec(),
            stderr: b"token ghp_0123456789abcdefghijABCDEFGHIJ012345".to_vec(),
            exit_code: Some(1),
            ..ExecResult::default()
        };
        let reply = send(
            &s,
            call("run_command", json!({"host_id": "dev", "command": "env"})),
        )
        .await;
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        for secret in ["hunter2", "AAAA", "ghp_0123"] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
        assert!(payload(&reply)["redactions"].as_u64().unwrap() >= 3);
        assert_eq!(payload(&reply)["exit_code"], 1);

        *s.backend().terminal.lock().unwrap() = "export API_KEY=abc123xyz".into();
        let reply = send(&s, call("read_terminal", json!({"session_id": "s-dev"}))).await;
        assert!(!reply.to_string().contains("abc123xyz"));
        let reply = send(&s, call("server_status", json!({"host_id": "dev"}))).await;
        assert!(!reply.to_string().contains("abcdefghijk12345"));
        *s.backend().file.lock().unwrap() = b"password=topsecret1".to_vec();
        let reply = send(
            &s,
            call("read_file", json!({"host_id": "dev", "path": "/x"})),
        )
        .await;
        assert!(!reply.to_string().contains("topsecret1"));
        // The same file as base64 would hide the secret from the scrubber, so it is refused.
        let reply = send(
            &s,
            call(
                "read_file",
                json!({"host_id": "dev", "path": "/x", "encoding": "base64"}),
            ),
        )
        .await;
        assert!(error_text(&reply).contains("secrets"));
    }

    #[tokio::test]
    async fn output_caps_and_truncation_flags() {
        let s = server(Level::AllowRun);
        let big = "é".repeat(tools::MAX_OUTPUT_BYTES); // 2 bytes each
        *s.backend().exec.lock().unwrap() = ExecResult {
            stdout: big.into_bytes(),
            stderr: b"small".to_vec(),
            exit_code: Some(0),
            ..ExecResult::default()
        };
        let reply = payload(
            &send(
                &s,
                call("run_command", json!({"host_id": "dev", "command": "x"})),
            )
            .await,
        );
        assert_eq!(reply["stdout_truncated"], true);
        assert_eq!(reply["stderr_truncated"], false);
        assert_eq!(
            reply["stdout"].as_str().unwrap().len(),
            tools::MAX_OUTPUT_BYTES
        );

        *s.backend().terminal.lock().unwrap() =
            format!("{}\nlast", "x".repeat(tools::MAX_OUTPUT_BYTES * 2));
        let term = payload(
            &send(
                &s,
                call(
                    "read_terminal",
                    json!({"session_id": "s-dev", "max_lines": 2000}),
                ),
            )
            .await,
        );
        assert_eq!(term["truncated"], true);
        assert!(term["text"].as_str().unwrap().ends_with("last"));

        *s.backend().file.lock().unwrap() = vec![b'a'; tools::MAX_FILE_BYTES + 5];
        let reply = send(
            &s,
            call("read_file", json!({"host_id": "dev", "path": "/big"})),
        )
        .await;
        assert!(error_text(&reply).contains("1 MiB"));
        *s.backend().file.lock().unwrap() = vec![b'a'; 10];
        *s.backend().file_size.lock().unwrap() = Some(5_000_000);
        let reply = send(
            &s,
            call("read_file", json!({"host_id": "dev", "path": "/big"})),
        )
        .await;
        assert!(error_text(&reply).contains("1 MiB"));
        *s.backend().file_size.lock().unwrap() = None;
        let reply = send(&s, call("write_file", json!({"host_id": "dev", "path": "/x", "content": "x".repeat(tools::MAX_FILE_BYTES + 1)}))).await;
        assert!(error_text(&reply).contains("1 MiB"));
        assert!(!s
            .backend()
            .calls()
            .iter()
            .any(|c| c.starts_with("write_file")));
    }

    #[tokio::test]
    async fn binary_files_need_base64() {
        let s = server(Level::AllowRun);
        *s.backend().file.lock().unwrap() = vec![0, 159, 146, 150];
        let reply = send(
            &s,
            call("read_file", json!({"host_id": "dev", "path": "/bin"})),
        )
        .await;
        assert!(error_text(&reply).contains("binary"));
        let reply = payload(
            &send(
                &s,
                call(
                    "read_file",
                    json!({"host_id": "dev", "path": "/bin", "encoding": "base64"}),
                ),
            )
            .await,
        );
        assert_eq!(reply["content"], "AJ+Slg==");
        let reply = payload(&send(&s, call("write_file", json!({"host_id": "dev", "path": "/o", "content": "AJ+Slg==", "encoding": "base64"}))).await);
        assert_eq!(reply["bytes_written"], 4);
    }

    #[tokio::test]
    async fn bad_arguments_and_unknown_targets_are_tool_errors() {
        let s = server(Level::AllowRun);
        let reply = send(&s, call("run_command", json!({"host_id": "dev"}))).await;
        assert!(error_text(&reply).contains("command"));
        let reply = send(
            &s,
            call("run_command", json!({"host_id": "nope", "command": "x"})),
        )
        .await;
        assert!(error_text(&reply).contains("unknown host_id"));
        let reply = send(&s, call("read_terminal", json!({"session_id": "nope"}))).await;
        assert!(error_text(&reply).contains("unknown session_id"));
        assert!(s.backend().calls().is_empty());
    }

    #[test]
    fn truncation_respects_characters() {
        assert_eq!(head_bytes("aéb", 2), ("a".to_owned(), true));
        assert_eq!(tail_bytes("aéb", 2), ("b".to_owned(), true));
        assert_eq!(head_bytes("abc", 3), ("abc".to_owned(), false));
    }
}
