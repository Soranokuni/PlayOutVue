//! The port. A thread of its own with a runtime of its own: whatever comes in here waits behind
//! its own work and never in front of a take.

use bytes::Bytes;
use http::{header, HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{combinators::BoxBody, BodyExt, Full, LengthLimitError, Limited};
use hyper::body::Incoming;
use hyper_util::rt::{TokioIo, TokioTimer};
use parking_lot::Mutex;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use super::door::Door;
use super::tools::{Caller, Handler};

/// A picture of the largest size as base64, and what goes with it.
const MAX_BODY: usize = 14 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 16;
/// Requests that are worked on at the same time. The others are told to come back.
const MAX_AT_ONCE: usize = 4;

#[derive(Clone, Copy)]
pub struct Limits {
    /// For the head of a request, and between two of them.
    pub head: Duration,
    pub body: Duration,
    pub answer: Duration,
    /// For a connection, whatever goes on in it: one that takes no answers would keep its seat.
    pub connection: Duration,
}

pub const LIMITS: Limits = Limits {
    head: Duration::from_secs(20),
    body: Duration::from_secs(20),
    answer: Duration::from_secs(60),
    connection: Duration::from_secs(600),
};

type Answer = Response<BoxBody<Bytes, Infallible>>;
type Service = StreamableHttpService<Handler, NeverSessionManager>;

pub struct Running {
    pub port: u16,
    stop: CancellationToken,
    thread: std::thread::JoinHandle<()>,
}

impl Running {
    /// Everything that is open closes, and the port is free when this returns. Blocks for a moment.
    pub fn stop(self) {
        self.stop.cancel();
        if self.thread.join().is_err() {
            log::error!("[MCP] The server had stopped by itself.");
        }
    }
}

pub fn start(port: u16, door: Arc<Door>, handler: Handler, limits: Limits) -> std::io::Result<Running> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", port))?;
    crate::proc_util::disinherit_socket(&listener);
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let stop = CancellationToken::new();
    let stopped = stop.clone();
    let server = Arc::new(Server {
        port,
        door,
        service: service(port, handler, stop.clone()),
        limits,
        at_once: Arc::new(Semaphore::new(MAX_AT_ONCE)),
        refused: Mutex::new((0, None)),
    });
    let thread = std::thread::Builder::new().name("mcp".into()).spawn(move || {
        runtime.block_on(listen(listener, server, stopped));
        // Ends what is still open.
        runtime.shutdown_timeout(Duration::from_millis(500));
    })?;
    Ok(Running { port, stop, thread })
}

/// No sessions: each request says who it is, and nothing is kept between two of them.
fn service(port: u16, handler: Handler, stop: CancellationToken) -> Service {
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts([format!("127.0.0.1:{port}"), format!("localhost:{port}")])
        .enforce_origin_validation()
        .with_max_request_body_bytes(MAX_BODY)
        .with_cancellation_token(stop);
    StreamableHttpService::new(move || Ok(handler.clone()), Arc::new(NeverSessionManager::default()), config)
}

struct Server {
    port: u16,
    door: Arc<Door>,
    service: Service,
    limits: Limits,
    at_once: Arc<Semaphore>,
    /// How many since the last line in the log, and when that was.
    refused: Mutex<(u32, Option<Instant>)>,
}

async fn listen(listener: std::net::TcpListener, server: Arc<Server>, stop: CancellationToken) {
    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(why) => return log::error!("[MCP] The port is of no use: {why}"),
    };
    let seats = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let stream = tokio::select! {
            () = stop.cancelled() => return,
            stream = listener.accept() => stream,
        };
        let stream = match stream {
            Ok((stream, _)) => stream,
            Err(why) => {
                server.note_refusal(why);
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        // Closed at once when all seats are taken.
        let Ok(seat) = seats.clone().try_acquire_owned() else { continue };
        crate::proc_util::disinherit_socket(&stream);
        let server = server.clone();
        tokio::spawn(async move {
            let _seat = seat;
            let limits = server.limits;
            let serve = hyper::service::service_fn(move |request| {
                let server = server.clone();
                async move { Ok::<_, Infallible>(server.answer(request).await) }
            });
            let connection = hyper::server::conn::http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(limits.head)
                .max_headers(64)
                .serve_connection(TokioIo::new(stream), serve);
            let mut connection = std::pin::pin!(connection);
            // An error in here is a client that went away or was too slow.
            if tokio::time::timeout(limits.connection, connection.as_mut()).await.is_err() {
                // What is under way may finish.
                connection.as_mut().graceful_shutdown();
                let _ = tokio::time::timeout(limits.answer, connection).await;
            }
        });
    }
}

