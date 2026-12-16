//! The client side of the daemon protocol, for the app: one authenticated
//! connection, request/reply correlation, and routing of session events to
//! per-session sinks. It knows nothing about any UI toolkit.
//!
//! Commands are queued in call order, so `post` calls (keystrokes) reach the
//! daemon in the order they were made even from synchronous code.

use crate::channel::{ChannelReader, ChannelWriter};
use crate::Client;
use easyssh_proto as proto;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use tokio::sync::{mpsc, oneshot};

/// Largest `session.write` payload sent in one command.
const WRITE_CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct LinkError {
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for LinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LinkError {}

fn err(code: &str, message: impl Into<String>) -> LinkError {
    LinkError {
        code: code.to_owned(),
        message: message.into(),
    }
}

fn disconnected() -> LinkError {
    err("disconnected", "the EasySSH daemon connection was lost")
}

/// Shared payload for `transfer.partial` and `transfer.discard`. An upload
/// names its source and destination file. Download discovery omits an unknown
/// target (the schema rejects null). A known target narrows a lookup or
/// discard to one local copy, even if the remote path was downloaded twice.
pub fn partial_transfer_params(
    host_id: &str,
    upload: bool,
    remote: &str,
    local: Option<&str>,
) -> Result<Value, String> {
    let (direction, local_path, remote_path) = if upload {
        let source = local.ok_or("no local file was given")?;
        let name = Path::new(source)
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("the local file name is not valid UTF-8")?;
        (
            proto::TransferDirection::Upload,
            Some(source.to_owned()),
            easyssh_core::sftp::join_remote(remote, name),
        )
    } else {
        (
            proto::TransferDirection::Download,
            local.map(str::to_owned),
            remote.to_owned(),
        )
    };
    serde_json::to_value(proto::TransferPartialParams {
        host_id: host_id.to_owned(),
        direction,
        local_path,
        remote_path,
    })
    .map_err(|error| error.to_string())
}

/// What a session sink receives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionMsg {
    /// A decision is needed for this login. May precede the open reply.
    Prompted,
    /// Output text starting at stream offset `seq`.
    Data { seq: u64, data: String },
    Exit {
        code: Option<u32>,
        reason: ExitReason,
    },
}

/// Why a session ended, as `session.exit` reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExitReason {
    /// The shell ended and reported its exit code.
    Exit,
    /// The shell was killed by this signal (`TERM`, without `SIG`).
    Signal(String),
    /// No status: the connection dropped, or the daemon lost the session.
    Disconnected,
}

impl ExitReason {
    /// The reason for an end that only has a code: an exit when there is
    /// one, a lost connection when there is none.
    pub fn from_code(code: Option<u32>) -> Self {
        match code {
            Some(_) => ExitReason::Exit,
            None => ExitReason::Disconnected,
        }
    }

    /// From a `session.exit` payload. `reason` is optional (older daemons
    /// sent only the code), so a missing one falls back to [`Self::from_code`].
    pub fn from_payload(payload: &Value) -> Self {
        match payload["reason"].as_str() {
            Some("exit") => ExitReason::Exit,
            Some("signal") => {
                ExitReason::Signal(payload["signal"].as_str().unwrap_or_default().to_owned())
            }
            Some("disconnected") => ExitReason::Disconnected,
            _ => Self::from_code(payload["code"].as_u64().map(|code| code as u32)),
        }
    }

    /// `exit`, `signal` or `disconnected`, as the UI receives it.
    pub fn kind(&self) -> &'static str {
        match self {
            ExitReason::Exit => "exit",
            ExitReason::Signal(_) => "signal",
            ExitReason::Disconnected => "disconnected",
        }
    }

    pub fn signal(&self) -> Option<&str> {
        match self {
            ExitReason::Signal(name) => Some(name),
            _ => None,
        }
    }
}

/// How [`Link::connect_with`] introduces itself.
#[derive(Debug, Clone, Default)]
pub struct LinkOptions {
    /// Build version sent in `proto.hello`.
    pub app_version: Option<String>,
}

/// Receives a session's messages; returns `false` when its consumer is gone,
/// which drops the sink (the session keeps running in the daemon).
pub type SessionSink = Box<dyn FnMut(SessionMsg) -> bool + Send>;

