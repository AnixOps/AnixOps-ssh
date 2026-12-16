//! The daemon provides structured SFTP over a shared SSH connection. The
//! standalone OpenSSH CLI uses one `sftp` per pane and one per transfer.

use crate::daemon::{self, DaemonState};
use crate::{askpass, hosts};
use easyssh_core::sftp::{self, RemoteFile, RemoteFileKind, SftpSession};
use easyssh_core::{OpenSsh, OpenSshError};
use serde::Serialize;
use serde_json::json;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, Manager, State};

struct RunningTransfer {
    /// None while the transfer waits in its host's queue.
    child: Mutex<Option<Child>>,
    cancelled: AtomicBool,
    gate: Arc<Gate>,
}

/// The transfer queue of one host for the OpenSSH backend: at most
/// [`easyssh_core::transfer::concurrent_transfers`] `sftp` processes run,
/// the others wait in the order they were started.
struct Gate {
    state: Mutex<GateState>,
    changed: Condvar,
    limit: usize,
}

#[derive(Default)]
struct GateState {
    running: usize,
    next: u64,
    waiting: VecDeque<u64>,
}

impl Gate {
    fn new(limit: usize) -> Self {
        Gate {
            state: Mutex::default(),
            changed: Condvar::new(),
            limit,
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, GateState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Takes a place in the queue.
    fn join(&self) -> u64 {
        let mut state = self.state();
        state.next += 1;
        let ticket = state.next;
        state.waiting.push_back(ticket);
        ticket
    }

    /// Runs now if it is `ticket`'s turn and there is room.
    fn try_enter(&self, ticket: u64) -> bool {
        let mut state = self.state();
        if state.running < self.limit && state.waiting.front() == Some(&ticket) {
            state.waiting.pop_front();
            state.running += 1;
            true
        } else {
            false
        }
    }

    /// Waits for the turn of `ticket`; false when `cancelled` came first.
    fn wait(&self, ticket: u64, cancelled: &AtomicBool) -> bool {
        let mut state = self.state();
        loop {
            if cancelled.load(Ordering::Relaxed) {
                state.waiting.retain(|t| *t != ticket);
                drop(state);
                self.changed.notify_all();
                return false;
            }
            if state.running < self.limit && state.waiting.front() == Some(&ticket) {
                state.waiting.pop_front();
                state.running += 1;
                return true;
            }
            state = self
                .changed
                .wait_timeout(state, Duration::from_millis(250))
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
    }

    fn leave(&self) {
        let mut state = self.state();
        state.running = state.running.saturating_sub(1);
        drop(state);
        self.changed.notify_all();
    }

    fn wake(&self) {
        self.changed.notify_all();
    }

    /// Gives up a place in the queue that never ran.
    fn cancel(&self, ticket: u64) {
        self.state().waiting.retain(|t| *t != ticket);
        self.changed.notify_all();
    }
}

/// A running slot of a [`Gate`], released when dropped, so an early return
/// between taking the slot and handing it to the transfer thread cannot
/// leak it.
struct Slot {
    gate: Arc<Gate>,
    held: bool,
}

impl Slot {
    fn new(gate: Arc<Gate>) -> Self {
        Slot { gate, held: true }
    }

    /// Hands the release over to whoever runs the transfer.
    fn keep(mut self) {
        self.held = false;
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        if self.held {
            self.gate.leave();
        }
    }
}

/// Stops a child that was started but will not be watched.
fn reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Transfers the daemon runs: where their events go.
#[derive(Default)]
struct RemoteTransfers {
    channels: HashMap<String, Channel<TransferEvent>>,
    /// Events that arrived before the transfer was registered.
    early: HashMap<String, Vec<TransferEvent>>,
}

#[derive(Default)]
pub struct Files {
    sessions: Mutex<HashMap<String, Arc<Mutex<SftpSession>>>>,
    transfers: Mutex<HashMap<String, Arc<RunningTransfer>>>,
    /// File sessions that live in the daemon.
    remote_sessions: Mutex<HashSet<String>>,
    gates: Mutex<HashMap<String, Arc<Gate>>>,
    remote_transfers: Mutex<RemoteTransfers>,
}

impl Files {
    fn gate(&self, host_id: &str) -> Arc<Gate> {
        let mut gates = self.gates.lock().unwrap_or_else(|p| p.into_inner());
        gates
            .entry(host_id.to_owned())
            .or_insert_with(|| Arc::new(Gate::new(easyssh_core::transfer::concurrent_transfers())))
            .clone()
    }

    fn is_remote(&self, id: &str) -> bool {
        self.remote_sessions
            .lock()
            .map(|sessions| sessions.contains(id))
            .unwrap_or(false)
    }
}

fn is_final(event: &TransferEvent) -> bool {
    !matches!(
        event,
        TransferEvent::Progress { .. }
            | TransferEvent::Started
            | TransferEvent::Note { .. }
            | TransferEvent::Verify { .. }
    )
}

/// Returns whether the transfer was already finished when it was registered.
fn replay_early(events: Vec<TransferEvent>, mut send: impl FnMut(TransferEvent)) -> bool {
    for event in events {
        let finished = is_final(&event);
        send(event);
        if finished {
            return true;
        }
    }
    false
}

/// Delivers a daemon transfer event to the pane that started it.
pub fn remote_event(app: &AppHandle, transfer_id: &str, event: TransferEvent) {
    let files = app.state::<Files>();
    let Ok(mut transfers) = files.remote_transfers.lock() else {
        return;
    };
    let target = transfers.channels.get(transfer_id).cloned();
    let Some(channel) = target else {
        // The start reply has not been handled yet.
        transfers
            .early
            .entry(transfer_id.to_owned())
            .or_default()
            .push(event);
        return;
    };
    let _ = channel.send(event.clone());
    if is_final(&event) {
        transfers.channels.remove(transfer_id);
    }
}

fn daemon_link(daemon: &DaemonState) -> Result<easysshd::link::Link, String> {
    daemon
        .link()
        .ok_or_else(|| "the connection to the session daemon was lost".to_owned())
}

/// The standalone client has no access to the app's proxy or resume journal.
/// Refuse before spawning a process or touching the destination.
fn check_cli(connection: &easyssh_core::Connection, resume: bool) -> Result<(), String> {
    if let Some(proxy) = &connection.proxy {
        return Err(OpenSshError::ProxyUnsupported(proxy.display()).to_string());
    }
    if resume {
        return Err("The standalone sftp client cannot resume transfers. Reconnect the terminal and try again.".to_owned());
    }
    Ok(())
}

/// `ls -l` style permissions from an SFTP entry.
fn mode_string(kind: RemoteFileKind, permissions: Option<u32>) -> String {
    let mut text = String::from(match kind {
        RemoteFileKind::Directory => 'd',
        RemoteFileKind::File => '-',
        RemoteFileKind::Symlink => 'l',
        RemoteFileKind::Other => '?',
    });
    let bits = permissions.unwrap_or(0);
    for (index, symbol) in "rwxrwxrwx".chars().enumerate() {
        let set = bits & (1 << (8 - index)) != 0;
        // Setuid, setgid and sticky replace the execute column, as in `ls -l`.
        let special = match index {
            2 => Some(('s', 'S', 0o4000)),
            5 => Some(('s', 'S', 0o2000)),
            8 => Some(('t', 'T', 0o1000)),
            _ => None,
        };
        text.push(match special {
            Some((on, off, bit)) if bits & bit != 0 => {
                if set {
                    on
                } else {
                    off
                }
            }
            _ if set => symbol,
            _ => '-',
        });
    }
    text
}

/// A daemon `SftpEntry` as the file pane lists it.
fn remote_file(entry: &serde_json::Value) -> RemoteFile {
    let kind = match entry["kind"].as_str() {
        Some("dir") => RemoteFileKind::Directory,
        Some("file") => RemoteFileKind::File,
        Some("symlink") => RemoteFileKind::Symlink,
        _ => RemoteFileKind::Other,
    };
    let modified = entry["modified"]
        .as_i64()
        .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0))
        .map(|time| {
            let local = time.with_timezone(&chrono::Local);
            if (chrono::Utc::now() - time).num_days().abs() < 180 {
                local.format("%b %e %H:%M").to_string()
            } else {
                local.format("%b %e  %Y").to_string()
            }
        })
        .unwrap_or_default();
    RemoteFile {
        name: entry["name"].as_str().unwrap_or_default().to_owned(),
        kind,
        size: entry["size"].as_u64().unwrap_or(0),
        modified,
        permissions: mode_string(kind, entry["permissions"].as_u64().map(|p| p as u32)),
        owner: entry["uid"].as_u64().map(|id| id.to_string()),
        group: entry["gid"].as_u64().map(|id| id.to_string()),
    }
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn next_id() -> String {
    NEXT_ID.fetch_add(1, Ordering::Relaxed).to_string()
}

fn lock_error<T>(_: T) -> String {
    "file state is unavailable".to_owned()
}

async fn blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| error.to_string())?
}

