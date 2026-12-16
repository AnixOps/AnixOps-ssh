//! The link to `easysshd`, the background process that owns terminal sessions
//! so they survive a window reload or close.
//!
//! The daemon is this same executable started with the hidden `--easysshd`
//! flag. A supervisor (`easysshd::supervisor`) connects to a running daemon or
//! starts one detached, reconnects with backoff when the connection drops and
//! re-attaches live sessions, and hands over from a daemon of another build.
//! While there is no connection, hosts and new sessions use the in-process
//! paths, exactly as before the daemon existed.

use easysshd::daemon::{run_blocking, Options};
use easysshd::launch::spawn_detached;
use easysshd::link::{AskpassPrompt, HostKeyPrompt, Link, LinkHandler, TunnelStatus};
use easysshd::supervisor::{Backoff, Supervisor, SupervisorConfig};
use easysshd::DaemonConfig;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const FLAG: &str = "--easysshd";
/// Overrides the runtime directory (development and tests).
const ENV_RUNTIME_DIR: &str = "EASYSSHD_RUNTIME_DIR";
const START_TIMEOUT: Duration = Duration::from_secs(5);

fn runtime_dir() -> PathBuf {
    std::env::var_os(ENV_RUNTIME_DIR)
        .map(PathBuf::from)
        .unwrap_or_else(easysshd::default_runtime_dir)
}

/// Runs the daemon, and never returns, when started with `--easysshd`.
/// Returns normally on ordinary app startup.
pub fn run_if_requested() {
    if std::env::args().nth(1).as_deref() != Some(FLAG) {
        return;
    }
    let code = match DaemonConfig::for_current_user() {
        Ok(config) => match run_blocking(Options {
            runtime_dir: runtime_dir(),
            config,
            build_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
        }) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("easysshd: {error}");
                1
            }
        },
        Err(error) => {
            eprintln!("easysshd: {error}");
            1
        }
    };
    std::process::exit(code);
}

/// The supervised connection to the daemon, when it was set up.
#[derive(Default)]
pub struct DaemonState(Mutex<Option<Arc<Supervisor>>>);

impl DaemonState {
    pub fn supervisor(&self) -> Option<Arc<Supervisor>> {
        self.0.lock().ok()?.clone()
    }

    /// The live link, or `None` when there is no daemon connection right now
    /// (never connected, or reconnecting): callers use the in-process paths.
    pub fn link(&self) -> Option<Link> {
        self.supervisor()?.link()
    }

    fn set(&self, supervisor: Arc<Supervisor>) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = Some(supervisor);
        }
    }
}

struct Handler {
    app: AppHandle,
}

impl LinkHandler for Handler {
    fn askpass_prompt(&self, prompt: AskpassPrompt) {
        // Same event and shape as the in-process bridge (askpass.rs), plus
        // what the built-in engine adds: what is asked and whether to echo.
        let mut payload = serde_json::json!({
            "id": prompt.id,
            "host": prompt.host,
            "prompt": prompt.prompt,
            "confirm": prompt.confirm,
            "rememberable": prompt.rememberable,
            "vaultLocked": prompt.vault_locked,
        });
        if let Some(kind) = prompt.kind {
            payload["kind"] = serde_json::json!(kind);
        }
        if let Some(echo) = prompt.echo {
            payload["echo"] = serde_json::json!(echo);
        }
        let _ = self.app.emit("askpass", payload);
    }

    fn hostkey_prompt(&self, prompt: HostKeyPrompt) {
        let _ = self.app.emit(
            "hostkey",
            serde_json::json!({
                "id": prompt.id,
                "host": prompt.host,
                "port": prompt.port,
                "algorithm": prompt.algorithm,
                "fingerprint": prompt.fingerprint,
                "status": prompt.status,
                "expected": prompt.expected,
            }),
        );
    }

    fn hostkey_resolved(&self, id: u64) {
        let _ = self
            .app
            .emit("hostkey-resolved", serde_json::json!({ "id": id }));
    }

