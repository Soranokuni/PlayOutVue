use super::door::{Door, Permission};
use super::server::{start, Limits, Running, LIMITS};
use super::tools::{Action, Actions, Answer, Backend, Caller, Handler, ToolInfo};
use crate::secrets::OwnKey;
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

/// Answers when `gate` lets it.
struct Slow {
    gate: Semaphore,
    /// How much was written.
    written: AtomicUsize,
    inside: AtomicUsize,
    /// How many are being worked on now.
    now: Arc<()>,
}

impl Backend for Slow {
    fn call<'a>(&'a self, tool: &'static ToolInfo, _: Value, caller: &'a Caller) -> BoxFuture<'a, Result<Answer, String>> {
        Box::pin(async move {
            let _now = self.now.clone();
            self.inside.fetch_add(1, Ordering::SeqCst);
            let _open = self.gate.acquire().await;
            if tool.needs == Permission::Prepare {
                if caller.ended.is_cancelled() {
                    return Err("too late:\n".repeat(500));
                }
                self.written.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(json!({ "tool": tool.name, "client": caller.client }).into())
        })
    }
}

struct Bench {
    door: Arc<Door>,
    backend: Arc<Slow>,
    actions: Arc<Actions>,
    server: Option<Running>,
    port: u16,
    token: String,
}

impl Bench {
    fn new(gate: usize, limits: Limits) -> Self {
        let door = Arc::new(Door::new(OwnKey::in_memory()));
        let token = door.new_token(Permission::Prepare).unwrap();
        let backend = Arc::new(Slow { gate: Semaphore::new(gate), written: AtomicUsize::default(), inside: AtomicUsize::new(0), now: Arc::default() });
        let actions = Arc::<Actions>::default();
        let handler = Handler { backend: backend.clone(), actions: actions.clone() };
        let server = start(0, door.clone(), handler, limits).unwrap();
        Self { door, backend, actions, port: server.port, server: Some(server), token }
    }

    fn post(&self) -> reqwest::RequestBuilder {
        reqwest::Client::new()
            .post(format!("http://127.0.0.1:{}/mcp", self.port))
            .bearer_auth(&self.token)
            .header("accept", "application/json, text/event-stream")
            .header("user-agent", "claude-code/9.9 (test)")
    }

