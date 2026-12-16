//! `anixops-ssh mcp`: the stdio entry point for AI clients that start a
//! command (Claude Desktop). It proxies newline-delimited JSON-RPC between
//! stdin/stdout and the running app; see `easyssh_mcp::proxy`.

use easyssh_mcp::{endpoint, proxy};
use std::io::{BufReader, Write};

/// Runs the proxy, and never returns, when started as `... mcp`. Returns
/// normally on ordinary app startup.
pub fn run_if_requested() {
    if std::env::args().nth(1).as_deref() != Some("mcp") {
        return;
    }
    let path = super::endpoint_path();
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let code = match proxy::run(BufReader::new(stdin.lock()), stdout.lock(), || {
        endpoint::read(&path)
    }) {
        Ok(()) => 0,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "anixops-ssh mcp: {error}");
            1
        }
    };
    std::process::exit(code);
}