#[derive(Debug, Clone)]
pub struct AskpassPrompt {
    pub id: u64,
    pub host: String,
    pub prompt: String,
    pub confirm: bool,
    /// `password`, `passphrase`, `keyboard_interactive` for the built-in
    /// engine's prompts; `None` for OpenSSH's.
    pub kind: Option<String>,
    pub echo: Option<bool>,
    /// A saved host's password or key passphrase: offer "Remember in vault".
    pub rememberable: bool,
    /// A saved answer exists but the vault is locked: offer to unlock it.
    pub vault_locked: bool,
}

/// The built-in engine needs a decision about a host key.
#[derive(Debug, Clone)]
pub struct HostKeyPrompt {
    pub id: u64,
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    /// `unknown` or `changed`.
    pub status: String,
    pub expected: Vec<String>,
}

/// A tunnel of the built-in engine changed state.
#[derive(Debug, Clone)]
pub struct TunnelStatus {
    pub id: String,
    /// `starting`, `running`, `reconnecting`, `stopped` or `failed`.
    pub state: String,
    pub bind_port: Option<u16>,
    pub error: Option<String>,
    /// Connections the running forward could not pass on, and the last reason.
    pub channel_errors: u64,
    pub last_channel_error: Option<String>,
}

impl TunnelStatus {
    /// Reads a `tunnel.status` payload or a `tunnel.list` row.
    pub fn from_payload(payload: &Value) -> TunnelStatus {
        TunnelStatus {
            id: payload["id"].as_str().unwrap_or_default().to_owned(),
            state: payload["state"].as_str().unwrap_or("failed").to_owned(),
            bind_port: payload["bind_port"]
                .as_u64()
                .and_then(|p| u16::try_from(p).ok()),
            error: payload["error"].as_str().map(str::to_owned),
            channel_errors: payload["channel_errors"].as_u64().unwrap_or(0),
            last_channel_error: payload["last_channel_error"].as_str().map(str::to_owned),
        }
    }
}

/// What `session.open` answered.
#[derive(Debug, Clone)]
pub struct OpenedSession {
    pub session_id: String,
    /// `russh` or `openssh`; `None` for a local shell or an older daemon.
    pub engine: Option<String>,
    pub engine_reason: Option<String>,
}

pub trait LinkHandler: Send + Sync + 'static {
    /// OpenSSH asked for a password, passphrase or confirmation.
    fn askpass_prompt(&self, prompt: AskpassPrompt);
    /// The connection to the daemon ended. Every sink has received
    /// `Exit { code: None }` (after [`Link::is_alive`] turned false).
    fn lost(&self) {}
    /// A connection to the daemon is up again after [`LinkHandler::lost`]
    /// (the same daemon, or a new one that knows nothing of the old one's
    /// tunnels and transfers). Sessions are re-attached by then.
    fn resumed(&self) {}
    /// Prompt `id` was answered, cancelled or timed out (by any client).
    fn askpass_resolved(&self, _id: u64) {}
    /// A client saved or deleted a host: refresh the host list.
    fn hosts_changed(&self) {}
    /// The built-in engine asks about a host key; answer with
    /// `hostkey.reply`.
    fn hostkey_prompt(&self, _prompt: HostKeyPrompt) {}
    /// Host key prompt `id` is over (answered, cancelled or timed out).
    fn hostkey_resolved(&self, _id: u64) {}
    /// A queued transfer left the queue and runs.
    fn transfer_started(&self, _transfer_id: &str) {}
    fn transfer_progress(&self, _transfer_id: &str, _bytes: u64, _total: Option<u64>) {}
    /// A transfer went on from an earlier try (`resumed`, from that many
    /// bytes) or began again from zero (`source_changed`, `part_missing`).
    fn transfer_note(&self, _transfer_id: &str, _note: &str, _resumed_from: Option<u64>) {}
    /// The SHA-256 check of a transfer (`transfer.done.verify`), sent before
    /// `transfer_done`.
    fn transfer_verify(&self, _transfer_id: &str, _verify: &Value) {}
    /// `status` is `completed`, `failed` or `cancelled`.
    fn transfer_done(&self, _transfer_id: &str, _status: &str, _error: Option<&str>) {}
    fn tunnel_status(&self, _status: TunnelStatus) {}
    /// The vault locked or unlocked (also by auto-lock).
    fn vault_changed(&self, _unlocked: bool) {}
    /// The sync state changed (`sync.state`); `status` is the same object
    /// `sync.status` returns.
    fn sync_state(&self, _status: Value) {}
}