    fn transfer_started(&self, transfer_id: &str) {
        crate::files::remote_event(&self.app, transfer_id, crate::files::TransferEvent::Started);
    }

    fn transfer_progress(&self, transfer_id: &str, bytes: u64, total: Option<u64>) {
        crate::files::remote_event(
            &self.app,
            transfer_id,
            crate::files::TransferEvent::Progress { bytes, total },
        );
    }

    fn transfer_note(&self, transfer_id: &str, note: &str, resumed_from: Option<u64>) {
        crate::files::remote_event(
            &self.app,
            transfer_id,
            crate::files::TransferEvent::Note {
                note: note.to_owned(),
                resumed_from,
            },
        );
    }

    fn transfer_verify(&self, transfer_id: &str, verify: &serde_json::Value) {
        let text = |key: &str| verify[key].as_str().map(str::to_owned);
        crate::files::remote_event(
            &self.app,
            transfer_id,
            crate::files::TransferEvent::Verify {
                status: text("status").unwrap_or_else(|| "unavailable".to_owned()),
                files: verify["files"].as_u64().unwrap_or(0),
                skipped_verified: verify["skipped_verified"].as_u64().unwrap_or(0),
                unverified: verify["unverified"].as_u64().unwrap_or(0),
                path: text("path"),
                local_sha256: text("local_sha256"),
                remote_sha256: text("remote_sha256"),
                detail: text("detail"),
            },
        );
    }

    fn transfer_done(&self, transfer_id: &str, status: &str, error: Option<&str>) {
        let event = match status {
            "completed" => crate::files::TransferEvent::Done,
            "cancelled" => crate::files::TransferEvent::Cancelled,
            _ => crate::files::TransferEvent::Failed {
                message: error.unwrap_or("the transfer failed").to_owned(),
            },
        };
        crate::files::remote_event(&self.app, transfer_id, event);
    }

    fn tunnel_status(&self, status: TunnelStatus) {
        crate::tunnels::remote_status(&self.app, status);
    }

    fn askpass_resolved(&self, id: u64) {
        let _ = self
            .app
            .emit("askpass-resolved", serde_json::json!({ "id": id }));
    }

    fn hosts_changed(&self) {
        let _ = self.app.emit("hosts-changed", ());
    }

    fn vault_changed(&self, unlocked: bool) {
        let _ = self
            .app
            .emit("vault-changed", serde_json::json!({ "unlocked": unlocked }));
    }

    fn sync_state(&self, status: serde_json::Value) {
        let _ = self.app.emit("sync-state", status);
    }

    fn lost(&self) {
        eprintln!("EasySSH: lost the connection to easysshd; reconnecting");
    }

    fn resumed(&self) {
        // A restarted daemon has none of the old one's tunnels.
        crate::tunnels::resync_remote(&self.app);
    }
}

/// Connects to the daemon, starting it if needed. Blocks for at most a few
/// seconds; on failure logs why, keeps retrying in the background and leaves
/// the app on in-process sessions and hosts meanwhile.
pub fn start(app: &AppHandle) {
    use tauri::Manager;
    let config = SupervisorConfig {
        runtime_dir: runtime_dir(),
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        spawn: Arc::new(|| {
            let exe = std::env::current_exe()?;
            spawn_detached(&exe, &[OsString::from(FLAG)])
        }),
        start_wait: START_TIMEOUT,
        backoff: Backoff::default(),
    };
    let supervisor = Supervisor::new(config, Arc::new(Handler { app: app.clone() }));
    app.state::<DaemonState>().set(supervisor.clone());
    if let Err(reason) = tauri::async_runtime::block_on(supervisor.start()) {
        eprintln!("EasySSH: easysshd unavailable, running in-process until it is: {reason}");
    }
}

/// Tunnels use the daemon only on the built-in engine.
pub async fn russh_link(daemon: &DaemonState, host_id: &str) -> Option<Link> {
    let link = daemon.link()?;
    let answer = link
        .request("engine.resolve", serde_json::json!({ "host_id": host_id }))
        .await
        .ok()?;
    uses_russh(&answer).ok()?.then_some(link)
}

