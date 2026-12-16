//! MCP server for AnixOps SSH.
//!
//! The app does not call any AI provider. It hosts an MCP server so the
//! user's own AI client (Claude Desktop, Claude Code, Cursor, VS Code) can look
//! at and act on SSH hosts and sessions, with the user's approval in the app.
//!
//! * [`server`]: JSON-RPC 2.0 and the protocol revisions 2025-11-25 and
//!   2026-07-28.
//! * [`tools`]: the tool list, JSON Schemas and argument checks.
//! * [`policy`]: the permission level and the approval gate.
//! * [`activity`]: the in-memory log of what clients did.
//! * [`scrub`]: removes secrets from everything a tool returns.
//! * [`backend`]: what the app provides (hosts, terminals, exec, files).
//! * [`http`]: Streamable HTTP on 127.0.0.1 with a bearer token.
//! * [`proxy`], [`endpoint`]: the stdio entry point and the file it reads.
//!
//! Nothing here opens a connection or a terminal itself.

#![forbid(unsafe_code)]

pub mod activity;
pub mod backend;
pub mod endpoint;
pub mod http;
#[cfg(any(test, feature = "testutil"))]
pub mod mock;
pub mod policy;
pub mod proxy;
pub mod scrub;
pub mod server;
pub mod status;
pub mod token;
pub mod tools;

pub use activity::{Activity, ActivityLog, Verdict};
pub use backend::{
    ApprovalDecision, ApprovalRequest, Backend, ExecResult, FileEntry, FileRead, HostInfo,
    SessionInfo, ToolError, ToolResult,
};
pub use policy::{Level, Policy};
pub use server::{Context, Reply, Server};
