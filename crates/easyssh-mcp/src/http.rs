//! Streamable HTTP on the loopback interface only.
//!
//! One endpoint, `/mcp`. Every request needs the bearer token. A request
//! whose `Origin` is present and not local is refused (DNS rebinding), as is
//! one whose `Host` is not a loopback name. Bodies and concurrency are
//! limited. Replies are plain JSON; the server never opens an event stream.

use crate::backend::Backend;
use crate::server::{Context, Server, MAX_BODY_BYTES};
use crate::token::constant_time_eq;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tokio::sync::{oneshot, Semaphore};

pub const PATH: &str = "/mcp";
pub const MAX_CONCURRENT: usize = 8;

struct App<B: Backend> {
    server: Arc<Server<B>>,
    token: String,
    permits: Semaphore,
}

/// A running listener. Dropping it (or calling [`Running::stop`]) stops it.
pub struct Running {
    pub addr: SocketAddr,
    shutdown: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl Running {
    pub async fn stop(mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        let _ = (&mut self.task).await;
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
    }
}

/// Listens on `127.0.0.1:port` (0 picks a free one).
pub async fn serve<B: Backend>(
    server: Arc<Server<B>>,
    port: u16,
    token: String,
) -> std::io::Result<Running> {
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let addr = listener.local_addr()?;
    let app = Arc::new(App {
        server,
        token,
        permits: Semaphore::new(MAX_CONCURRENT),
    });
    let router = Router::new().route(PATH, any(handle::<B>)).with_state(app);
    let (shutdown, stopped) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await;
    });
    Ok(Running {
        addr,
        shutdown: Some(shutdown),
        task,
    })
}

fn plain(status: StatusCode, message: &str) -> Response {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": {"code": -32600, "message": message}
    });
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

/// `127.0.0.1`, `localhost` or `[::1]`, with any port.
fn is_loopback_host(authority: &str) -> bool {
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority
            .rsplit_once(':')
            .map_or(authority, |(host, _)| host)
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1"
    )
}

fn is_local_origin(origin: &str) -> bool {
    let Some((scheme, rest)) = origin.split_once("://") else {
        return false;
    };
    matches!(scheme, "http" | "https") && is_loopback_host(rest.split('/').next().unwrap_or(""))
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then_some(token.trim())
}

fn text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get(name)?.to_str().ok().map(str::to_owned)
}

async fn handle<B: Backend>(State(app): State<Arc<App<B>>>, request: Request<Body>) -> Response {
    let (parts, body) = request.into_parts();
    let headers = &parts.headers;
    match headers.get(header::HOST).and_then(|h| h.to_str().ok()) {
        Some(host) if is_loopback_host(host) => {}
        _ => return plain(StatusCode::FORBIDDEN, "unexpected Host"),
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        if !origin.to_str().is_ok_and(is_local_origin) {
            return plain(StatusCode::FORBIDDEN, "origin not allowed");
        }
    }
    if !bearer(headers).is_some_and(|given| constant_time_eq(given, &app.token)) {
        let mut response = plain(StatusCode::UNAUTHORIZED, "a bearer token is required");
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return response;
    }
    let session = text(headers, "mcp-session-id");
    match parts.method {
        Method::POST => {}
        Method::DELETE => {
            let ended = session
                .as_deref()
                .is_some_and(|id| app.server.end_session(id));
            return if ended {
                StatusCode::NO_CONTENT
            } else {
                StatusCode::NOT_FOUND
            }
            .into_response();
        }
        _ => {
            let mut response = plain(StatusCode::METHOD_NOT_ALLOWED, "use POST");
            response
                .headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("POST, DELETE"));
            return response;
        }
    }
    let Ok(_permit) = app.permits.try_acquire() else {
        // Read the (bounded) body before answering: closing a connection
        // with unread bytes makes the kernel send a reset, and some clients
        // (macOS in particular) then see "connection reset" instead of 429.
        let _ = axum::body::to_bytes(body, MAX_BODY_BYTES).await;
        return plain(StatusCode::TOO_MANY_REQUESTS, "too many requests at once");
    };
    let bytes = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return plain(StatusCode::PAYLOAD_TOO_LARGE, "the request is too large"),
    };
    let ctx = Context {
        session_id: session,
        header_version: text(headers, "mcp-protocol-version"),
    };
    let reply = app.server.handle(&bytes, &ctx).await;
    let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::OK);
    let mut response = match reply.body {
        Some(body) => (
            status,
            [(header::CONTENT_TYPE, "application/json")],
            body.to_string(),
        )
            .into_response(),
        None => status.into_response(),
    };
    if let Some(id) = reply
        .session_id
        .and_then(|id| HeaderValue::from_str(&id).ok())
    {
        response.headers_mut().insert("mcp-session-id", id);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_hosts_and_origins_pass() {
        for ok in [
            "127.0.0.1:4000",
            "localhost",
            "LOCALHOST:1",
            "[::1]:80",
            "127.0.0.1",
        ] {
            assert!(is_loopback_host(ok), "{ok}");
        }
        for bad in [
            "evil.com",
            "127.0.0.1.evil.com:80",
            "10.0.0.1:80",
            "localhost.evil.com",
        ] {
            assert!(!is_loopback_host(bad), "{bad}");
        }
        assert!(is_local_origin("http://localhost:5173"));
        assert!(is_local_origin("http://127.0.0.1:1/"));
        assert!(!is_local_origin("https://evil.com"));
        assert!(!is_local_origin("null"));
        assert!(!is_local_origin("vscode-webview://x"));
    }
}