impl Server {
    async fn answer(&self, request: Request<Incoming>) -> Answer {
        match self.check_and_answer(request).await {
            Ok(answer) => answer,
            Err(code) => {
                self.note_refusal(code);
                refusal(code)
            }
        }
    }

    /// One line a minute at most: whoever knocks all day does not fill the log.
    fn note_refusal(&self, why: impl std::fmt::Display) {
        let mut refused = self.refused.lock();
        refused.0 += 1;
        if refused.1.is_none_or(|last| last.elapsed() > Duration::from_secs(60)) {
            log::warn!("[MCP] Refused {} since the last time, now with: {why}", refused.0);
            *refused = (0, Some(Instant::now()));
        }
    }

    async fn check_and_answer(&self, request: Request<Incoming>) -> Result<Answer, StatusCode> {
        let mut pass = self.door.admit(request.headers(), self.port)?;
        if request.uri().path() != "/mcp" {
            return Err(StatusCode::NOT_FOUND);
        }
        if request.method() != Method::POST {
            return Err(StatusCode::METHOD_NOT_ALLOWED);
        }
        if declared_length(request.headers()).is_some_and(|length| length > MAX_BODY as u64) {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        if !self.door.has_room() {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let turn = self.at_once.clone().try_acquire_owned().map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;

        let caller = Caller { may: pass.may, client: client_name(request.headers()), ended: CancellationToken::new(), key: pass.key(), _turn: Arc::new(turn) };
        tokio::select! {
            biased;
            () = pass.is_revoked() => Err(StatusCode::UNAUTHORIZED),
            answer = self.work(request, caller) => answer,
        }
    }

    async fn work(&self, request: Request<Incoming>, caller: Caller) -> Result<Answer, StatusCode> {
        let (mut head, body) = request.into_parts();
        let body = tokio::time::timeout(self.limits.body, Limited::new(body, MAX_BODY).collect())
            .await
            .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
            .map_err(|why| if why.is::<LengthLimitError>() { StatusCode::PAYLOAD_TOO_LARGE } else { StatusCode::BAD_REQUEST })?
            .to_bytes();
        head.extensions.insert(caller);
        // The key goes no further than the door.
        head.headers.remove(header::AUTHORIZATION);
        tokio::time::timeout(self.limits.answer, self.service.handle(Request::from_parts(head, Full::new(body))))
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)
    }
}

fn declared_length(headers: &HeaderMap) -> Option<u64> {
    headers.get(header::CONTENT_LENGTH)?.to_str().ok()?.parse().ok()
}

/// What the client calls itself. Only a name for the operator: anybody with the key can say anything.
fn client_name(headers: &HeaderMap) -> String {
    let said = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).map(str::trim).filter(|name| !name.is_empty());
    let name = said("x-aether-client").or_else(|| said("user-agent").and_then(|agent| agent.split([' ', '/']).next()));
    name.unwrap_or("MCP").chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(40).collect()
}

/// The connection closes with it: the rest of a body that nobody reads is not waited for.
fn refusal(code: StatusCode) -> Answer {
    let mut answer = Response::new(Full::new(Bytes::from(code.canonical_reason().unwrap_or("Refused"))).boxed());
    *answer.status_mut() = code;
    let headers = answer.headers_mut();
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    let more = match code {
        StatusCode::UNAUTHORIZED => Some((header::WWW_AUTHENTICATE, "Bearer")),
        StatusCode::METHOD_NOT_ALLOWED => Some((header::ALLOW, "POST")),
        StatusCode::TOO_MANY_REQUESTS => Some((header::RETRY_AFTER, "1")),
        _ => None,
    };
    if let Some((name, value)) = more {
        headers.insert(name, HeaderValue::from_static(value));
    }
    answer
}
