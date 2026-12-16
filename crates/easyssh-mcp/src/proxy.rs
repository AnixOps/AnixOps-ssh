//! The stdio entry point: `anixops-ssh mcp`. It speaks newline-delimited
//! JSON-RPC on stdin and stdout and forwards each message to the running
//! app over the loopback HTTP endpoint, with the token from the endpoint
//! file. When the app is not running it answers with a JSON-RPC error that
//! says so. Written against std only, so it starts instantly and never
//! touches the GUI.

use crate::endpoint::Endpoint;
use crate::server::MAX_BODY_BYTES;
use serde_json::{json, Value};
use std::io::{BufRead, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// Long enough for an approval (2 minutes) and a command (5 minutes).
const REPLY_TIMEOUT: Duration = Duration::from_secs(480);
const MAX_REPLY_BYTES: usize = 8 * 1024 * 1024;

pub const NOT_RUNNING: &str =
    "AnixOps SSH is not running, or MCP is off. Open AnixOps SSH, turn on MCP in Settings, then try again.";

fn error_line(id: &Value, code: i64, message: &str) -> String {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}).to_string()
}

/// Reads lines from `input` until it ends and writes the replies to
/// `output`. `endpoint` is asked again for every message, because the app may
/// start, stop or change its token while the AI client keeps this process.
pub fn run<R: BufRead, W: Write>(
    input: R,
    mut output: W,
    endpoint: impl Fn() -> std::io::Result<Endpoint>,
) -> std::io::Result<()> {
    let mut session: Option<String> = None;
    let mut input = input;
    while let Some((raw, too_long)) = read_line(&mut input, MAX_BODY_BYTES)? {
        let line = String::from_utf8_lossy(&raw);
        let line = line.trim();
        if line.is_empty() && !too_long {
            continue;
        }
        let parsed: Option<Value> = if too_long {
            None
        } else {
            serde_json::from_str(line).ok()
        };
        // Only a request (it has an id) gets an answer, including a failure.
        let id = parsed.as_ref().and_then(|m| m.get("id")).cloned();
        let reply = if too_long {
            Err("the message is too large".to_owned())
        } else {
            match endpoint() {
                Ok(found) => forward(&found, line, &mut session),
                Err(_) => Err(NOT_RUNNING.to_owned()),
            }
        };
        match (reply, id) {
            (Ok(Some(body)), _) => writeln!(output, "{body}")?,
            (Ok(None), _) => {}
            (Err(message), Some(id)) => writeln!(output, "{}", error_line(&id, -32000, &message))?,
            (Err(_), None) => {}
        }
        output.flush()?;
    }
    Ok(())
}

/// One line, at most `max` bytes kept; the rest of a longer line is skipped
/// and reported as `too_long`. `None` at the end of the input.
fn read_line<R: BufRead>(input: &mut R, max: usize) -> std::io::Result<Option<(Vec<u8>, bool)>> {
    let mut line = Vec::new();
    let mut too_long = false;
    let mut any = false;
    loop {
        let buffer = input.fill_buf()?;
        if buffer.is_empty() {
            return Ok(any.then_some((line, too_long)));
        }
        any = true;
        let (used, done) = match buffer.iter().position(|b| *b == b'\n') {
            Some(at) => (at + 1, true),
            None => (buffer.len(), false),
        };
        if !too_long {
            if line.len() + used > max {
                too_long = true;
                line.clear();
            } else {
                line.extend_from_slice(&buffer[..used]);
            }
        }
        input.consume(used);
        if done {
            return Ok(Some((line, too_long)));
        }
    }
}

/// POSTs one message. `Ok(None)` for an accepted notification.
fn forward(
    endpoint: &Endpoint,
    body: &str,
    session: &mut Option<String>,
) -> Result<Option<String>, String> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, endpoint.port));
    let mut stream =
        TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(|_| NOT_RUNNING.to_owned())?;
    let _ = stream.set_read_timeout(Some(REPLY_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONNECT_TIMEOUT));
    let mut head = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n",
        endpoint.port,
        endpoint.token,
        body.len()
    );
    if let Some(id) = session.as_deref() {
        head.push_str(&format!("Mcp-Session-Id: {id}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(body.as_bytes()))
        .map_err(|_| NOT_RUNNING.to_owned())?;
    let mut raw = Vec::new();
    stream
        .take(MAX_REPLY_BYTES as u64)
        .read_to_end(&mut raw)
        .map_err(|error| format!("AnixOps SSH did not answer: {error}"))?;
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "AnixOps SSH sent an unreadable answer".to_owned())?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let payload = &raw[split + 4..];
    let mut lines = head.lines();
    let status: u16 = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "AnixOps SSH sent an unreadable answer".to_owned())?;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        match name.trim().to_ascii_lowercase().as_str() {
            "mcp-session-id" => *session = Some(value.trim().to_owned()),
            "transfer-encoding" => chunked = value.to_ascii_lowercase().contains("chunked"),
            _ => {}
        }
    }
    if status == 401 {
        return Err(
            "AnixOps SSH refused the token. Restart your AI client, or check Settings, MCP."
                .to_owned(),
        );
    }
    let payload = if chunked {
        dechunk(payload)
    } else {
        payload.to_vec()
    };
    if payload.iter().all(u8::is_ascii_whitespace) {
        return if (200..300).contains(&status) {
            Ok(None)
        } else {
            Err(format!("AnixOps SSH answered HTTP {status}"))
        };
    }
    // Keep the "one message per line" rule.
    match serde_json::from_slice::<Value>(&payload) {
        Ok(value) => Ok(Some(value.to_string())),
        Err(_) => Err(format!(
            "AnixOps SSH answered HTTP {status} with something unreadable"
        )),
    }
}

fn dechunk(mut data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(end) = data.windows(2).position(|w| w == b"\r\n") {
        let size = std::str::from_utf8(&data[..end])
            .ok()
            .and_then(|s| usize::from_str_radix(s.split(';').next().unwrap_or("").trim(), 16).ok());
        let Some(size) = size else { break };
        if size == 0 {
            break;
        }
        let start = end + 2;
        if data.len() < start + size {
            break;
        }
        out.extend_from_slice(&data[start..start + size]);
        data = data.get(start + size + 2..).unwrap_or(&[]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn without_the_app_a_request_gets_the_open_the_app_error_and_a_notification_nothing() {
        let input = "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/list\"}\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n\n";
        let mut out = Vec::new();
        run(Cursor::new(input), &mut out, || {
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        })
        .unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!(text.lines().count(), 1, "{text}");
        let reply: Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(reply["id"], 7);
        assert!(reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Open AnixOps SSH"));
    }

    #[test]
    fn a_closed_port_means_not_running() {
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let mut out = Vec::new();
        run(
            Cursor::new("{\"jsonrpc\":\"2.0\",\"id\":\"a\",\"method\":\"ping\"}\n"),
            &mut out,
            || {
                Ok(Endpoint {
                    port,
                    token: "t".into(),
                })
            },
        )
        .unwrap();
        assert!(String::from_utf8(out).unwrap().contains("not running"));
    }

    #[test]
    fn chunked_bodies_are_joined() {
        assert_eq!(
            dechunk(b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"),
            b"hello world"
        );
    }
}
