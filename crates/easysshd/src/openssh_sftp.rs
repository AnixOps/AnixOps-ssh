//! File channels on an existing OpenSSH terminal. The service matches the
//! connection to the terminal before handing us its private control socket.
//! Both the subsystem and checksum commands are restricted to that socket.

use crate::monitor_ssh::socket_exists;
use easyssh_core::{Connection, OpenSsh, SshInvocation};
use easyssh_engine::files;
use easyssh_ssh::{parse_sha256, shell_quote, Error, Result, Sftp};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::time::timeout;

const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const HASH_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_REPLY: u64 = 16 * 1024;

struct Transport {
    connection: Connection,
    control: PathBuf,
    // The SFTP driver owns the pipes. Keep the child itself with the file
    // session so dropping it also stops a peer blocked on a read.
    child: Option<Child>,
}

impl Transport {
    fn new(connection: &Connection, control: &Path) -> Self {
        Self {
            connection: connection.clone(),
            control: control.to_owned(),
            child: None,
        }
    }
}

/// Build an unopened transport for a standalone verification.
pub(crate) fn transport(connection: &Connection, control: &Path) -> Box<dyn files::FileTransport> {
    Box::new(Transport::new(connection, control))
}

pub(crate) async fn open(
    connection: &Connection,
    control: &Path,
) -> Result<(Sftp, Box<dyn files::FileTransport>)> {
    let mut transport = Transport::new(connection, control);
    let (sftp, child) = subsystem(&transport, OPEN_TIMEOUT).await?;
    transport.child = Some(child);
    Ok((sftp, Box::new(transport)))
}

trait Control {
    fn command(&self, remote: Option<&str>) -> Result<Command>;
}

impl Control for Transport {
    fn command(&self, remote: Option<&str>) -> Result<Command> {
        if !socket_exists(&self.control) {
            return Err(Error::Channel(
                "the OpenSSH terminal is no longer connected".into(),
            ));
        }
        let invocation =
            SshInvocation::for_control_file(&OpenSsh, &self.connection, &self.control, remote)
                .map_err(|e| Error::Channel(e.to_string()))?;
        let mut command = Command::new(invocation.executable);
        command.args(invocation.args);
        Ok(command)
    }
}

async fn subsystem(control: &impl Control, deadline: Duration) -> Result<(Sftp, Child)> {
    let mut child = control
        .command(None)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let stdin = child.stdin.take().ok_or(Error::Disconnected)?;
    let stdout = child.stdout.take().ok_or(Error::Disconnected)?;
    let sftp = timeout(deadline, Sftp::over(tokio::io::join(stdout, stdin)))
        .await
        .map_err(|_| Error::Timeout("starting the OpenSSH SFTP subsystem".into()))??;
    Ok((sftp, child))
}

impl files::FileTransport for Transport {
    fn retain_idle(&self) -> bool {
        // The foreground master waits for every multiplexed client on exit.
        false
    }

    fn remote_sha256<'a>(&'a self, path: &'a str) -> files::HashFuture<'a> {
        Box::pin(async move {
            timeout(HASH_TIMEOUT, checksum(self, path))
                .await
                .map_err(|_| Error::Timeout("checking the remote file".into()))?
        })
    }
}

async fn reply(stream: impl AsyncRead + Unpin) -> Result<String> {
    let mut bytes = Vec::new();
    stream.take(MAX_REPLY + 1).read_to_end(&mut bytes).await?;
    if bytes.len() as u64 > MAX_REPLY {
        return Err(Error::Channel("OpenSSH checksum reply too large".into()));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn checksum(control: &impl Control, path: &str) -> Result<Option<String>> {
    let quoted = shell_quote(path);
    for tool in ["sha256sum", "shasum -a 256"] {
        let mut child = control
            .command(Some(&format!("{tool} -- {quoted}")))?
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let stdout = child.stdout.take().ok_or(Error::Disconnected)?;
        let stderr = child.stderr.take().ok_or(Error::Disconnected)?;
        // Drain both streams concurrently. An oversized reply aborts the
        // process without waiting for EOF or consuming unbounded memory.
        let (out, err) = tokio::try_join!(reply(stdout), reply(stderr))?;
        let status = child.wait().await?;
        match status.code() {
            Some(0) => {
                return parse_sha256(&out)
                    .map(Some)
                    .ok_or_else(|| Error::Channel(format!("unexpected answer from {tool}")))
            }
            Some(127) => continue,
            _ => {
                return Err(Error::Channel(format!(
                    "{tool} failed ({status}): {}",
                    err.trim()
                )))
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn missing_socket_fails_before_opening_any_process() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("absent");
        let target = Connection::alias("Test", "test");
        assert!(matches!(
            open(&target, &socket).await,
            Err(Error::Channel(_))
        ));
        assert!(matches!(
            transport(&target, &socket).remote_sha256("/file").await,
            Err(Error::Channel(_))
        ));
    }

    #[tokio::test]
    async fn reply_is_bounded() {
        let bytes = vec![b'a'; MAX_REPLY as usize + 1];
        assert!(matches!(
            reply(bytes.as_slice()).await,
            Err(Error::Channel(_))
        ));
    }

    #[cfg(unix)]
    mod unix {
        use super::*;

        // Only fixed local scripts run here. The remote command is inspected
        // as data and never passed to the shell.
        struct Script(&'static str);
        impl Control for Script {
            fn command(&self, remote: Option<&str>) -> Result<Command> {
                let mut command = Command::new("/bin/sh");
                command.args(["-c", self.0, "fixture", remote.unwrap_or_default()]);
                Ok(command)
            }
        }

        #[tokio::test]
        async fn a_blocked_subsystem_has_a_deadline() {
            assert!(matches!(
                subsystem(&Script("exec sleep 30"), Duration::from_millis(50)).await,
                Err(Error::Timeout(_))
            ));
        }

        #[tokio::test]
        async fn checksums_retry_only_a_missing_tool_and_keep_the_path_quoted() {
            let fallback = Script(
                r#"
                case "$1" in
                    "sha256sum -- '/a b'") exit 127 ;;
                    "shasum -a 256 -- '/a b'") printf '%064d  /a b\n' 0 ;;
                    *) exit 2 ;;
                esac
            "#,
            );
            assert_eq!(
                checksum(&fallback, "/a b").await.unwrap(),
                Some("0".repeat(64))
            );
            assert_eq!(checksum(&Script("exit 127"), "/file").await.unwrap(), None);
            for script in ["exit 255", "echo malformed", "exit 1"] {
                assert!(matches!(
                    checksum(&Script(script), "/file").await,
                    Err(Error::Channel(_))
                ));
            }
        }
    }
}