fn uses_russh(answer: &serde_json::Value) -> Result<bool, String> {
    match answer["engine"].as_str() {
        Some("russh") => Ok(true),
        Some("openssh") => Ok(false),
        _ => Err("invalid engine.resolve response".to_owned()),
    }
}

/// Files can use a structured SFTP session on either the built-in engine
/// or an existing OpenSSH control connection. Choose before doing any I/O
/// on a file. A failed file operation must never be replayed through the CLI.
pub async fn files_link(daemon: &DaemonState, host_id: &str) -> Result<Option<Link>, String> {
    let Some(link) = daemon.link() else {
        return Ok(None);
    };
    let structured =
        structured_files(|kind| link.request(kind, serde_json::json!({ "host_id": host_id })))
            .await?;
    Ok(structured.then_some(link))
}

async fn structured_files<F>(request: impl Fn(&'static str) -> F) -> Result<bool, String>
where
    F: std::future::Future<Output = Result<serde_json::Value, easysshd::link::LinkError>>,
{
    match request("files.resolve").await {
        Ok(answer) => answer["structured"]
            .as_bool()
            .ok_or_else(|| "invalid files.resolve response".to_owned()),
        // An older daemon still owns live sessions during an upgrade. Ask
        // that same daemon about the engine only for a missing method.
        Err(error) if error.code == "unknown_command" => {
            let answer = request("engine.resolve")
                .await
                .map_err(|error| error.message)?;
            uses_russh(&answer)
        }
        Err(error) => Err(error.message),
    }
}

/// Whether a tunnel error means "use the OpenSSH path instead".
pub fn use_openssh(error: &easysshd::link::LinkError) -> bool {
    matches!(
        error.code.as_str(),
        "unsupported" | "wrong_engine" | "unavailable" | "disconnected"
    )
}

/// `hostkey.reply`: the user's decision about a host key.
#[tauri::command]
pub fn hostkey_reply(
    daemon: tauri::State<'_, DaemonState>,
    id: u64,
    decision: String,
) -> Result<(), String> {
    if !matches!(
        decision.as_str(),
        "reject" | "accept_once" | "accept_and_save" | "replace_and_save"
    ) {
        return Err("unknown decision".to_owned());
    }
    let link = daemon.link().ok_or("the session daemon is not running")?;
    link.hostkey_reply(id, &decision)
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::structured_files;
    use easysshd::link::LinkError;
    use serde_json::json;
    use std::future::ready;

    fn error(code: &str) -> LinkError {
        LinkError {
            code: code.into(),
            message: format!("{code} from daemon"),
        }
    }

    #[tokio::test]
    async fn explicit_files_support_wins_without_a_second_probe() {
        for structured in [true, false] {
            let result = structured_files(|kind| {
                assert_eq!(kind, "files.resolve");
                ready(Ok(json!({ "structured": structured })))
            })
            .await;
            assert_eq!(result, Ok(structured));
        }
    }

    #[tokio::test]
    async fn only_an_old_daemon_needs_the_engine_probe() {
        for (engine, expected) in [("russh", true), ("openssh", false)] {
            let result = structured_files(|kind| {
                ready(match kind {
                    "files.resolve" => Err(error("unknown_command")),
                    "engine.resolve" => Ok(json!({ "engine": engine })),
                    _ => panic!("unexpected command {kind}"),
                })
            })
            .await;
            assert_eq!(result, Ok(expected));
        }
    }

    #[tokio::test]
    async fn resolution_errors_do_not_choose_the_cli() {
        for code in ["disconnected", "unavailable", "unsupported", "wrong_engine"] {
            let result = structured_files(|kind| {
                assert_eq!(kind, "files.resolve");
                ready(Err(error(code)))
            })
            .await;
            assert_eq!(result, Err(error(code).message));
        }
        assert!(structured_files(|_| ready(Ok(json!({})))).await.is_err());
        assert!(structured_files(|_| ready(Err(error("unknown_command"))))
            .await
            .is_err());
    }
}
