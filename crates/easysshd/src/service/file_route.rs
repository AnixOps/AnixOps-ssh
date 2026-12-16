//! Route at the daemon boundary. The transfer engine owns file operations,
//! the queue, cancellation and verification. It never selects or spawns SSH.
use super::{
    fail, lock, monitor_ssh, plan, proxy_needs_builtin, ssh_fail, ssh_shared, Daemon, Failure,
};
use crate::engine::{
    files::{FileTransport, SftpEntry},
    Engine,
};
use crate::openssh_sftp;
use easyssh_core::Connection;
use easyssh_ssh::Sftp;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use tokio::sync::{watch, Mutex as AsyncMutex};

pub(super) enum FileRoute {
    Builtin(Box<plan::RusshPlan>),
    Master(Box<Connection>, PathBuf),
}

impl Daemon {
    /// No connection attempts or prompts here. A capability probe is advisory.
    /// Select again before every operation that needs a new channel.
    pub(super) async fn file_route(&self, host_id: &str) -> Result<FileRoute, Failure> {
        let (connection, resolution) = self.resolution(host_id).await?;
        if let Some(plan) = resolution.plan {
            return Ok(FileRoute::Builtin(Box::new(plan)));
        }
        if let Some(proxy) = &connection.proxy {
            return Err(proxy_needs_builtin(proxy, &resolution.choice.reason));
        }
        let control = self
            .master_controls(host_id, &connection)
            .into_iter()
            .next()
            .ok_or_else(|| fail("wrong_engine", "no matching OpenSSH control master"))?;
        Ok(FileRoute::Master(Box::new(connection), control))
    }

    fn master_controls(&self, host_id: &str, connection: &Connection) -> Vec<PathBuf> {
        let controls: Vec<_> = lock(&self.sessions)
            .values()
            .filter(|session| session.host_id() == Some(host_id) && session.is_running())
            .filter_map(|session| session.master_for(connection))
            .collect();
        // Never hold the session registry across filesystem or process I/O.
        controls
            .into_iter()
            .filter(|path| monitor_ssh::socket_exists(path))
            .collect()
    }

    pub(super) async fn open_browser(&self, host_id: &str) -> Result<(String, String), Failure> {
        match self.file_route(host_id).await? {
            route @ FileRoute::Builtin(_) => {
                let (sftp, lease) = route.open(&self.engine).await?;
                self.engine
                    .files
                    .open_with(sftp, lease)
                    .await
                    .map_err(ssh_fail)
            }
            FileRoute::Master(connection, control) => {
                // The handle records how to reach the terminal, but never
                // keeps a multiplexed client alive between operations.
                let (sftp, _transport) = openssh_sftp::open(&connection, &control)
                    .await
                    .map_err(ssh_fail)?;
                let home = sftp.home().await.map_err(ssh_fail)?;
                let id = format!("master-{}", uuid::Uuid::new_v4().simple());
                let browser = MasterBrowser {
                    host: host_id.to_owned(),
                    connection: *connection,
                    binding: AsyncMutex::new(Binding {
                        control,
                        active: Weak::new(),
                    }),
                    closed: watch::channel(false).0,
                };
                lock(&self.master_browsers).insert(id.clone(), Arc::new(browser));
                Ok((id, home))
            }
        }
    }

    pub(super) async fn browser_entry(&self, id: &str) -> Result<Arc<SftpEntry>, Failure> {
        let browser = lock(&self.master_browsers).get(id).cloned();
        let Some(browser) = browser else {
            return self.sftp(id);
        };
        let mut binding = browser.binding.lock().await;
        browser.acquire(&mut binding).await
    }

    pub(super) async fn browser_list(&self, id: &str, path: &str) -> Result<Value, Failure> {
        let browser = lock(&self.master_browsers).get(id).cloned();
        let Some(browser) = browser else {
            return self.sftp(id)?.list(path).await.map_err(ssh_fail);
        };
        let mut binding = browser.binding.lock().await;
        if monitor_ssh::socket_exists(&binding.control) {
            let entry = browser.acquire(&mut binding).await?;
            drop(binding);
            return entry.list(path).await.map_err(ssh_fail);
        }
        // A refresh after reconnect may bind to exactly one equivalent
        // terminal. Never replay a failed operation or initiate a login.
        let current = self.resolve_host(&browser.host)?;
        if current.target != browser.connection.target
            || current.proxy_jump != browser.connection.proxy_jump
            || current.proxy.is_some()
        {
            return Err(fail("wrong_engine", "the OpenSSH target has changed"));
        }
        let controls = self.master_controls(&browser.host, &current);
        let [control] = controls.as_slice() else {
            return Err(fail(
                "wrong_engine",
                "need one matching OpenSSH terminal to refresh",
            ));
        };
        let entry = browser.open(control).await?;
        let result = entry.list(path).await.map_err(ssh_fail)?;
        binding.control = control.clone();
        binding.active = Arc::downgrade(&entry);
        Ok(result)
    }
}