type Reply = Result<Value, LinkError>;

struct Pending {
    reply: oneshot::Sender<Reply>,
    /// A sink to install, atomically with the reply, for the session named
    /// here or (when `None`) in the reply's `session_id`.
    install: Option<(Option<String>, SessionSink)>,
}

struct ActiveSink {
    request_id: String,
    send: SessionSink,
}

struct Inner {
    tx: mpsc::UnboundedSender<Value>,
    pending: Mutex<HashMap<String, Pending>>,
    sinks: Mutex<HashMap<String, ActiveSink>>,
    alive: Arc<AtomicBool>,
    askpass_endpoint: OnceLock<String>,
    handler: Arc<dyn LinkHandler>,
    daemon_version: OnceLock<Option<String>>,
    draining: AtomicBool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Inner {
    fn mark_lost(&self) {
        if !self.alive.swap(false, Ordering::SeqCst) {
            return;
        }
        // Dropping the senders fails every waiting request.
        lock(&self.pending).clear();
        let sinks: Vec<_> = lock(&self.sinks).drain().collect();
        for (_, mut sink) in sinks {
            (sink.send)(SessionMsg::Exit {
                code: None,
                reason: ExitReason::Disconnected,
            });
        }
        self.handler.lost();
    }

    fn route(&self, msg: Value) {
        if msg.get("kind").is_some() {
            if let Err(errors) = proto::validate_event(&msg) {
                eprintln!(
                    "easysshd link: dropping invalid event: {}",
                    errors.join("; ")
                );
                return;
            }
            self.route_event(&msg["kind"], &msg["payload"]);
            return;
        }
        let Some(id) = msg.get("id").and_then(Value::as_str) else {
            return;
        };
        let Some(pending) = lock(&self.pending).remove(id) else {
            return; // a `post`, or already failed
        };
        let result: Reply = match msg.get("ok") {
            Some(ok) => Ok(ok.clone()),
            None => {
                let e = &msg["error"];
                Err(err(
                    e["code"].as_str().unwrap_or("error"),
                    e["message"].as_str().unwrap_or("request failed"),
                ))
            }
        };
        // Install the sink before anything after the reply is routed.
        if let (Ok(ok), Some((sid, sink))) = (&result, pending.install) {
            let sid = sid.or_else(|| ok["session_id"].as_str().map(str::to_owned));
            if let Some(sid) = sid {
                lock(&self.sinks).insert(
                    sid,
                    ActiveSink {
                        request_id: id.to_owned(),
                        send: sink,
                    },
                );
            }
        }
        let _ = pending.reply.send(result);
    }

    fn route_event(&self, kind: &Value, payload: &Value) {
        match kind.as_str() {
            Some("session.prompted") => {
                let Some(id) = payload["request_id"].as_str() else {
                    return;
                };
                // Built-in SSH asks before session.open replies. OpenSSH
                // may ask after its child process has already started.
                if let Some((_, sink)) = lock(&self.pending)
                    .get_mut(id)
                    .and_then(|entry| entry.install.as_mut())
                {
                    sink(SessionMsg::Prompted);
                    return;
                }
                if let Some(sink) = lock(&self.sinks)
                    .values_mut()
                    .find(|entry| entry.request_id == id)
                {
                    (sink.send)(SessionMsg::Prompted);
                }
            }
            Some("session.output") => {
                let Some(sid) = payload["session_id"].as_str() else {
                    return;
                };
                let mut sinks = lock(&self.sinks);
                if let Some(sink) = sinks.get_mut(sid) {
                    let msg = SessionMsg::Data {
                        seq: payload["seq"].as_u64().unwrap_or(0),
                        data: payload["data"].as_str().unwrap_or_default().to_owned(),
                    };
                    if !(sink.send)(msg) {
                        sinks.remove(sid);
                    }
                }
            }
            Some("session.exit") => {
                let Some(sid) = payload["session_id"].as_str() else {
                    return;
                };
                if let Some(mut sink) = lock(&self.sinks).remove(sid) {
                    (sink.send)(SessionMsg::Exit {
                        code: payload["code"].as_u64().map(|c| c as u32),
                        reason: ExitReason::from_payload(payload),
                    });
                }
            }
            Some("askpass.prompt") => self.handler.askpass_prompt(AskpassPrompt {
                id: payload["id"].as_u64().unwrap_or(0),
                host: payload["host"].as_str().unwrap_or_default().to_owned(),
                prompt: payload["prompt"].as_str().unwrap_or_default().to_owned(),
                confirm: payload["confirm"].as_bool().unwrap_or(false),
                kind: payload["kind"].as_str().map(str::to_owned),
                echo: payload["echo"].as_bool(),
                rememberable: payload["rememberable"].as_bool().unwrap_or(false),
                vault_locked: payload["vault_locked"].as_bool().unwrap_or(false),
            }),
            Some("hostkey.prompt") => self.handler.hostkey_prompt(HostKeyPrompt {
                id: payload["id"].as_u64().unwrap_or(0),
                host: payload["host"].as_str().unwrap_or_default().to_owned(),
                port: payload["port"].as_u64().unwrap_or(22) as u16,
                algorithm: payload["algorithm"].as_str().unwrap_or_default().to_owned(),
                fingerprint: payload["fingerprint"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                status: payload["status"].as_str().unwrap_or("unknown").to_owned(),
                expected: payload["expected"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|i| i.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default(),
            }),
            Some("hostkey.resolved") => self
                .handler
                .hostkey_resolved(payload["id"].as_u64().unwrap_or(0)),
            Some("transfer.started") => self
                .handler
                .transfer_started(payload["transfer_id"].as_str().unwrap_or_default()),
            Some("transfer.progress") => {
                let id = payload["transfer_id"].as_str().unwrap_or_default();
                if let Some(note) = payload["note"].as_str() {
                    self.handler
                        .transfer_note(id, note, payload["resumed_from"].as_u64());
                }
                self.handler.transfer_progress(
                    id,
                    payload["bytes"].as_u64().unwrap_or(0),
                    payload["total"].as_u64(),
                )
            }
            Some("transfer.done") => {
                let id = payload["transfer_id"].as_str().unwrap_or_default();
                if let Some(verify) = payload.get("verify") {
                    self.handler.transfer_verify(id, verify);
                }
                self.handler.transfer_done(
                    id,
                    payload["status"].as_str().unwrap_or("failed"),
                    payload["error"].as_str(),
                )
            }
            Some("tunnel.status") => self
                .handler
                .tunnel_status(TunnelStatus::from_payload(payload)),
            Some("askpass.resolved") => self
                .handler
                .askpass_resolved(payload["id"].as_u64().unwrap_or(0)),
            Some("hosts.changed") => self.handler.hosts_changed(),
            Some("vault.changed") => self
                .handler
                .vault_changed(payload["unlocked"].as_bool().unwrap_or(false)),
            Some("sync.state") => self.handler.sync_state(payload.clone()),
            _ => {}
        }
    }
}

/// A live connection to the daemon. Cheap to clone.
#[derive(Clone)]
pub struct Link {
    inner: Arc<Inner>,
}

impl Link {
    /// Connect, say hello (checking the schema version) and learn the askpass
    /// endpoint. Must run inside a tokio runtime, which also hosts the
    /// connection's background tasks.
    pub async fn connect(
        runtime_dir: impl AsRef<Path>,
        handler: Arc<dyn LinkHandler>,
    ) -> Result<Link, LinkError> {
        Self::connect_with(runtime_dir, handler, LinkOptions::default()).await
    }

    /// [`Link::connect`] with an app version for the handshake.
    pub async fn connect_with(
        runtime_dir: impl AsRef<Path>,
        handler: Arc<dyn LinkHandler>,
        options: LinkOptions,
    ) -> Result<Link, LinkError> {
        let client = Client::connect(runtime_dir)
            .await
            .map_err(|e| err("connect_failed", e.to_string()))?;
        let (reader, writer) = client.into_split();
        let (tx, rx) = mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            tx,
            pending: Mutex::new(HashMap::new()),
            sinks: Mutex::new(HashMap::new()),
            alive: Arc::new(AtomicBool::new(true)),
            askpass_endpoint: OnceLock::new(),
            handler,
            daemon_version: OnceLock::new(),
            draining: AtomicBool::new(false),
        });
        tokio::spawn(read_loop(inner.clone(), reader));
        tokio::spawn(write_loop(inner.clone(), writer, rx));
        let link = Link { inner };
        let mut hello_params = json!({"schema_version": proto::SCHEMA_VERSION});
        if let Some(version) = &options.app_version {
            hello_params["app_version"] = json!(version);
        }
        let hello = link.request("proto.hello", hello_params).await?;
        if hello["schema_version"].as_u64() != Some(proto::SCHEMA_VERSION as u64) {
            return Err(err(
                "schema_mismatch",
                format!("the daemon speaks schema {}", hello["schema_version"]),
            ));
        }
        let _ = link
            .inner
            .daemon_version
            .set(hello["app_version"].as_str().map(str::to_owned));
        if hello["draining"].as_bool() == Some(true) {
            link.inner.draining.store(true, Ordering::SeqCst);
        }
        let endpoint = link.request("askpass.endpoint", json!({})).await?;
        let _ = link
            .inner
            .askpass_endpoint
            .set(endpoint["endpoint"].as_str().unwrap_or_default().to_owned());
        Ok(link)
    }

    pub fn is_alive(&self) -> bool {
        self.inner.alive.load(Ordering::SeqCst)
    }

    /// A flag that turns false when the connection ends, before any sink or
    /// handler hears of it. Lets a sink tell a lost connection from a session
    /// that really ended.
    pub fn alive_flag(&self) -> Arc<AtomicBool> {
        self.inner.alive.clone()
    }

    /// The daemon's build version, when it reported one.
    pub fn daemon_app_version(&self) -> Option<&str> {
        self.inner.daemon_version.get()?.as_deref()
    }

    /// True once the daemon is draining: it keeps its running sessions but
    /// refuses new ones, and exits when the last one ends.
    pub fn is_draining(&self) -> bool {
        self.inner.draining.load(Ordering::SeqCst)
    }

    /// `daemon.shutdown_when_idle`: returns how many sessions still run.
    pub async fn shutdown_when_idle(&self) -> Result<u64, LinkError> {
        let reply = self.request("daemon.shutdown_when_idle", json!({})).await?;
        self.inner.draining.store(true, Ordering::SeqCst);
        Ok(reply["running_sessions"].as_u64().unwrap_or(0))
    }

    /// `"<port> <token>"` for `ANIXOPS_SSH_ASKPASS`; a secret, for OpenSSH
    /// child processes only.
    pub fn askpass_endpoint(&self) -> &str {
        self.inner.askpass_endpoint.get().map_or("", String::as_str)
    }

    fn build(&self, kind: &str, payload: Value) -> Result<(String, Value), LinkError> {
        if !self.is_alive() {
            return Err(disconnected());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let command = json!({"id": id, "kind": kind, "payload": payload});
        proto::validate_command(&command)
            .map_err(|errors| err("invalid_command", errors.join("; ")))?;
        Ok((id, command))
    }

    async fn send_request(
        &self,
        kind: &str,
        payload: Value,
        install: Option<(Option<String>, SessionSink)>,
    ) -> Reply {
        let (id, command) = self.build(kind, payload)?;
        let (reply, receiver) = oneshot::channel();
        lock(&self.inner.pending).insert(id.clone(), Pending { reply, install });
        if self.inner.tx.send(command).is_err() {
            lock(&self.inner.pending).remove(&id);
            return Err(disconnected());
        }
        // A failed connection drops the sender.
        receiver.await.unwrap_or_else(|_| Err(disconnected()))
    }

    /// Send a command and wait for its reply.
    pub async fn request(&self, kind: &str, payload: Value) -> Reply {
        self.send_request(kind, payload, None).await
    }

    /// Queue a command without waiting for the reply (its outcome is ignored).
    /// Calls are delivered in order. For keystrokes and resizes.
    pub fn post(&self, kind: &str, payload: Value) -> Result<(), LinkError> {
        let (_, command) = self.build(kind, payload)?;
        self.inner.tx.send(command).map_err(|_| disconnected())
    }

    /// `session.open`; the sink receives the session's output from the start.
    pub async fn open_session(
        &self,
        host_id: Option<&str>,
        cols: u16,
        rows: u16,
        sink: SessionSink,
    ) -> Result<String, LinkError> {
        Ok(self
            .open_session_info(host_id, cols, rows, sink)
            .await?
            .session_id)
    }

    /// [`Link::open_session`] that also reports the engine the session runs on.
    pub async fn open_session_info(
        &self,
        host_id: Option<&str>,
        cols: u16,
        rows: u16,
        sink: SessionSink,
    ) -> Result<OpenedSession, LinkError> {
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut payload = json!({"host_id": host_id, "cols": cols, "rows": rows});
        // The agent of the user's current login, not the daemon's (Unix only).
        #[cfg(unix)]
        if let Some(sock) = std::env::var("SSH_AUTH_SOCK")
            .ok()
            .filter(|s| !s.is_empty())
        {
            payload["ssh_auth_sock"] = json!(sock);
        }
        let reply = self
            .send_request("session.open", payload, Some((None, sink)))
            .await
            .inspect_err(|e| {
                if e.code == "draining" {
                    self.inner.draining.store(true, Ordering::SeqCst);
                }
            })?;
        Ok(OpenedSession {
            session_id: reply["session_id"].as_str().unwrap_or_default().to_owned(),
            engine: reply["engine"].as_str().map(str::to_owned),
            engine_reason: reply["engine_reason"].as_str().map(str::to_owned),
        })
    }

    /// `hostkey.reply` with a decision (`reject`, `accept_once`,
    /// `accept_and_save` or `replace_and_save`).
    pub fn hostkey_reply(&self, id: u64, decision: &str) -> Result<(), LinkError> {
        self.post("hostkey.reply", json!({"id": id, "decision": decision}))
    }

    /// `session.attach`: the sink receives the buffered output from
    /// `from_seq` (everything, when `None`), then live output, replacing any
    /// sink this link already had for the session.
    pub async fn attach_session(
        &self,
        session_id: &str,
        from_seq: Option<u64>,
        sink: SessionSink,
    ) -> Result<proto::SessionAttachResult, LinkError> {
        let mut payload = json!({"session_id": session_id});
        if let Some(from) = from_seq {
            payload["from_seq"] = json!(from);
        }
        // Whatever the old sink was owed is superseded by the replay.
        lock(&self.inner.sinks).remove(session_id);
        let reply = self
            .send_request(
                "session.attach",
                payload,
                Some((Some(session_id.to_owned()), sink)),
            )
            .await?;
        serde_json::from_value(reply).map_err(|e| err("invalid_reply", e.to_string()))
    }

    pub async fn list_sessions(&self) -> Result<Vec<proto::SessionInfo>, LinkError> {
        let reply = self.request("session.list", json!({})).await?;
        serde_json::from_value::<proto::SessionListResult>(reply)
            .map(|r| r.sessions)
            .map_err(|e| err("invalid_reply", e.to_string()))
    }

    /// Stop receiving a session's events here; the session keeps running.
    pub fn detach_session(&self, session_id: &str) {
        lock(&self.inner.sinks).remove(session_id);
        let _ = self.post("session.detach", json!({"session_id": session_id}));
    }

    /// Kill and forget a session.
    pub fn close_session(&self, session_id: &str) {
        lock(&self.inner.sinks).remove(session_id);
        let _ = self.post("session.close", json!({"session_id": session_id}));
    }

    pub fn write_session(&self, session_id: &str, data: &str) -> Result<(), LinkError> {
        let mut rest = data;
        loop {
            let mut end = rest.len().min(WRITE_CHUNK);
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            let (chunk, tail) = rest.split_at(end);
            self.post(
                "session.write",
                json!({"session_id": session_id, "data": chunk}),
            )?;
            if tail.is_empty() {
                return Ok(());
            }
            rest = tail;
        }
    }

    pub fn resize_session(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), LinkError> {
        self.post(
            "session.resize",
            json!({"session_id": session_id, "cols": cols, "rows": rows}),
        )
    }

    /// `askpass.bind`: the OpenSSH process using askpass `context` connects
    /// to the saved host `host_id`, so the daemon may answer its password
    /// and passphrase prompts for that host from the vault. Queued ahead of
    /// anything sent later, so call it before starting the process.
    pub fn askpass_bind(&self, context: &str, host_id: &str) -> Result<(), LinkError> {
        self.post(
            "askpass.bind",
            json!({"context": context, "host_id": host_id}),
        )
    }

    /// `askpass.reply`; `None` cancels the prompt.
    pub fn askpass_reply(&self, id: u64, answer: Option<String>) -> Result<(), LinkError> {
        self.askpass_reply_with(id, answer, false)
    }

    /// `askpass.reply`; with `remember` the answer is also saved in the vault
    /// (only honoured for prompts the daemon marked `rememberable`).
    pub fn askpass_reply_with(
        &self,
        id: u64,
        answer: Option<String>,
        remember: bool,
    ) -> Result<(), LinkError> {
        self.post(
            "askpass.reply",
            json!({"id": id, "answer": answer, "remember": remember}),
        )
    }
}

async fn read_loop(inner: Arc<Inner>, mut reader: ChannelReader) {
    while let Ok(msg) = reader.recv().await {
        inner.route(msg);
    }
    inner.mark_lost();
}

async fn write_loop(
    inner: Arc<Inner>,
    mut writer: ChannelWriter,
    mut rx: mpsc::UnboundedReceiver<Value>,
) {
    while let Some(msg) = rx.recv().await {
        if writer.send(&msg).await.is_err() {
            break;
        }
    }
    inner.mark_lost();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_and_discard_use_the_same_valid_wire_shape() {
        let download = partial_transfer_params("host", false, "/dir/a", None).unwrap();
        assert_eq!(
            download,
            json!({ "host_id": "host", "direction": "download", "remote_path": "/dir/a" })
        );
        let selected = partial_transfer_params("host", false, "/dir/a", Some("copy")).unwrap();
        assert_eq!(selected["local_path"], "copy");
        let upload = partial_transfer_params("host", true, "/dir/", Some("src/数据.txt")).unwrap();
        assert_eq!(
            upload,
            json!({
                "host_id": "host", "direction": "upload",
                "remote_path": "/dir/数据.txt", "local_path": "src/数据.txt"
            })
        );
        let mut invalid = download.clone();
        invalid["local_path"] = Value::Null;
        for schema in ["TransferPartialParams", "TransferDiscardParams"] {
            assert!(proto::validate(schema, &invalid).is_err());
            proto::validate(schema, &download).unwrap();
            proto::validate(schema, &upload).unwrap();
            proto::validate(schema, &selected).unwrap();
        }
        assert!(partial_transfer_params("host", true, "/", None).is_err());
        assert!(partial_transfer_params("host", true, "/", Some("")).is_err());
    }

    #[test]
    fn login_questions_follow_only_the_open_that_asked_before_or_after_its_reply() {
        struct NoDialogs;
        impl LinkHandler for NoDialogs {
            fn askpass_prompt(&self, _: AskpassPrompt) {}
        }
        let link = Inner {
            tx: mpsc::unbounded_channel().0,
            pending: Mutex::default(),
            sinks: Mutex::default(),
            alive: Arc::new(AtomicBool::new(true)),
            askpass_endpoint: OnceLock::new(),
            handler: Arc::new(NoDialogs),
            daemon_version: OnceLock::new(),
            draining: AtomicBool::new(false),
        };
        let (sent, mut received) = mpsc::unbounded_channel();
        for id in ["a", "b"] {
            let notify = sent.clone();
            let sink: SessionSink = Box::new(move |msg| notify.send((id, msg)).is_ok());
            lock(&link.pending).insert(
                id.into(),
                Pending {
                    reply: oneshot::channel().0,
                    install: Some((None, sink)),
                },
            );
        }
        let prompt =
            |id| link.route(json!({"seq":1,"kind":"session.prompted","payload":{"request_id":id}}));
        prompt("b");
        assert_eq!(received.try_recv().unwrap(), ("b", SessionMsg::Prompted));
        link.route(json!({"id":"a","ok":{"session_id":"first"}}));
        link.route(json!({"id":"b","error":{"code":"cancelled","message":"cancelled"}}));
        prompt("b");
        prompt("a");
        assert_eq!(received.try_recv().unwrap(), ("a", SessionMsg::Prompted));
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn reads_why_a_session_ended() {
        let reason = |payload| ExitReason::from_payload(&payload);
        assert_eq!(
            reason(json!({"code": 0, "reason": "exit"})),
            ExitReason::Exit
        );
        let killed = reason(json!({"code": null, "reason": "signal", "signal": "HUP"}));
        assert_eq!(killed, ExitReason::Signal("HUP".into()));
        assert_eq!((killed.kind(), killed.signal()), ("signal", Some("HUP")));
        assert_eq!(
            reason(json!({"code": null, "reason": "disconnected"})).kind(),
            "disconnected"
        );
    }

    #[test]
    fn an_older_daemon_without_a_reason_is_read_from_the_code() {
        let reason = |payload| ExitReason::from_payload(&payload);
        assert_eq!(
            reason(json!({"session_id": "s", "code": 1})),
            ExitReason::Exit
        );
        assert_eq!(
            reason(json!({"session_id": "s", "code": null})),
            ExitReason::Disconnected
        );
    }
}
