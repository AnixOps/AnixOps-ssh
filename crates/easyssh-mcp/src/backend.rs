//! What the app provides to the MCP server. The protocol code never touches a
//! connection, a terminal or a file; it asks a [`Backend`], and tests answer
//! with a mock.

use serde::{Deserialize, Serialize};
use std::future::Future;

/// A failure the AI client is told about. The text is scrubbed and shown to
/// the model, so it never carries a secret or an internal path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolError(pub String);

impl ToolError {
    pub fn new(message: impl Into<String>) -> Self {
        ToolError(message.into())
    }
}

impl std::fmt::Display for ToolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub type ToolResult<T> = Result<T, ToolError>;

/// A saved host, without any secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HostInfo {
    pub id: String,
    pub name: String,
    pub group: Option<String>,
    pub tags: Vec<String>,
    /// `production`, `staging`, `testing`, `development` or none.
    pub environment: Option<String>,
}

impl HostInfo {
    pub fn is_production(&self) -> bool {
        self.environment.as_deref() == Some("production")
    }
}

/// An open terminal tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    pub host_id: String,
    pub host: String,
    pub title: String,
    pub connected: bool,
}

/// The result of a command on a separate exec channel. The backend may
/// return more than the caps; the server truncates.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecResult {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_code: Option<i64>,
    pub signal: Option<String>,
    pub timed_out: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileEntry {
    pub name: String,
    /// `file`, `dir`, `symlink` or `other`.
    pub kind: String,
    pub size: u64,
    pub modified: Option<i64>,
    pub permissions: String,
}

/// A file read with a byte limit: `data` holds at most `limit` bytes of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRead {
    pub size: u64,
    pub data: Vec<u8>,
}

/// What the user is asked to approve.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ApprovalRequest {
    /// The client's name from `clientInfo`; empty when it did not say.
    pub client: String,
    pub tool: String,
    pub host_id: Option<String>,
    pub host: String,
    pub production: bool,
    /// The exact command, text or path.
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalDecision {
    Deny,
    AllowOnce,
    /// Allow every action until the app restarts (never offered for
    /// production hosts).
    AllowRun,
}

pub trait Backend: Send + Sync + 'static {
    fn list_hosts(&self) -> impl Future<Output = ToolResult<Vec<HostInfo>>> + Send;
    fn list_sessions(&self) -> impl Future<Output = ToolResult<Vec<SessionInfo>>> + Send;
    fn read_terminal(
        &self,
        session_id: &str,
        max_lines: usize,
    ) -> impl Future<Output = ToolResult<String>> + Send;
    /// Opens a terminal tab and returns its session id.
    fn open_session(&self, host_id: &str) -> impl Future<Output = ToolResult<String>> + Send;
    fn run_command(
        &self,
        host_id: &str,
        command: &str,
        timeout_secs: u64,
    ) -> impl Future<Output = ToolResult<ExecResult>> + Send;
    fn send_input(
        &self,
        session_id: &str,
        data: &str,
    ) -> impl Future<Output = ToolResult<()>> + Send;
    fn list_files(
        &self,
        host_id: &str,
        path: &str,
    ) -> impl Future<Output = ToolResult<Vec<FileEntry>>> + Send;
    /// Reads at most `limit` bytes (and reports the full size).
    fn read_file(
        &self,
        host_id: &str,
        path: &str,
        limit: usize,
    ) -> impl Future<Output = ToolResult<FileRead>> + Send;
    /// Replaces the file atomically: a temporary file next to it, then a
    /// rename; the original stays whole when any step fails.
    fn write_file(
        &self,
        host_id: &str,
        path: &str,
        data: &[u8],
    ) -> impl Future<Output = ToolResult<()>> + Send;
    fn server_status(
        &self,
        host_id: &str,
    ) -> impl Future<Output = ToolResult<serde_json::Value>> + Send;
    /// Shows the approval dialog and waits for the answer. The server stops
    /// waiting after its timeout; a late answer is dropped by the app.
    fn request_approval(
        &self,
        request: ApprovalRequest,
    ) -> impl Future<Output = ApprovalDecision> + Send;
    /// A terminal tab was acted on by `client` (for the "operated by" dot).
    fn driven(&self, _session_id: &str, _client: &str) {}
}
