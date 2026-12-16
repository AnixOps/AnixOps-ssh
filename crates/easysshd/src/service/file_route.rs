//! Route at the daemon boundary. The transfer engine owns file operations,
//! the queue, cancellation and verification. It never selects or spawns SSH.
use super::{
    fail, lock, monitor_ssh, plan, proxy_needs_builtin, ssh_fail, ssh_shared, Daemon, Failure,
};
use crate::engine::{files::FileTransport, Engine};
use crate::openssh_sftp;
use easyssh_core::Connection;
use easyssh_ssh::Sftp;
use std::path::PathBuf;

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
        let controls: Vec<_> = lock(&self.sessions)
            .values()
            .filter(|session| session.host_id() == Some(host_id) && session.is_running())
            .filter_map(|session| session.master_for(&connection))
            .collect();
        // Never hold the session registry across filesystem or process I/O.
        let control = controls
            .into_iter()
            .find(|path| monitor_ssh::socket_exists(path))
            .ok_or_else(|| fail("wrong_engine", "no matching OpenSSH control master"))?;
        Ok(FileRoute::Master(Box::new(connection), control))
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