    async fn ask(&self, method: &str, params: Value) -> (u16, Value) {
        let answer = self.post().json(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params })).send().await.unwrap();
        let code = answer.status().as_u16();
        let text = answer.text().await.unwrap();
        (code, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    /// The answer does not matter, nor whether there is one.
    async fn ask_or_not(&self, tool: &str) {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": tool, "arguments": {} } });
        let _ = self.post().json(&call).send().await;
    }

    async fn has_ended(&self) -> bool {
        for _ in 0..200 {
            if Arc::strong_count(&self.backend.now) == 1 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        false
    }

    /// The work ends a moment before the operator sees it.
    async fn seen(&self, times: u32) -> Vec<Action> {
        for _ in 0..200 {
            if self.actions.all().first().is_some_and(|action| action.times == times) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        self.actions.all()
    }

    /// Writes `head` and nothing more. The status of the answer, or 0 when the connection just closed.
    fn raw(&self, head: &str) -> (u16, Duration) {
        let started = Instant::now();
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.write_all(head.replace("PORT", &self.port.to_string()).replace("TOKEN", &self.token).as_bytes()).unwrap();
        let mut answer = Vec::new();
        let mut part = [0u8; 1024];
        while let Ok(n @ 1..) = stream.read(&mut part) {
            answer.extend_from_slice(&part[..n]);
        }
        let status = String::from_utf8_lossy(&answer).split(' ').nth(1).and_then(|code| code.parse().ok()).unwrap_or(0);
        (status, started.elapsed())
    }
}

impl Drop for Bench {
    fn drop(&mut self) {
        self.backend.gate.close();
        if let Some(server) = self.server.take() {
            server.stop();
        }
    }
}

const QUICK: Limits = Limits {
    head: Duration::from_millis(300),
    body: Duration::from_millis(300),
    answer: Duration::from_millis(600),
    connection: Duration::from_millis(1000),
};

#[tokio::test(flavor = "multi_thread")]
async fn a_client_says_hello_sees_the_tools_and_uses_one() {
    let bench = Bench::new(9, LIMITS);
    let hello = json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } });
    let (code, answer) = bench.ask("initialize", hello).await;
    assert_eq!((code, &answer["result"]["serverInfo"]["name"]), (200, &json!("aether")), "{answer}");

    // Of a newer client, and what it says after the hello.
    let newer = json!({ "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } });
    let (code, answer) = bench.ask("initialize", newer).await;
    assert_eq!((code, &answer["result"]["protocolVersion"]), (200, &json!("2025-11-25")), "{answer}");
    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let answer = bench.post().json(&note).send().await.unwrap();
    assert_eq!((answer.status().as_u16(), answer.text().await.unwrap().as_str()), (202, ""));

    let (_, answer) = bench.ask("tools/list", json!({})).await;
    let tools = answer["result"]["tools"].as_array().unwrap_or_else(|| panic!("{answer}"));
    assert_eq!(tools[0]["name"], "get_status");
    assert_eq!((&tools[0]["inputSchema"]["additionalProperties"], &tools[0]["annotations"]["readOnlyHint"]), (&json!(false), &json!(true)));

    let (_, answer) = bench.ask("tools/call", json!({ "name": "get_status", "arguments": {} })).await;
    assert_eq!(answer["result"]["structuredContent"], json!({ "tool": "get_status", "client": "claude-code" }), "{answer}");
    let done = bench.actions.all();
    assert_eq!((done.len(), done[0].tool, done[0].client.as_str(), &done[0].error), (1, "get_status", "claude-code", &None));

    let (_, answer) = bench.ask("tools/call", json!({ "name": "caspar_send_command", "arguments": { "command": "CLEAR 1" } })).await;
    assert!(answer["error"].is_object(), "{answer}");
    assert_eq!(bench.actions.all().len(), 1);

    // Asking all day neither fills the list nor pushes anything out of it.
    for _ in 0..3 {
        bench.ask("tools/call", json!({ "name": "get_status" })).await;
    }
    let done = bench.actions.all();
    assert_eq!((done.len(), done[0].times), (1, 4));
}

#[test]
fn a_bad_request_is_refused_from_its_head_alone() {
    let bench = Bench::new(9, LIMITS);
    // A body is announced, and never comes: an answer means that nobody waited for it.
    let ask = |line: &str, host: &str, more: &str, length: u64| {
        let (code, took) = bench.raw(&format!("{line} HTTP/1.1\r\nHost: {host}\r\nContent-Length: {length}\r\n{more}\r\n"));
        assert!(took < Duration::from_secs(2), "{line} {host} {more}: {took:?}");
        code
    };
    let key = "Authorization: Bearer TOKEN\r\n";
    assert_eq!(ask("POST /mcp", "127.0.0.1:PORT", "", 100), 401);
    assert_eq!(ask("POST /mcp", "127.0.0.1:PORT", "Authorization: Bearer aether_no\r\n", 100), 401);
    assert_eq!(ask("POST /mcp", "evil.example:PORT", key, 100), 403);
    assert_eq!(ask("POST /mcp", "127.0.0.1:PORT", &format!("Origin: http://localhost:PORT\r\n{key}"), 100), 403);
    assert_eq!(ask("POST /mcp", "127.0.0.1:PORT", key, 15 * 1024 * 1024), 413);
    assert_eq!(ask("POST /elsewhere", "127.0.0.1:PORT", key, 100), 404);
    assert_eq!(ask("GET /mcp", "127.0.0.1:PORT", key, 0), 405);
    assert_eq!(ask("OPTIONS /mcp", "127.0.0.1:PORT", "Origin: https://evil.example\r\n", 0), 403);
    assert_eq!(bench.backend.inside.load(Ordering::SeqCst), 0);
}

#[test]
fn a_client_that_stops_talking_is_let_go() {
    let bench = Bench::new(9, QUICK);
    let (code, took) = bench.raw("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:PORT\r\nAuthor");
    assert!([0, 408].contains(&code) && took < Duration::from_secs(2), "{code} {took:?}");
    let (code, took) =
        bench.raw("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:PORT\r\nAuthorization: Bearer TOKEN\r\nContent-Length: 50\r\n\r\n{\"json");
    assert!(code == 408 && took < Duration::from_secs(2), "{code} {took:?}");
    // One that never says how much there will be, and does not stop.
    let mut stream = TcpStream::connect(("127.0.0.1", bench.port)).unwrap();
    let head = format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nTransfer-Encoding: chunked\r\n\r\n", bench.port, bench.token);
    stream.write_all(head.as_bytes()).unwrap();
    let chunk = [b"100000\r\n".as_slice(), &vec![b' '; 0x100000], b"\r\n"].concat();
    let sent = (0..40).take_while(|_| stream.write_all(&chunk).is_ok()).count();
    assert!(sent < 40, "{sent} MB were taken");
}

#[tokio::test(flavor = "multi_thread")]
async fn work_has_a_limit_in_number_and_in_time() {
    let bench = Bench::new(0, QUICK);
    let call = || bench.ask("tools/call", json!({ "name": "get_status", "arguments": {} }));
    let answers = futures_util::future::join_all((0..6).map(|_| call())).await;
    let mut codes: Vec<u16> = answers.into_iter().map(|(code, _)| code).collect();
    codes.sort_unstable();
    assert_eq!(codes, [429, 429, 504, 504, 504, 504]);
    assert!(bench.has_ended().await, "nobody works on for a client that was sent away");
    assert_eq!(bench.seen(4).await[0].times, 4, "and the operator sees that they asked");
    bench.backend.gate.add_permits(9);
    assert_eq!(call().await.0, 200, "and there is room again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_that_is_revoked_ends_what_is_under_way() {
    let bench = Bench::new(0, LIMITS);
    let started = Instant::now();
    let (answer, ()) = tokio::join!(bench.ask("tools/call", json!({ "name": "get_status", "arguments": {} })), async {
        while bench.backend.inside.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        bench.door.revoke().unwrap();
    });
    assert!(answer.0 == 401 && started.elapsed() < Duration::from_secs(3), "{answer:?}");
    assert!(bench.has_ended().await, "the work too, not only the answer");
    assert_eq!(bench.ask("tools/list", json!({})).await.0, 401);
}

/// Before the write nothing is saved. After it all of it is, and either way the operator sees it.
#[tokio::test(flavor = "multi_thread")]
async fn what_writes_is_done_whole_or_not_at_all_and_is_seen() {
    for (is_written, off) in [(false, false), (true, false), (false, true), (true, true)] {
        let mut bench = Bench::new(usize::from(is_written), LIMITS);
        let server = bench.server.take();
        let (_, server) = tokio::join!(bench.ask_or_not("create_graphic"), async {
            while bench.backend.inside.load(Ordering::SeqCst) == 0 || (is_written && bench.backend.written.load(Ordering::SeqCst) == 0) {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            if !off {
                bench.door.revoke().unwrap();
                return server;
            }
            tokio::task::spawn_blocking(|| server.unwrap().stop()).await.unwrap();
            None
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        bench.backend.gate.add_permits(1);
        assert!(bench.has_ended().await);
        let seen = bench.seen(1).await;
        assert_eq!((seen.len(), seen[0].tool, seen[0].error.is_none()), (1, "create_graphic", is_written), "{is_written} {off}");
        assert!(seen[0].error.as_ref().is_none_or(|why| why.len() < 400 && !why.contains('\n')), "{:?}", seen[0].error);
        assert_eq!(bench.backend.written.load(Ordering::SeqCst), usize::from(is_written));
        bench.server = server;
    }
}

/// Every tool that exists. None sends a command to CasparCG, touches the rundown, the logo, the
/// badge, a media file or a setting.
#[tokio::test(flavor = "multi_thread")]
async fn a_key_that_may_read_sees_only_what_reads() {
    let mut bench = Bench::new(9, LIMITS);
    let reads = ["get_status", "get_rundown", "list_graphics", "get_graphic", "render_preview", "list_templates", "get_brand_kit"];
    let writes = ["create_graphic", "update_graphic", "duplicate_graphic", "restore_version", "import_asset", "request_air", "request_off_air", "get_request"];
    let names = |answer: Value| -> Vec<String> {
        answer["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap().into()).collect()
    };
    assert_eq!(names(bench.ask("tools/list", json!({})).await.1), [&reads[..], &writes[..]].concat());
    bench.token = bench.door.new_token(Permission::Read).unwrap();
    assert_eq!(names(bench.ask("tools/list", json!({})).await.1), reads);
    for name in writes {
        let (_, answer) = bench.ask("tools/call", json!({ "name": name, "arguments": {} })).await;
        assert!(answer["error"].is_object(), "{answer}");
    }
    assert_eq!(bench.backend.inside.load(Ordering::SeqCst), 0);
}

#[test]
fn off_means_that_nothing_listens_and_nothing_stays_open() {
    let mut bench = Bench::new(9, LIMITS);
    let mut open = TcpStream::connect(("127.0.0.1", bench.port)).unwrap();
    open.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    bench.server.take().unwrap().stop();
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(matches!(open.read(&mut [0u8; 8]), Ok(0) | Err(_)) && started.elapsed() < Duration::from_secs(3));
    assert!(TcpStream::connect_timeout(&([127, 0, 0, 1], bench.port).into(), Duration::from_millis(500)).is_err());
    // The port is free again, and one that is taken is said to be.
    let taken = std::net::TcpListener::bind(("127.0.0.1", bench.port)).unwrap();
    let handler = Handler { backend: bench.backend.clone(), actions: bench.actions.clone() };
    assert!(start(taken.local_addr().unwrap().port(), bench.door.clone(), handler, LIMITS).is_err());
}

#[test]
fn a_connection_does_not_last_for_ever_however_busy_it_is() {
    let bench = Bench::new(9, QUICK);
    let mut stream = TcpStream::connect(("127.0.0.1", bench.port)).unwrap();
    let ask = format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\n", bench.port, bench.token);
    let body = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    let ask = format!(
        "{}Accept: application/json, text/event-stream\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        ask,
        body.len()
    );
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let started = Instant::now();
    let mut answers = 0;
    while started.elapsed() < Duration::from_secs(5) && stream.write_all(ask.as_bytes()).is_ok() {
        if !matches!(stream.read(&mut [0u8; 8192]), Ok(1..)) {
            break;
        }
        answers += 1;
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(answers > 3 && started.elapsed() < Duration::from_secs(3), "{answers} in {:?}", started.elapsed());
}

#[test]
fn seats_are_counted_and_come_back() {
    let bench = Bench::new(9, QUICK);
    let idle: Vec<_> = (0..40).map(|_| TcpStream::connect(("127.0.0.1", bench.port))).collect();
    std::thread::sleep(Duration::from_millis(700));
    let (code, _) = bench.raw("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:PORT\r\nContent-Length: 0\r\n\r\n");
    assert_eq!(code, 401, "the idle ones were let go");
    drop(idle);
}
