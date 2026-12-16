//! The loopback HTTP transport on an ephemeral port, with a raw TCP client.

use easyssh_mcp::mock::Mock;
use easyssh_mcp::{endpoint::Endpoint, http, proxy, ActivityLog, Level, Policy, Server};
use serde_json::{json, Value};
use std::io::Cursor;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Response {
    status: u16,
    headers: String,
    body: String,
}

async fn start() -> (http::Running, u16, Arc<Server<Mock>>) {
    let server = Arc::new(Server::new(
        Mock::default(),
        Arc::new(Policy::new(Level::AllowRun)),
        Arc::new(ActivityLog::default()),
        "1.0.0",
    ));
    let running = http::serve(server.clone(), 0, TOKEN.to_owned())
        .await
        .unwrap();
    let port = running.addr.port();
    (running, port, server)
}

async fn request(port: u16, method: &str, headers: &[(&str, &str)], body: &str) -> Response {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let mut head = format!(
        "{method} /mcp HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    if !headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("host"))
    {
        head.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    // An early rejection (401, 403) can close the socket before a second
    // write. Send these small test requests together so macOS does not
    // reset a connection with an unread body. Still require a complete reply.
    head.push_str(body);
    stream.write_all(head.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    Response {
        status: head.split_whitespace().nth(1).unwrap().parse().unwrap(),
        headers: head.to_ascii_lowercase(),
        body: body.to_owned(),
    }
}

fn auth() -> (&'static str, String) {
    ("Authorization", format!("Bearer {TOKEN}"))
}

async fn post(port: u16, extra: &[(&str, &str)], body: Value) -> Response {
    let (name, value) = auth();
    let mut headers = vec![(name, value.as_str()), ("Content-Type", "application/json")];
    headers.extend_from_slice(extra);
    request(port, "POST", &headers, &body.to_string()).await
}

#[tokio::test]
async fn the_token_is_required_and_exact() {
    let (running, port, _) = start().await;
    let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
    let none = request(port, "POST", &[], &ping.to_string()).await;
    assert_eq!(none.status, 401);
    assert!(none.headers.contains("www-authenticate: bearer"));
    let wrong = request(
        port,
        "POST",
        &[("Authorization", "Bearer nope")],
        &ping.to_string(),
    )
    .await;
    assert_eq!(wrong.status, 401);
    let basic = request(
        port,
        "POST",
        &[("Authorization", &format!("Basic {TOKEN}"))],
        &ping.to_string(),
    )
    .await;
    assert_eq!(basic.status, 401);
    let ok = post(port, &[], ping).await;
    assert_eq!(ok.status, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&ok.body).unwrap()["result"],
        json!({})
    );
    running.stop().await;
}

#[tokio::test]
async fn a_foreign_origin_or_host_is_rejected_even_with_the_token() {
    let (running, port, _) = start().await;
    let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
    let bad = post(port, &[("Origin", "https://evil.example")], ping.clone()).await;
    assert_eq!(bad.status, 403);
    let null = post(port, &[("Origin", "null")], ping.clone()).await;
    assert_eq!(null.status, 403);
    let local = post(port, &[("Origin", "http://localhost:5173")], ping.clone()).await;
    assert_eq!(local.status, 200);
    let rebinding = post(port, &[("Host", "attacker.example")], ping).await;
    assert_eq!(rebinding.status, 403);
    running.stop().await;
}

#[tokio::test]
async fn initialize_list_and_call_work_over_http() {
    let (running, port, server) = start().await;
    let init = post(
        port,
        &[],
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "Claude Code", "version": "2"}}}),
    )
    .await;
    assert_eq!(init.status, 200);
    let session = init
        .headers
        .lines()
        .find_map(|l| l.strip_prefix("mcp-session-id: "))
        .unwrap()
        .to_owned();
    let initialized = post(
        port,
        &[("Mcp-Session-Id", &session)],
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
    )
    .await;
    assert_eq!(initialized.status, 202);
    assert!(initialized.body.is_empty());

    let list = post(
        port,
        &[
            ("Mcp-Session-Id", &session),
            ("MCP-Protocol-Version", "2025-11-25"),
        ],
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
    )
    .await;
    let list: Value = serde_json::from_str(&list.body).unwrap();
    assert_eq!(list["result"]["tools"][0]["name"], "list_hosts");

    let call = post(
        port,
        &[("Mcp-Session-Id", &session)],
        json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "run_command", "arguments": {"host_id": "dev", "command": "echo hello"}}}),
    )
    .await;
    let call: Value = serde_json::from_str(&call.body).unwrap();
    assert!(call["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("hello"));
    assert_eq!(server.activity().list()[0].client, "Claude Code");

    let bad_version = post(
        port,
        &[("MCP-Protocol-Version", "1999-01-01")],
        json!({"jsonrpc": "2.0", "id": 4, "method": "ping"}),
    )
    .await;
    assert_eq!(bad_version.status, 400);

    let deleted = request(
        port,
        "DELETE",
        &[auth_pair(), ("Mcp-Session-Id", &session)],
        "",
    )
    .await;
    assert_eq!(deleted.status, 204);
    let again = request(
        port,
        "DELETE",
        &[auth_pair(), ("Mcp-Session-Id", &session)],
        "",
    )
    .await;
    assert_eq!(again.status, 404);
    let get = request(port, "GET", &[auth_pair()], "").await;
    assert_eq!(get.status, 405);
    running.stop().await;
}

fn auth_pair() -> (&'static str, &'static str) {
    // Leak-free enough for a test: a static string with the token.
    (
        "Authorization",
        Box::leak(format!("Bearer {TOKEN}").into_boxed_str()),
    )
}

#[tokio::test]
async fn the_2026_version_works_over_http_without_a_session() {
    let (running, port, _) = start().await;
    let reply = post(
        port,
        &[("MCP-Protocol-Version", "2026-07-28")],
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"_meta": {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {}}}}),
    )
    .await;
    assert!(!reply.headers.contains("mcp-session-id"));
    let body: Value = serde_json::from_str(&reply.body).unwrap();
    assert_eq!(body["result"]["resultType"], "complete");
    assert_eq!(body["result"]["cacheScope"], "public");
    running.stop().await;
}