async fn on_session<T, F>(files: &Files, id: &str, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut SftpSession) -> Result<T, OpenSshError> + Send + 'static,
{
    let session = files
        .sessions
        .lock()
        .map_err(lock_error)?
        .get(id)
        .cloned()
        .ok_or("the file session has ended")?;
    blocking(move || {
        let mut session = session.lock().map_err(lock_error)?;
        task(&mut session).map_err(|error| error.to_string())
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFiles {
    id: String,
    home: String,
}

#[tauri::command]
pub async fn sftp_open(
    app: AppHandle,
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    host_id: String,
) -> Result<OpenedFiles, String> {
    if let Some(link) = daemon::files_link(&daemon, &host_id).await? {
        let answer = link
            .request("sftp.open", json!({ "host_id": host_id }))
            .await
            .map_err(|error| error.message)?;
        let id = answer["sftp_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("invalid sftp.open response")?
            .to_owned();
        let home = answer["home"].as_str().unwrap_or("/").to_owned();
        files
            .remote_sessions
            .lock()
            .map_err(lock_error)?
            .insert(id.clone());
        return Ok(OpenedFiles { id, home });
    }
    let connection = hosts::connection(&host_id)?;
    check_cli(&connection, false)?;
    let env = askpass::env_for(&app, &connection.name, Some(&connection.id))?;
    let session = blocking(move || {
        SftpSession::connect(&OpenSsh, &connection, &env).map_err(|error| error.to_string())
    })
    .await?;
    let id = next_id();
    let home = session.home().to_owned();
    files
        .sessions
        .lock()
        .map_err(lock_error)?
        .insert(id.clone(), Arc::new(Mutex::new(session)));
    Ok(OpenedFiles { id, home })
}

#[tauri::command]
pub async fn sftp_list(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
    path: String,
) -> Result<Vec<RemoteFile>, String> {
    if files.is_remote(&id) {
        let answer = daemon_link(&daemon)?
            .request("sftp.list", json!({ "sftp_id": id, "path": path }))
            .await
            .map_err(|error| error.message)?;
        return Ok(answer["entries"]
            .as_array()
            .map(|entries| entries.iter().map(remote_file).collect())
            .unwrap_or_default());
    }
    on_session(&files, &id, move |session| session.list(&path)).await
}

#[tauri::command]
pub async fn sftp_mkdir(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
    path: String,
) -> Result<(), String> {
    if files.is_remote(&id) {
        return daemon_link(&daemon)?
            .request("sftp.mkdir", json!({ "sftp_id": id, "path": path }))
            .await
            .map(|_| ())
            .map_err(|error| error.message);
    }
    on_session(&files, &id, move |session| session.mkdir(&path)).await
}

#[tauri::command]
pub async fn sftp_remove(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
    path: String,
    directory: bool,
) -> Result<(), String> {
    if files.is_remote(&id) {
        return daemon_link(&daemon)?
            .request(
                "sftp.remove",
                json!({ "sftp_id": id, "path": path, "directory": directory }),
            )
            .await
            .map(|_| ())
            .map_err(|error| error.message);
    }
    on_session(&files, &id, move |session| session.remove(&path, directory)).await
}

#[tauri::command]
pub async fn sftp_rename(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
    from: String,
    to: String,
) -> Result<(), String> {
    if files.is_remote(&id) {
        return daemon_link(&daemon)?
            .request(
                "sftp.rename",
                json!({ "sftp_id": id, "from": from, "to": to }),
            )
            .await
            .map(|_| ())
            .map_err(|error| error.message);
    }
    on_session(&files, &id, move |session| session.rename(&from, &to)).await
}

#[tauri::command]
pub async fn sftp_chmod(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
    path: String,
    mode: u32,
    recursive: bool,
) -> Result<(), String> {
    if files.is_remote(&id) {
        return daemon_link(&daemon)?
            .request(
                "sftp.chmod",
                json!({ "sftp_id": id, "path": path, "mode": mode, "recursive": recursive }),
            )
            .await
            .map(|_| ())
            .map_err(|error| error.message);
    }
    on_session(&files, &id, move |session| {
        session.chmod(&path, mode, recursive)
    })
    .await
}

#[tauri::command]
pub fn sftp_close(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
) -> Result<(), String> {
    if files
        .remote_sessions
        .lock()
        .map_err(lock_error)?
        .remove(&id)
    {
        if let Some(link) = daemon.link() {
            let _ = link.post("sftp.close", json!({ "sftp_id": id }));
        }
        return Ok(());
    }
    files.sessions.lock().map_err(lock_error)?.remove(&id);
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum TransferEvent {
    /// A queued transfer's turn has come.
    Started,
    Progress {
        bytes: u64,
        total: Option<u64>,
    },
    /// How the transfer went on from an earlier try: `resumed`, or
    /// `source_changed` / `part_missing` (it began again from zero).
    Note {
        note: String,
        #[serde(rename = "resumedFrom")]
        resumed_from: Option<u64>,
    },
    /// The SHA-256 check of the transfer, before its end.
    Verify {
        status: String,
        files: u64,
        #[serde(rename = "skippedVerified")]
        skipped_verified: u64,
        unverified: u64,
        path: Option<String>,
        #[serde(rename = "localSha256")]
        local_sha256: Option<String>,
        #[serde(rename = "remoteSha256")]
        remote_sha256: Option<String>,
        detail: Option<String>,
    },
    Done,
    Failed {
        message: String,
    },
    Cancelled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedTransfer {
    id: String,
    local: String,
    remote: String,
    /// Waits for others of the same host to finish first.
    queued: bool,
    /// The daemon can continue a failed try and check SHA-256.
    resumable: bool,
}

const CLI_VERIFY_DETAIL: &str = "the standalone sftp client cannot verify SHA-256";

/// Match the daemon's event order: the result of a requested check is
/// visible before the transfer is marked done, even if no check was possible.
fn cli_success(verify: bool, mut send: impl FnMut(TransferEvent)) {
    if verify {
        send(TransferEvent::Verify {
            status: "unavailable".to_owned(),
            files: 0,
            skipped_verified: 0,
            unverified: 0,
            path: None,
            local_sha256: None,
            remote_sha256: None,
            detail: Some(CLI_VERIFY_DETAIL.to_owned()),
        });
    }
    send(TransferEvent::Done);
}

// A Linux system without an XDG Downloads directory saves to the home
// directory. Never grant permission to write arbitrary files there: require
// the exact host, remote and local target to be in the daemon's journal.
fn recorded_home_target(path: &Path, home: Option<&Path>, reply: &serde_json::Value) -> bool {
    home.is_some_and(|dir| path.parent() == Some(dir))
        && reply["found"] == true
        && reply["local_path"].as_str().map(Path::new) == Some(path)
}

async fn resume_target(
    daemon: &DaemonState,
    host: &str,
    remote: &str,
    path: &Path,
) -> Result<bool, String> {
    if let Some(downloads) = dirs::download_dir() {
        return Ok(path.parent() == Some(downloads.as_path()));
    }
    let Some(link) = daemon.link() else {
        return Ok(false);
    };
    let local = path.to_str().ok_or("invalid download path")?;
    let params = easysshd::link::partial_transfer_params(host, false, remote, Some(local))?;
    let reply = link
        .request("transfer.partial", params)
        .await
        .map_err(|error| error.message)?;
    Ok(recorded_home_target(
        path,
        dirs::home_dir().as_deref(),
        &reply,
    ))
}

/// Uploads `local` into the remote directory `remote`, or downloads the
/// remote path `remote` into the user's Downloads folder (or, for a file
/// opened for editing, into `local` in the editor cache).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transfer_start(
    app: AppHandle,
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    host_id: String,
    upload: bool,
    remote: String,
    local: Option<String>,
    resume: Option<bool>,
    verify: Option<bool>,
    expected_remote: Option<String>,
    events: Channel<TransferEvent>,
) -> Result<StartedTransfer, String> {
    let resume = resume.unwrap_or(false);
    let verify = verify.unwrap_or(false);
    let (local, remote) = if upload {
        let local = PathBuf::from(local.ok_or("no local file was given")?);
        let name = local
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("the local file name is not valid UTF-8")?;
        let remote = sftp::join_remote(&remote, name);
        (local, remote)
    } else {
        let name = remote
            .rsplit('/')
            .find(|part| !part.is_empty())
            .ok_or("the remote path has no file name")?;
        // A file opened for editing goes to its own copy; anything else to Downloads.
        let target = match local {
            Some(path) => {
                let path = PathBuf::from(path);
                let resumed_here =
                    resume && resume_target(&daemon, &host_id, &remote, &path).await?;
                if !resumed_here && !crate::edit::owns(&app, &path) {
                    return Err("the download target is not allowed".to_owned());
                }
                path
            }
            None => unique_download_path(&safe_file_name(name))?,
        };
        (target, remote)
    };
    if let Some(link) = daemon::files_link(&daemon, &host_id).await? {
        // Joins the host's transfer queue in the daemon: a few transfers run
        // at once on shared file sessions, the rest wait their turn.
        let mut payload = json!({
            "host_id": host_id,
            "direction": if upload { "upload" } else { "download" },
            "local_path": local.to_string_lossy(),
            "remote_path": remote,
            "recursive": expected_remote.is_none(),
            "resume": resume,
            "verify": verify,
        });
        // Omit the optional field for ordinary jobs, including on older daemons.
        // A guarded save must be rejected if the daemon cannot check it.
        if let Some(expected) = expected_remote {
            payload["expected_remote"] = json!(expected);
        }
        let started = link
            .request("transfer.enqueue", payload)
            .await
            .map_err(|error| error.message)?;
        let id = started["transfer_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("invalid transfer.enqueue response")?
            .to_owned();
        let queued = started["queued"].as_bool().unwrap_or(false);
        let mut transfers = files.remote_transfers.lock().map_err(lock_error)?;
        // Drain early events before exposing the channel. Otherwise a
        // concurrent completion can overtake an earlier verification.
        let early = transfers.early.remove(&id).unwrap_or_default();
        let finished = replay_early(early, |event| {
            let _ = events.send(event);
        });
        if !finished {
            transfers.channels.insert(id.clone(), events);
        }
        return Ok(StartedTransfer {
            id,
            local: local.to_string_lossy().into_owned(),
            remote,
            queued,
            resumable: true,
        });
    }
    let connection = hosts::connection(&host_id)?;
    if expected_remote.is_some() {
        return Err("The shared connection closed. Reconnect before saving this edit.".to_owned());
    }
    check_cli(&connection, resume)?;
    let env = askpass::env_for(&app, &connection.name, Some(&connection.id))?;
    let gate = files.gate(&host_id);
    let id = next_id();
    let ticket = gate.join();
    // The first transfers start at once, the rest wait their turn: every
    // `sftp` process is a session on the host (OpenSSH's `MaxSessions`).
    let queued = !gate.try_enter(ticket);
    let mut first = None;
    let mut slot = None;
    if !queued {
        // From here the slot is released on any early return.
        let held = Slot::new(gate.clone());
        match sftp::spawn_transfer(&OpenSsh, &connection, upload, &local, &remote, &env) {
            Ok(child) => first = Some(child),
            Err(error) => return Err(error.to_string()),
        }
        slot = Some(held);
    }
    let transfer = Arc::new(RunningTransfer {
        child: Mutex::new(first),
        cancelled: AtomicBool::new(false),
        gate: gate.clone(),
    });
    match files.transfers.lock() {
        Ok(mut transfers) => {
            transfers.insert(id.clone(), transfer.clone());
        }
        Err(error) => {
            if let Some(child) = transfer
                .child
                .lock()
                .ok()
                .and_then(|mut c| c.take())
                .as_mut()
            {
                reap(child);
            }
            if queued {
                gate.cancel(ticket);
            }
            // `slot` drops here and gives the running place back.
            return Err(lock_error(error));
        }
    }
    if let Some(slot) = slot {
        slot.keep();
    }

    let local_path = local.clone();
    let remote_path = remote.clone();
    std::thread::spawn(move || {
        if queued {
            if !gate.wait(ticket, &transfer.cancelled) {
                // Cancelled in the queue: nothing was started.
                let _ = events.send(TransferEvent::Cancelled);
                return;
            }
            let _ = events.send(TransferEvent::Started);
            match sftp::spawn_transfer(
                &OpenSsh,
                &connection,
                upload,
                &local_path,
                &remote_path,
                &env,
            ) {
                Ok(child) => {
                    if let Ok(mut slot) = transfer.child.lock() {
                        *slot = Some(child);
                    }
                    // A cancel that came in between had no process to kill.
                    if transfer.cancelled.load(Ordering::Relaxed) {
                        if let Ok(mut slot) = transfer.child.lock() {
                            if let Some(child) = slot.as_mut() {
                                let _ = child.kill();
                            }
                        }
                    }
                }
                Err(error) => {
                    gate.leave();
                    let _ = events.send(TransferEvent::Failed {
                        message: error.to_string(),
                    });
                    return;
                }
            }
        }
        let errors = transfer
            .child
            .lock()
            .ok()
            .and_then(|mut slot| slot.as_mut().and_then(|child| child.stderr.take()))
            .map(|mut stderr| {
                std::thread::spawn(move || {
                    let mut text = String::new();
                    let _ = stderr.read_to_string(&mut text);
                    text
                })
            });
        let event = watch(&transfer, &local_path, upload, &events);
        gate.leave();
        let event = match event {
            Ok(()) => {
                cli_success(verify, |event| {
                    let _ = events.send(event);
                });
                return;
            }
            Err(_) if transfer.cancelled.load(Ordering::Relaxed) => {
                if !upload {
                    remove_partial(&local_path);
                }
                TransferEvent::Cancelled
            }
            Err(message) => {
                let detail = errors
                    .and_then(|reader| reader.join().ok())
                    .unwrap_or_default();
                let detail = detail.trim();
                TransferEvent::Failed {
                    message: if detail.is_empty() {
                        message
                    } else {
                        detail.to_owned()
                    },
                }
            }
        };
        let _ = events.send(event);
    });

    Ok(StartedTransfer {
        id,
        local: local.to_string_lossy().into_owned(),
        remote,
        queued,
        // The standalone client does not maintain a resume journal.
        resumable: false,
    })
}

/// Do partial files of an earlier try of this transfer exist? Reports
/// `{found, files, bytes, size, localPath}`. Only structured SFTP can resume.
#[tauri::command]
pub async fn transfer_partial(
    daemon: State<'_, DaemonState>,
    host_id: String,
    upload: bool,
    remote: String,
    local: Option<String>,
) -> Result<serde_json::Value, String> {
    let Some(link) = daemon::files_link(&daemon, &host_id).await? else {
        return Ok(json!({ "found": false }));
    };
    let params =
        easysshd::link::partial_transfer_params(&host_id, upload, &remote, local.as_deref())?;
    let answer = link
        .request("transfer.partial", params)
        .await
        .map_err(|error| error.message)?;
    let found = answer["found"]
        .as_bool()
        .ok_or("invalid transfer.partial response")?;
    if found && !upload && answer["local_path"].as_str().is_none_or(str::is_empty) {
        return Err("the previous download target is missing".to_owned());
    }
    Ok(json!({
        "found": found,
        "files": answer["files"].as_u64().unwrap_or(0),
        "bytes": answer["bytes"].as_u64().unwrap_or(0),
        "size": answer["size"].as_u64().unwrap_or(0),
        "localPath": answer["local_path"],
    }))
}

/// Removes the partial files of this transfer, here and on the server.
#[tauri::command]
pub async fn transfer_discard(
    daemon: State<'_, DaemonState>,
    host_id: String,
    upload: bool,
    remote: String,
    local: Option<String>,
) -> Result<(), String> {
    let Some(link) = daemon::files_link(&daemon, &host_id).await? else {
        return Err("The standalone sftp client cannot discard a partial transfer. Reconnect the terminal and try again.".to_owned());
    };
    // Discovery may search every copy. Never discard all of them when
    // the caller intended to restart or remove one download.
    if local.as_deref().is_none_or(str::is_empty) {
        return Err("no local path was given for this transfer".to_owned());
    }
    let params =
        easysshd::link::partial_transfer_params(&host_id, upload, &remote, local.as_deref())?;
    let answer = link
        .request("transfer.discard", params)
        .await
        .map_err(|error| error.message)?;
    answer["removed"]
        .as_u64()
        .ok_or("invalid transfer.discard response")?;
    Ok(())
}

/// Compares SHA-256 of a local file and the remote file `remote` (final
/// paths). Reports `{status, files, path?, local_sha256?, remote_sha256?,
/// detail?}`; `status` is `match`, `mismatch` or `unavailable`.
#[tauri::command]
pub async fn transfer_verify(
    daemon: State<'_, DaemonState>,
    host_id: String,
    local: String,
    remote: String,
) -> Result<serde_json::Value, String> {
    if Path::new(&local).is_dir() {
        return Err("only a single file can be checked".to_owned());
    }
    let Some(link) = daemon::files_link(&daemon, &host_id).await? else {
        return Ok(json!({
            "status": "unavailable",
            "files": 0,
            "detail": CLI_VERIFY_DETAIL,
        }));
    };
    link.request(
        "transfer.verify",
        json!({ "host_id": host_id, "local_path": local, "remote_path": remote }),
    )
    .await
    .map_err(|error| error.message)
}

/// Waits for the transfer, reporting the size of a download as it grows.
fn watch(
    transfer: &RunningTransfer,
    local: &Path,
    upload: bool,
    events: &Channel<TransferEvent>,
) -> Result<(), String> {
    let mut reported = None;
    loop {
        let status = match transfer.child.lock().map_err(lock_error)?.as_mut() {
            Some(child) => child.try_wait().map_err(|error| error.to_string())?,
            None => return Err("the transfer has no process".to_owned()),
        };
        if let Some(status) = status {
            return if status.success() {
                Ok(())
            } else {
                Err(format!("sftp exited with {status}"))
            };
        }
        if !upload {
            if let Ok(metadata) = std::fs::metadata(local) {
                let bytes = metadata.len();
                if metadata.is_file() && reported != Some(bytes) {
                    reported = Some(bytes);
                    let _ = events.send(TransferEvent::Progress { bytes, total: None });
                }
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

#[tauri::command]
pub fn transfer_cancel(
    files: State<'_, Files>,
    daemon: State<'_, DaemonState>,
    id: String,
) -> Result<(), String> {
    let remote = files
        .remote_transfers
        .lock()
        .map_err(lock_error)?
        .channels
        .contains_key(&id);
    if remote {
        if let Some(link) = daemon.link() {
            let _ = link.post("transfer.cancel", json!({ "transfer_id": id }));
        }
        return Ok(());
    }
    let transfer = files.transfers.lock().map_err(lock_error)?.remove(&id);
    if let Some(transfer) = transfer {
        transfer.cancelled.store(true, Ordering::Relaxed);
        if let Some(child) = transfer.child.lock().map_err(lock_error)?.as_mut() {
            let _ = child.kill();
        }
        // A transfer in the queue notices at once.
        transfer.gate.wake();
    }
    Ok(())
}

/// Removes what a cancelled download was writing. A file is removed; of a
/// folder only the file written last, the one cut off, so the files that
/// finished before the cancel stay.
fn remove_partial(path: &Path) {
    if path.is_dir() {
        if let Some(file) = newest_file(path) {
            let _ = std::fs::remove_file(file);
        }
    } else {
        let _ = std::fs::remove_file(path);
    }
}

/// The most recently modified regular file under `dir`, links not followed.
fn newest_file(dir: &Path) -> Option<PathBuf> {
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    let mut pending = vec![dir.to_owned()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_dir() {
                pending.push(entry.path());
            } else if metadata.is_file() {
                let modified = metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
                if newest.as_ref().is_none_or(|(time, _)| modified >= *time) {
                    newest = Some((modified, entry.path()));
                }
            }
        }
    }
    newest.map(|(_, path)| path)
}

/// Remote names come from the server, so they must not be able to point
/// outside the Downloads folder.
fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .collect();
    if matches!(cleaned.trim(), "" | "." | "..") {
        "download".to_owned()
    } else {
        cleaned
    }
}

/// Whether `candidate` is free: no file under it and no download of it under
/// way (its `.name.easyssh-part` is there). The engine also refuses a second
/// writer of one part, so a race between two picks is an error, not a mixed
/// file.
fn name_is_free(candidate: &Path) -> bool {
    let mut part = std::ffi::OsString::from(".");
    part.push(candidate.file_name().unwrap_or_default());
    part.push(".easyssh-part");
    !candidate.exists() && !candidate.with_file_name(part).exists()
}

fn unique_download_path(name: &str) -> Result<PathBuf, String> {
    let dir = dirs::download_dir()
        .or_else(dirs::home_dir)
        .ok_or("no Downloads folder was found")?;
    let candidate = dir.join(name);
    if name_is_free(&candidate) {
        return Ok(candidate);
    }
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(name);
    let extension = path.extension().and_then(|extension| extension.to_str());
    for number in 1..1000 {
        let file = match extension {
            Some(extension) => format!("{stem} ({number}).{extension}"),
            None => format!("{stem} ({number})"),
        };
        let candidate = dir.join(file);
        if name_is_free(&candidate) {
            return Ok(candidate);
        }
    }
    Err("too many files with the same name".to_owned())
}

#[cfg(test)]
mod tests {
    use super::{
        check_cli, cli_success, mode_string, name_is_free, newest_file, remote_file,
        remove_partial, replay_early, safe_file_name, Gate, RemoteFileKind, Slot, TransferEvent,
        CLI_VERIFY_DETAIL,
    };

    #[test]
    fn a_download_in_the_home_fallback_requires_its_own_journal_entry() {
        use super::recorded_home_target;
        use std::path::Path;
        let home = Some(Path::new("home"));
        let path = Path::new("home/copy");
        let found = serde_json::json!({"found": true, "local_path": "home/copy"});
        assert!(recorded_home_target(path, home, &found));
        assert!(!recorded_home_target(path, None, &found));
        assert!(!recorded_home_target(
            path,
            Some(Path::new("other")),
            &found
        ));
        assert!(!recorded_home_target(Path::new("home/other"), home, &found));
        assert!(!recorded_home_target(
            path,
            home,
            &serde_json::json!({"found": false})
        ));
        assert!(!recorded_home_target(
            path,
            home,
            &serde_json::json!({"found": true})
        ));
    }

    #[test]
    fn the_standalone_client_never_restarts_a_resume_or_bypasses_a_proxy() {
        let mut host = easyssh_core::Connection::alias("example", "example");
        assert!(check_cli(&host, false).is_ok());
        assert!(check_cli(&host, true).unwrap_err().contains("resume"));
        host.proxy = Some(easyssh_core::ProxySettings {
            kind: easyssh_core::ProxyKind::Socks5,
            host: "localhost".into(),
            port: 1080,
            username: None,
        });
        assert!(check_cli(&host, false).unwrap_err().contains("proxy"));
    }

    #[test]
    fn the_standalone_client_reports_an_unavailable_check_before_completion() {
        let mut events = Vec::new();
        cli_success(true, |event| {
            events.push(serde_json::to_value(event).unwrap())
        });
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["kind"], "verify");
        assert_eq!(events[0]["status"], "unavailable");
        assert_eq!(events[0]["files"], 0);
        assert_eq!(events[0]["detail"], CLI_VERIFY_DETAIL);
        assert_eq!(events[1]["kind"], "done");
        let mut unchecked = Vec::new();
        cli_success(false, |event| unchecked.push(event));
        assert!(matches!(unchecked.as_slice(), [TransferEvent::Done]));
    }

    #[test]
    fn early_events_reach_the_pane_in_order_even_when_already_finished() {
        let mut delivered = Vec::new();
        assert!(replay_early(
            vec![TransferEvent::Started, TransferEvent::Done],
            |event| delivered.push(event),
        ));
        assert!(matches!(
            delivered.as_slice(),
            [TransferEvent::Started, TransferEvent::Done]
        ));
        assert!(!replay_early(vec![TransferEvent::Started], |_| {}));
    }

    #[test]
    fn a_slot_is_released_on_early_return() {
        use std::sync::Arc;
        let gate = Arc::new(Gate::new(1));
        let attempt = |gate: &Arc<Gate>| -> Result<(), String> {
            let ticket = gate.join();
            assert!(gate.try_enter(ticket));
            let _slot = Slot::new(gate.clone());
            Err("the transfer map is unavailable".to_owned())
        };
        assert!(attempt(&gate).is_err());
        assert_eq!(gate.state().running, 0);
        // The place is free again for the next transfer.
        let ticket = gate.join();
        assert!(gate.try_enter(ticket));
        Slot::new(gate.clone()).keep();
        assert_eq!(gate.state().running, 1);
    }

    #[test]
    fn a_cancelled_ticket_does_not_block_the_queue() {
        let gate = Gate::new(1);
        let first = gate.join();
        let second = gate.join();
        gate.cancel(first);
        assert!(gate.try_enter(second));
    }

    #[cfg(unix)]
    #[test]
    fn reap_kills_and_waits_for_the_child() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        super::reap(&mut child);
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn a_name_with_a_download_under_way_is_not_free() {
        let dir = tempfile::tempdir().unwrap();
        let name = dir.path().join("a.iso");
        assert!(name_is_free(&name));
        std::fs::write(dir.path().join(".a.iso.easyssh-part"), b"half").unwrap();
        assert!(!name_is_free(&name));
        std::fs::remove_file(dir.path().join(".a.iso.easyssh-part")).unwrap();
        std::fs::write(&name, b"done").unwrap();
        assert!(!name_is_free(&name));
    }

    #[test]
    fn daemon_entries_look_like_ls_listings() {
        assert_eq!(
            mode_string(RemoteFileKind::Directory, Some(0o755)),
            "drwxr-xr-x"
        );
        assert_eq!(mode_string(RemoteFileKind::File, Some(0o640)), "-rw-r-----");
        assert_eq!(mode_string(RemoteFileKind::File, None), "----------");
        let file = remote_file(&serde_json::json!({
            "name": "a.txt", "kind": "file", "size": 12,
            "modified": 1_700_000_000, "permissions": 420
        }));
        assert_eq!(file.name, "a.txt");
        assert_eq!(file.kind, RemoteFileKind::File);
        assert_eq!(file.size, 12);
        assert_eq!(file.permissions, "-rw-r--r--");
        assert_eq!(
            mode_string(RemoteFileKind::File, Some(0o4755)),
            "-rwsr-xr-x"
        );
        assert_eq!(
            mode_string(RemoteFileKind::Directory, Some(0o1777)),
            "drwxrwxrwt"
        );
        let owned = remote_file(&serde_json::json!({
            "name": "b", "kind": "file", "size": 1, "modified": null,
            "permissions": 420, "uid": 1000, "gid": 100
        }));
        assert_eq!(owned.owner.as_deref(), Some("1000"));
        assert_eq!(owned.group.as_deref(), Some("100"));
        assert!(!file.modified.is_empty());
    }

    #[test]
    fn remote_names_cannot_escape_the_downloads_folder() {
        assert_eq!(safe_file_name("..\\..\\evil.exe"), ".._.._evil.exe");
        assert_eq!(safe_file_name(".."), "download");
        assert_eq!(safe_file_name("C:evil"), "C_evil");
        assert_eq!(safe_file_name("report 2026.pdf"), "report 2026.pdf");
    }

    #[test]
    fn a_cancelled_folder_download_keeps_the_files_that_finished() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("logs");
        std::fs::create_dir_all(root.join("old")).unwrap();
        std::fs::write(root.join("old/a.log"), "done").unwrap();
        std::fs::write(root.join("b.log"), "done").unwrap();
        let cut = root.join("old/c.log");
        std::fs::write(&cut, "cut o").unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(&cut)
            .unwrap()
            .set_modified(later)
            .unwrap();
        assert_eq!(newest_file(&root).as_deref(), Some(cut.as_path()));
        remove_partial(&root);
        assert!(!cut.exists());
        assert!(root.join("old/a.log").exists());
        assert!(root.join("b.log").exists());
        // A single file is removed.
        remove_partial(&root.join("b.log"));
        assert!(!root.join("b.log").exists());
    }
}