struct Binding {
    control: PathBuf,
    // Simultaneous requests may share a channel. Only those requests own it.
    active: Weak<SftpEntry>,
}

pub(super) struct MasterBrowser {
    host: String,
    connection: Connection,
    binding: AsyncMutex<Binding>,
    closed: watch::Sender<bool>,
}

impl MasterBrowser {
    pub(super) fn close(&self) {
        self.closed.send_replace(true);
    }

    async fn acquire(&self, binding: &mut Binding) -> Result<Arc<SftpEntry>, Failure> {
        if *self.closed.borrow() {
            return Err(fail("unknown_sftp", "file session closed"));
        }
        if let Some(entry) = binding.active.upgrade() {
            return Ok(entry);
        }
        let entry = self.open(&binding.control).await?;
        binding.active = Arc::downgrade(&entry);
        Ok(entry)
    }

    async fn open(&self, control: &Path) -> Result<Arc<SftpEntry>, Failure> {
        while_open(&self.closed, async {
            let (sftp, transport) = openssh_sftp::open(&self.connection, control)
                .await
                .map_err(ssh_fail)?;
            Ok(Arc::new(SftpEntry::new(sftp, transport)))
        })
        .await
    }
}

// Cancelling a pending open drops the child (kill_on_drop). A request that
// has already acquired a channel owns it until the operation completes.
async fn while_open<T>(
    signal: &watch::Sender<bool>,
    open: impl std::future::Future<Output = Result<T, Failure>>,
) -> Result<T, Failure> {
    let mut closed = signal.subscribe();
    if *closed.borrow() {
        return Err(fail("unknown_sftp", "file session closed"));
    }
    tokio::select! {
        biased;
        _ = closed.changed() => Err(fail("unknown_sftp", "file session closed")),
        result = open => result,
    }
}

impl FileRoute {
    /// A host can be edited or reconnected. Share the journal by host id,
    /// but never lend idle file channels across different routes or masters.
    pub(super) fn pool_key(&self) -> String {
        match self {
            Self::Builtin(plan) => format!("builtin:{:?}", plan.key),
            Self::Master(_, control) => format!("openssh:{control:?}"),
        }
    }

    pub(super) async fn open(
        self,
        engine: &Engine,
    ) -> Result<(Sftp, Box<dyn FileTransport>), Failure> {
        match self {
            Self::Builtin(plan) => {
                let (channel, lease) = engine.open_sftp(&plan).await.map_err(ssh_shared)?;
                Ok((channel, Box::new(lease)))
            }
            Self::Master(connection, control) => openssh_sftp::open(&connection, &control)
                .await
                .map_err(ssh_fail),
        }
    }

    pub(super) async fn verifier(self, engine: &Engine) -> Result<Box<dyn FileTransport>, Failure> {
        match self {
            Self::Builtin(plan) => {
                let lease = engine.lease(&plan, None).await.map_err(ssh_shared)?;
                Ok(Box::new(lease))
            }
            Self::Master(connection, control) => Ok(openssh_sftp::transport(&connection, &control)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn closing_the_browser_drops_pending_and_late_opens() {
        let signal = watch::channel(false).0;
        let resource = Arc::new(());
        let pending = resource.clone();
        let (ready, started) = tokio::sync::oneshot::channel();
        let (outcome, ()) = tokio::join!(
            while_open(&signal, async move {
                ready.send(()).unwrap();
                std::future::pending::<()>().await;
                Ok(pending)
            }),
            async {
                started.await.unwrap();
                signal.send_replace(true);
            }
        );
        assert_eq!(outcome.unwrap_err().code, "unknown_sftp");
        let late = std::future::ready(Ok(resource.clone()));
        assert_eq!(
            while_open(&signal, late).await.unwrap_err().code,
            "unknown_sftp"
        );
        assert_eq!(Arc::strong_count(&resource), 1);
    }
}