#[tokio::test]
async fn bad_bodies_and_oversized_bodies_are_refused() {
    let (running, port, _) = start().await;
    let (name, value) = auth();
    let garbage = request(port, "POST", &[(name, &value)], "{nope").await;
    assert_eq!(garbage.status, 400);
    assert!(garbage.body.contains("-32700"));
    let big = " ".repeat(easyssh_mcp::server::MAX_BODY_BYTES + 10);
    let too_big = request(port, "POST", &[(name, &value)], &big).await;
    assert_eq!(too_big.status, 413);
    running.stop().await;
}

#[tokio::test]
async fn too_many_requests_at_once_get_429() {
    let (running, port, server) = start().await;
    server
        .backend()
        .set_answer(easyssh_mcp::mock::Answer::Never);
    server.policy().set_level(Level::Ask);
    // Each waits for an approval nobody gives; the ninth is turned away.
    let mut waiting = Vec::new();
    for i in 0..http::MAX_CONCURRENT {
        waiting.push(tokio::spawn(async move {
            post(
                port,
                &[],
                json!({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "run_command", "arguments": {"host_id": "dev", "command": "x"}}}),
            )
            .await
            .status
        }));
    }
    for _ in 0..100 {
        if server.backend().approvals.lock().unwrap().len() == http::MAX_CONCURRENT {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let extra = post(
        port,
        &[],
        json!({"jsonrpc": "2.0", "id": 99, "method": "ping"}),
    )
    .await;
    assert_eq!(extra.status, 429);
    for task in waiting {
        task.abort();
    }
    running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_stdio_proxy_relays_to_the_running_app() {
    let (running, port, server) = start().await;
    let input = [
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "clientInfo": {"name": "Claude Desktop"}}}),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "list_hosts", "arguments": {}}}),
    ]
    .iter()
    .map(Value::to_string)
    .collect::<Vec<_>>()
    .join("\n")
        + "\n";
    let output = tokio::task::spawn_blocking(move || {
        let mut out = Vec::new();
        proxy::run(Cursor::new(input), &mut out, || {
            Ok(Endpoint {
                port,
                token: TOKEN.to_owned(),
            })
        })
        .unwrap();
        String::from_utf8(out).unwrap()
    })
    .await
    .unwrap();
    let lines: Vec<Value> = output
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2, "the notification has no answer: {output}");
    assert_eq!(lines[0]["id"], 1);
    assert_eq!(lines[1]["id"], 2);
    // The session id from initialize was sent along, so the name is known.
    assert_eq!(server.activity().list()[0].client, "Claude Desktop");

    // A wrong token is told plainly.
    let output = tokio::task::spawn_blocking(move || {
        let mut out = Vec::new();
        proxy::run(
            Cursor::new("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\"}\n"),
            &mut out,
            || {
                Ok(Endpoint {
                    port,
                    token: "wrong".into(),
                })
            },
        )
        .unwrap();
        String::from_utf8(out).unwrap()
    })
    .await
    .unwrap();
    assert!(output.contains("refused the token"), "{output}");
    running.stop().await;
}

#[tokio::test]
async fn a_stopped_server_frees_the_port() {
    let (running, port, _) = start().await;
    running.stop().await;
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_err());
}
