use crate::graphics::StationLogo;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// The ports the Studio page knows, in the order it tries them.
const STUDIO_PORTS: [u16; 2] = [6258, 6259];

/// The port the server listens on, and its task, once it does. The lock is held while it starts, so that two
/// clicks on "Open CG Studio" start one server.
static STUDIO_SERVER: tokio::sync::Mutex<Option<(u16, tauri::async_runtime::JoinHandle<()>)>> = tokio::sync::Mutex::const_new(None);

/// Upper bound for a request body. Presets embed SVG logos as data URIs, so
/// allow a few MB, but never let a slow-drip client grow the buffer unbounded.
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

/// Concurrent connections the studio bridge will service (audit T2-21).
const MAX_CONCURRENT_CONNECTIONS: usize = 32;

/// Per-launch random bearer token. Every mutating route (`POST /api/*`)
/// requires `Authorization: Bearer <token>`. The token is handed to the
/// Studio page through the URL that `open_cg_studio_in_browser` opens; no
/// other origin can learn it, so a hostile web page on the operator's
/// machine cannot drive the deploy pipeline (audit T0-1).
pub fn studio_bridge_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        let bytes: [u8; 32] = rand::random();
        bytes.iter().map(|b| format!("{:02x}", b)).collect()
    })
}

/// Constant-time-ish comparison of a presented bearer credential against the
/// launch token. Length mismatch short-circuits, which leaks nothing useful
/// because the token length is public.
pub fn is_authorized_bearer(authorization_header: Option<&str>, expected: &str) -> bool {
    let Some(raw) = authorization_header else { return false };
    let raw = raw.trim();
    let Some(presented) = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
    else {
        return false;
    };
    let presented = presented.trim();
    if presented.len() != expected.len() || presented.is_empty() {
        return false;
    }
    presented
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// Escape a serialised JSON document so it can be embedded verbatim inside an
/// HTML `<script>` block. serde_json never escapes `<`, `>` or `&`, so a string
/// value containing `</script>` would otherwise terminate the block and inject
/// markup/JS into the on-air CG template. `\u2028`/`\u2029` are legal in JSON
/// strings but were historically line terminators in JS.
pub fn escape_json_for_script_embed(json: &str) -> String {
    let mut out = String::with_capacity(json.len() + 16);
    for ch in json.chars() {
        match ch {
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            other => out.push(other),
        }
    }
    out
}

/// Start the Studio server, unless it already runs. It starts when the Studio is opened, not with
/// Aether, and stays until Aether closes or the module is turned off, because the Studio is a page of the browser and Aether
/// cannot tell when it closes. With the module off it does not start at all.
pub async fn ensure_studio_server<R: Runtime>(app: &AppHandle<R>) -> Result<u16, String> {
    let mut running = STUDIO_SERVER.lock().await;
    // Under the lock, so that it cannot start again behind `stop_if_turned_off`.
    if !crate::runtime_settings::get_modules(app).studio {
        return Err("CG Studio is off. Turn it on in Settings, Performance.".to_string());
    }
    if let Some((port, _)) = &*running {
        return Ok(*port);
    }
    let (listener, port) = bind_first_free(&STUDIO_PORTS).await?;
    *running = Some((port, serve(app.clone(), listener, port)));
    Ok(port)
}

/// Give the port back when the module was turned off. Looks at the setting under the lock, so that
/// a save that finishes late cannot stop a server that was turned on again.
pub async fn stop_if_turned_off<R: Runtime>(app: &AppHandle<R>) {
    let mut running = STUDIO_SERVER.lock().await;
    if crate::runtime_settings::get_modules(app).studio {
        return;
    }
    if let Some((port, server)) = running.take() {
        server.abort();
        log::info!("[StudioServer] Stopped listening on port {}", port);
    }
}

async fn bind_first_free(ports: &[u16]) -> Result<(TcpListener, u16), String> {
    let mut last_error = String::new();
    for &port in ports {
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => return Ok((listener, port)),
            Err(e) => last_error = e.to_string(),
        }
    }
    log::warn!("[StudioServer] No free port in {:?}: {}", ports, last_error);
    Err(format!(
        "CG Studio needs port {}, and other programs use them. Close them and try again. ({})",
        ports.iter().map(u16::to_string).collect::<Vec<_>>().join(" or "),
        last_error
    ))
}

fn serve<R: Runtime>(app: AppHandle<R>, listener: TcpListener, port: u16) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        crate::proc_util::disinherit_socket(&listener);

        // Audit T2-21: bound the number of concurrent connections so a client
        // holding sockets open (each with its own 5 s header/body timeouts)
        // cannot pile up tasks without limit.
        let connection_permits = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_CONNECTIONS));

        log::info!("[StudioServer] Listening on http://127.0.0.1:{}", port);

        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    crate::proc_util::disinherit_socket(&stream);
                    let Ok(permit) = connection_permits.clone().try_acquire_owned() else {
                        log::warn!("[StudioServer] Connection limit ({}) reached; dropping connection", MAX_CONCURRENT_CONNECTIONS);
                        drop(stream);
                        continue;
                    };
                    let app_clone = app.clone();
                    tokio::spawn(async move {
                        handle_connection(stream, app_clone).await;
                        drop(permit);
                    });
                }
                Err(e) => {
                    log::warn!("[StudioServer] accept error: {}", e);
                }
            }
        }
    })
}

struct HttpRequest {
    method: String,
    path: String,
    body: String,
    authorization: Option<String>,
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Result<HttpRequest, String> {
    let mut buffer = Vec::with_capacity(8192);
    let mut chunk = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;

    // Phase 1: Read until headers are fully received (\r\n\r\n)
    loop {
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .map_err(|_| "Timeout reading HTTP headers".to_string())?
            .map_err(|e| format!("IO error reading HTTP headers: {}", e))?;

        if n == 0 {
            if buffer.is_empty() {
                return Err("Client closed connection immediately".to_string());
            }
            break;
        }

        buffer.extend_from_slice(&chunk[..n]);

        if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = Some(pos);
            break;
        }

        if buffer.len() > 65536 {
            return Err("HTTP headers too large".to_string());
        }
    }

    let header_pos = match header_end {
        Some(pos) => pos,
        None => return Err("Incomplete HTTP headers".to_string()),
    };

    let header_str = String::from_utf8_lossy(&buffer[..header_pos]);
    let mut lines = header_str.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();

    // Parse Content-Length and Authorization headers
    let mut authorization: Option<String> = None;
    for line in lines {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("content-length:") {
            if let Some(val_str) = line.split(':').nth(1) {
                if let Ok(len) = val_str.trim().parse::<usize>() {
                    content_length = len;
                }
            }
        } else if lower.starts_with("authorization:") {
            if let Some(idx) = line.find(':') {
                authorization = Some(line[idx + 1..].trim().to_string());
            }
        }
    }

    if content_length > MAX_BODY_BYTES {
        return Err(format!(
            "Request body too large ({} bytes > {} limit)",
            content_length, MAX_BODY_BYTES
        ));
    }

    // Phase 2: Read remaining body if Content-Length > 0
    let body_start = header_pos + 4;
    let current_body_len = buffer.len().saturating_sub(body_start);
    let needed = content_length.saturating_sub(current_body_len);

    if needed > 0 {
        let mut remaining = needed;
        while remaining > 0 {
            let to_read = remaining.min(chunk.len());
            let n = tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut chunk[..to_read]))
                .await
                .map_err(|_| "Timeout reading HTTP body".to_string())?
                .map_err(|e| format!("IO error reading HTTP body: {}", e))?;

            if n == 0 {
                break; // EOF
            }

            buffer.extend_from_slice(&chunk[..n]);
            remaining = remaining.saturating_sub(n);
        }
    }

    let body_bytes = if content_length > 0 {
        let actual_end = (body_start + content_length).min(buffer.len());
        &buffer[body_start..actual_end]
    } else if buffer.len() > body_start {
        &buffer[body_start..]
    } else {
        &[]
    };

    let body = String::from_utf8_lossy(body_bytes).to_string();

    Ok(HttpRequest {
        method,
        path,
        body,
        authorization,
    })
}

async fn handle_connection<R: Runtime>(mut stream: tokio::net::TcpStream, app: AppHandle<R>) {
    let req = match read_http_request(&mut stream).await {
        Ok(r) => r,
        Err(_) => return,
    };

    let method = req.method.as_str();
    let path = req.path.as_str();
    let body = req.body;
    let authorized = is_authorized_bearer(req.authorization.as_deref(), studio_bridge_token());

    // No CORS. The Studio page is served from this very origin, so browsers
    // never need cross-origin permission; advertising `Allow-Origin: *` (and
    // Private Network Access) previously let any web page call the bridge.
    if method == "OPTIONS" {
        let response = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n";
        let _ = stream.write_all(response.as_bytes()).await;
        return;
    }

    let clean_path = path.split('?').next().unwrap_or(path);

    // Every mutating route requires the per-launch bearer token.
    if method == "POST" && !authorized {
        send_json_response(
            &mut stream,
            401,
            &serde_json::json!({ "success": false, "error": "Unauthorized: missing or invalid studio bridge token" }),
        )
        .await;
        return;
    }

    match (method, clean_path) {
        ("GET", "/studio") | ("GET", "/playout/advisory_studio.html") | ("GET", "/playout/advisory.html") | ("GET", "/playout/logo.html") => {
            let page = match clean_path {
                "/playout/advisory.html" => &crate::caspar_config::ADVISORY_ON_AIR,
                "/playout/logo.html" => &crate::caspar_config::ADVISORY_LOGO,
                _ => &crate::caspar_config::ADVISORY_STUDIO,
            };
            let content = page.with_preset(load_saved_default_preset(&app).as_ref());
            send_raw_response(&mut stream, 200, "text/html; charset=utf-8", content.as_bytes()).await;
        }
        ("GET", "/vendor/gsap.min.js") | ("GET", "/playout/vendor/gsap.min.js") => {
            send_raw_response(&mut stream, 200, "application/javascript", crate::caspar_config::TEMPLATE_GSAP.as_bytes()).await;
        }
        // Vendored faces. The @font-face rules request these with a relative
        // URL from the stylesheet, so no bearer token rides along; that is fine,
        // reading a font is not a mutating route.
        ("GET", p) if p.starts_with("/fonts/") || p.starts_with("/playout/fonts/") => {
            let name = p.rsplit('/').next().unwrap_or("");
            match crate::caspar_config::TEMPLATE_FONTS
                .iter()
                .find(|(n, _)| *n == name)
            {
                Some((_, bytes)) => {
                    send_raw_response(&mut stream, 200, "font/woff2", bytes).await;
                }
                None => {
                    send_raw_response(&mut stream, 404, "text/plain; charset=utf-8", b"font not found").await;
                }
            }
        }
        ("GET", "/esr_presets.json") | ("GET", "/playout/esr_presets.json") => {
            send_raw_response(&mut stream, 200, "application/json", crate::caspar_config::TEMPLATE_ESR_PRESETS.as_bytes()).await;
        }
        ("GET", "/advisory_default_preset.json") | ("GET", "/playout/advisory_default_preset.json") => {
            if let Some(preset) = load_saved_default_preset(&app) {
                if let Ok(json_str) = serde_json::to_string_pretty(&preset) {
                    send_raw_response(&mut stream, 200, "application/json", json_str.as_bytes()).await;
                    return;
                }
            }
            send_raw_response(&mut stream, 200, "application/json", b"{}").await;
        }
        // --- CG Studio AI designer ---------------------------------------
        //
        // The call is made here, not in the page: the advisory template is
        // copied to the CasparCG host and cached by browsers, so an API key
        // placed in it would be readable by anyone who can reach that machine.
        ("GET", "/api/ai/status") => {
            let key = crate::secrets::get(&app, crate::secrets::Secret::AiApiKey);
            let (provider, model, effort, cap) = crate::runtime_settings::get_ai_config(&app);
            // AiStatus has no field for the key by construction, so this
            // cannot leak it by being extended later.
            let status = crate::ai_designer::AiStatus {
                configured: !key.is_empty(),
                provider,
                model,
                effort,
                monthly_cap_usd: cap,
                month_spent_usd: crate::ai_designer::MonthSpend::load(&crate::runtime_settings::ai_spend_path())
                    .usd_in(&crate::ai_designer::current_month()),
            };
            send_json_response(
                &mut stream,
                200,
                &serde_json::to_value(status).unwrap_or(serde_json::Value::Null),
            )
            .await;
        }
        ("POST", "/api/ai/generate") => {
            let request = match crate::ai_designer::parse_generate_request(&body) {
                Ok(req) => req,
                Err(err) => {
                    send_json_response(
                        &mut stream,
                        400,
                        &serde_json::json!({ "success": false, "error": err }),
                    )
                    .await;
                    return;
                }
            };

            let key = crate::secrets::get(&app, crate::secrets::Secret::AiApiKey);
            if key.is_empty() {
                send_json_response(
                    &mut stream,
                    409,
                    &serde_json::json!({
                        "success": false,
                        "error": "No AI API key configured. Add one in PlayOut \u{203A} Settings \u{203A} Media & ingest, under AI designer."
                    }),
                )
                .await;
                return;
            }

            let (_provider, model, effort_setting, cap) = crate::runtime_settings::get_ai_config(&app);
            let spend_path = crate::runtime_settings::ai_spend_path();
            let spent = crate::ai_designer::MonthSpend::load(&spend_path)
                .usd_in(&crate::ai_designer::current_month());
            if let Some(why) = crate::ai_designer::over_cap(cap, spent) {
                send_json_response(&mut stream, 409, &serde_json::json!({ "success": false, "error": why })).await;
                return;
            }

            // One generation at a time. Each one is minutes of model time and
            // tens of thousands of output tokens; a double-click should not
            // buy the same result twice.
            let guard = match crate::ai_designer::GenerationGuard::acquire() {
                Some(g) => g,
                None => {
                    send_json_response(
                        &mut stream,
                        429,
                        &serde_json::json!({
                            "success": false,
                            "error": "A generation is already running. Wait for it to finish."
                        }),
                    )
                    .await;
                    return;
                }
            };

            let effort = request.kind.effort_for(&effort_setting);

            // SSE: headers first, then one frame per event as it arrives, so
            // the panel shows the model working instead of a blank spinner.
            let header = "HTTP/1.1 200 OK\r\n\
Content-Type: text/event-stream; charset=utf-8\r\n\
Cache-Control: no-store\r\n\
X-Content-Type-Options: nosniff\r\n\
Connection: close\r\n\r\n";
            if stream.write_all(header.as_bytes()).await.is_err() {
                return;
            }

            // The relay is buffered here and flushed after the call, because
            // `generate` takes a synchronous callback and the socket write is
            // async. The panel's progress line is therefore a summary of what
            // the model wrote rather than a live keystroke feed; the events
            // that matter (result, refusal, error, usage) are exact.
            let mut frames: Vec<String> = Vec::new();
            let mut progress = String::new();

            let outcome = crate::ai_designer::generate(&key, &model, effort, &request, |event| {
                match event {
                    crate::ai_designer::AiEvent::Progress(chunk) => {
                        progress.push_str(&chunk);
                    }
                    crate::ai_designer::AiEvent::Usage { input, output, cache_read, cache_write } => {
                        let cost = crate::ai_designer::cost_usd(&model, input, output, cache_read, cache_write);
                        let month = crate::ai_designer::current_month();
                        let total = crate::ai_designer::MonthSpend::add(&spend_path, &month, cost)
                            .unwrap_or_else(|e| {
                                log::warn!("could not record the AI spending: {e}");
                                spent + cost
                            });
                        frames.push(sse_frame(
                            "usage",
                            &serde_json::json!({
                                "inputTokens": input,
                                "outputTokens": output,
                                "cacheReadTokens": cache_read,
                                "costUsd": cost,
                                "monthSpentUsd": total
                            }),
                        ));
                    }
                    crate::ai_designer::AiEvent::Result(value) => {
                        frames.push(sse_frame("result", &value));
                    }
                    crate::ai_designer::AiEvent::Refusal { category, explanation } => {
                        frames.push(sse_frame(
                            "refusal",
                            &serde_json::json!({ "category": category, "explanation": explanation }),
                        ));
                    }
                    crate::ai_designer::AiEvent::Error(message) => {
                        frames.push(sse_frame("error", &serde_json::json!({ "message": message })));
                    }
                }
            })
            .await;

            drop(guard);

            if !progress.is_empty() {
                // Cap what is relayed: the package itself comes back as the
                // result event, and the progress line is only there to show
                // movement.
                let tail: String = progress.chars().rev().take(4000).collect::<Vec<_>>()
                    .into_iter().rev().collect();
                let _ = stream
                    .write_all(sse_frame("progress", &serde_json::json!({ "text": tail })).as_bytes())
                    .await;
            }
            if let Err(err) = outcome {
                // `generate` scrubs the key out of its own errors; nothing here
                // adds the prompt back in.
                let _ = stream
                    .write_all(sse_frame("error", &serde_json::json!({ "message": err })).as_bytes())
                    .await;
            }
            for frame in frames {
                if stream.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
            }
            let _ = stream.write_all(sse_frame("done", &serde_json::json!({})).as_bytes()).await;
        }
        ("GET", "/api/ping") => {
            let res_body = serde_json::json!({ "ok": true, "server": "PlayOutVue Studio Bridge" });
            send_json_response(&mut stream, 200, &res_body).await;
        }
        ("GET", "/api/default-preset") => {
            let preset = load_saved_default_preset(&app);
            send_json_response(&mut stream, 200, &serde_json::json!({ "preset": preset })).await;
        }
        ("POST", "/api/save-default-preset") => {
            match parse_preset_body(&body) {
                Ok(mut preset) => {
                    let res = save_default_preset_and_sync(&app, &mut preset).await;
                    match res {
                        // This route promises only the save; the page asks for
                        // it after /api/deploy has already failed.
                        Ok(saved) => {
                            send_json_response(&mut stream, 200, &serde_json::json!({
                                "success": true,
                                "deployed": saved.deploy_error.is_none(),
                                "error": saved.deploy_error
                            })).await;
                        }
                        Err(err) => {
                            send_json_response(&mut stream, 500, &serde_json::json!({ "success": false, "error": err })).await;
                        }
                    }
                }
                Err(err) => {
                    send_json_response(&mut stream, 400, &serde_json::json!({ "success": false, "error": format!("Invalid JSON: {}", err) })).await;
                }
            }
        }
        ("POST", "/api/deploy") => {
            // Deploy templates directly to CasparCG. Errors are reported
            // honestly instead of the previous unconditional `success: true`.
            let mut deployed_preset = None;
            let mut outcome: Result<(), String> = Ok(());
            if !body.trim().is_empty() {
                match parse_preset_body(&body) {
                    Ok(mut preset) => {
                        outcome = save_default_preset_and_sync(&app, &mut preset).await.and_then(|s| s.deployed()).map(|_| ());
                        deployed_preset = Some(preset);
                    }
                    Err(err) => {
                        send_json_response(&mut stream, 400, &serde_json::json!({ "success": false, "error": err })).await;
                        return;
                    }
                }
            }
            if deployed_preset.is_none() {
                if let Some(mut preset) = load_saved_default_preset(&app) {
                    outcome = save_default_preset_and_sync(&app, &mut preset).await.and_then(|s| s.deployed()).map(|_| ());
                    deployed_preset = Some(preset);
                } else {
                    outcome = crate::caspar_config::deploy_caspar_templates(app.clone(), None, None, Some(true))
                        .await
                        .map(|_| ());
                }
            }
            match outcome {
                Ok(()) => {
                    send_json_response(&mut stream, 200, &serde_json::json!({
                        "success": true,
                        "preset": deployed_preset
                    })).await;
                }
                Err(err) => {
                    send_json_response(&mut stream, 500, &serde_json::json!({
                        "success": false,
                        "error": err,
                        "preset": deployed_preset
                    })).await;
                }
            }
        }
        // The Studio's own presets, copied to the graphics bank.
        ("POST", "/api/bank/import-presets") => {
            let (status, answer) = crate::graphics::import_presets(&app, &body).await;
            send_json_response(&mut stream, status, &answer).await;
        }
        ("POST", "/api/bank/save-preset") => {
            let (status, answer) = match parse_preset_body(&body) {
                Ok(preset) => crate::graphics::save_preset(&app, preset).await,
                Err(err) => (400, serde_json::json!({ "success": false, "error": err })),
            };
            send_json_response(&mut stream, status, &answer).await;
        }
        _ => {
            send_json_response(&mut stream, 404, &serde_json::json!({ "error": "Not Found" })).await;
        }
    }
}

/// One SSE frame: a named event plus its JSON payload.
///
/// The payload is serialised, so a newline inside a string cannot split the
/// frame and be read as the start of another event.
fn sse_frame(event: &str, payload: &serde_json::Value) -> String {
    format!(
        "event: {}
data: {}

",
        event,
        serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string())
    )
}

async fn send_raw_response(stream: &mut tokio::net::TcpStream, status: u16, content_type: &str, body_bytes: &[u8]) {
    let status_text = http_status_text(status);
    let header = format!(
        "HTTP/1.1 {} {}\r\n\
Content-Type: {}\r\n\
X-Content-Type-Options: nosniff\r\n\
Content-Length: {}\r\n\r\n",
        status,
        status_text,
        content_type,
        body_bytes.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body_bytes).await;
}

async fn send_json_response(stream: &mut tokio::net::TcpStream, status: u16, body: &serde_json::Value) {
    let status_text = http_status_text(status);
    let json_bytes = serde_json::to_vec(body).unwrap_or_default();
    let header = format!(
        "HTTP/1.1 {} {}\r\n\
Content-Type: application/json\r\n\
X-Content-Type-Options: nosniff\r\n\
Content-Length: {}\r\n\r\n",
        status,
        status_text,
        json_bytes.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(&json_bytes).await;
}

fn http_status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    }
}

/// A preset body must be a JSON object. Arrays, scalars and `null` are
/// rejected up front so the bake step never receives a non-object.
fn parse_preset_body(body: &str) -> Result<serde_json::Value, String> {
    let value = serde_json::from_str::<serde_json::Value>(body)
        .map_err(|err| format!("Invalid JSON: {}", err))?;
    if !value.is_object() {
        return Err("Preset must be a JSON object".to_string());
    }
    Ok(value)
}

pub fn resolve_all_workspace_targets(rel: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let p1 = PathBuf::from(rel);
    candidates.push(p1);
    let p2 = PathBuf::from("..").join(rel);
    candidates.push(p2);
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(rel));
            candidates.push(parent.join("..").join(rel));
            candidates.push(parent.join("..").join("..").join(rel));
        }
    }
    candidates
}

pub fn get_preset_storage_path<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    if let Ok(app_dir) = app.path().app_data_dir() {
        let _ = std::fs::create_dir_all(&app_dir);
        return app_dir.join("advisory_default_preset.json");
    }
    dirs_next::data_dir()
        .map(|d| d.join(crate::app_identity::template_folder()).join("advisory_default_preset.json"))
        .unwrap_or_else(|| PathBuf::from("./advisory_default_preset.json"))
}

pub fn bake_preset_into_template_content(content: &str, preset: &serde_json::Value) -> String {
    if let Ok(raw_json) = serde_json::to_string(preset) {
        // The JSON lands inside a <script> block: escape HTML-significant
        // characters so a value like "</script><script>..." cannot break out.
        let preset_json_str = escape_json_for_script_embed(&raw_json);
        let replacement = format!("let BAKED_DEFAULT_PRESET = {};", preset_json_str);

        // Robust statement search that handles semicolons inside JSON strings safely
        if let Some(start_idx) = content.find("let BAKED_DEFAULT_PRESET =") {
            let slice = &content[start_idx..];
            let end_offset = if let Some(idx) = slice.find("const MASTER_STANDARD_PRESETS") {
                idx
            } else if let Some(idx) = slice.find("// Broadcast standard master preset packages") {
                idx
            } else if let Some(idx) = slice.find(";\r\n") {
                idx + 1
            } else if let Some(idx) = slice.find(";\n") {
                idx + 1
            } else {
                0
            };

            if end_offset > 0 {
                let mut out = String::with_capacity(content.len() + preset_json_str.len() + 32);
                out.push_str(&content[..start_idx]);
                out.push_str(&replacement);
                out.push_str("\n\n    ");
                out.push_str(slice[end_offset..].trim_start());
                return out;
            }
        }

        // (A former regex fallback here used look-ahead, which the `regex`
        // crate does not support; `Regex::new` always failed so the branch
        // was dead. Removed -- the statement search above plus the literal
        // `null` fallback below cover every shipped template.)
        if content.contains("let BAKED_DEFAULT_PRESET = null;") {
            return content.replace("let BAKED_DEFAULT_PRESET = null;", &replacement);
        }
    }
    content.to_string()
}

pub fn bake_preset_into_template_files(preset: &serde_json::Value) {
    // Development convenience only: keep the git-tracked template copies in
    // sync while running `tauri dev`. A release build must never let an HTTP
    // request rewrite files inside the source tree / install directory.
    if !cfg!(debug_assertions) {
        return;
    }
    let rel_targets = [
        "public/templates/playout/advisory.html",
        "public/templates/playout/advisory_studio.html",
        "public/templates/playout/logo.html",
        "src/assets/templates/playout/advisory.html",
    ];

    for rel in &rel_targets {
        for candidate in resolve_all_workspace_targets(rel) {
            if candidate.exists() && candidate.is_file() {
                if let Ok(content) = std::fs::read_to_string(&candidate) {
                    let baked = bake_preset_into_template_content(&content, preset);
                    let _ = std::fs::write(&candidate, baked);
                }
            }
        }
    }
}

/// The look on air, with the station logo as it was chosen, whatever wrote the file last.
pub fn load_saved_default_preset<R: Runtime>(app: &AppHandle<R>) -> Option<serde_json::Value> {
    let path = get_preset_storage_path(app);
    let mut look = read_look(&path)?;
    if let Err(why) = keep_station_logo(&path, &mut look) {
        log::error!("{why}");
    }
    Some(look)
}

fn read_look(path: &Path) -> Option<serde_json::Value> {
    if path.exists() {
        if let Ok(content) = std::fs::read_to_string(path) {
            if let Ok(val) = serde_json::from_str(&content) {
                return Some(val);
            }
        }
    }

    let rel_targets = [
        "public/templates/playout/advisory_default_preset.json",
        "src/assets/templates/playout/advisory_default_preset.json",
    ];

    for rel in &rel_targets {
        for candidate in resolve_all_workspace_targets(rel) {
            if candidate.exists() && candidate.is_file() {
                if let Ok(content) = std::fs::read_to_string(&candidate) {
                    if let Ok(val) = serde_json::from_str(&content) {
                        return Some(val);
                    }
                }
            }
        }
    }

    None
}

/// What became of a preset that was saved. Saving and reaching CasparCG are
/// two steps, and the second can fail on its own: a wrong template folder, a
/// file held open. The operator must not read "deployed" when it did.
#[derive(Debug)]
pub struct PresetSaved {
    deploy_error: Option<String>,
}

impl PresetSaved {
    pub fn deploy_error(self) -> Option<String> {
        self.deploy_error
    }

    /// For a caller that asked for the graphics to reach CasparCG.
    fn deployed(self) -> Result<String, String> {
        match self.deploy_error {
            None => Ok("Default broadcast preset saved and deployed to CasparCG templates".into()),
            Some(why) => Err(format!(
                "The design is saved, but it did not reach CasparCG, which keeps showing the old one: {why}"
            )),
        }
    }
}

/// Saves the look on air, deploys it, and adds it to the history in the graphics bank. The look
/// gets the station logo first.
pub async fn save_default_preset_and_sync<R: Runtime>(
    app: &AppHandle<R>,
    preset: &mut serde_json::Value,
) -> Result<PresetSaved, String> {
    save_look(
        &get_preset_storage_path(app),
        preset,
        |preset| write_preset_file(app, preset),
        |previous, preset| crate::graphics::look_saved(app, previous, preset.clone()),
        async |preset| deploy_preset(app, preset).await,
    )
    .await
}

/// Held while the look is read, changed and written, so that neither a look nor a logo saved at the
/// same moment is lost. Never while something is deployed.
static LOOK_FILE: Mutex<()> = Mutex::new(());

/// `record` gets what the file held before. It is not waited for: the bank must not hold up what
/// goes on air.
async fn save_look(
    file: &Path,
    preset: &mut serde_json::Value,
    write: impl FnOnce(&serde_json::Value) -> Result<(), String>,
    record: impl FnOnce(Option<String>, &serde_json::Value),
    deploy: impl AsyncFnOnce(&serde_json::Value) -> PresetSaved,
) -> Result<PresetSaved, String> {
    {
        let _turn = LOOK_FILE.lock().unwrap_or_else(PoisonError::into_inner);
        keep_station_logo(file, preset)?;
        let previous = std::fs::read_to_string(file).ok();
        write(preset)?;
        record(previous, preset);
    }
    Ok(deploy(preset).await)
}

/// The same without a new version in the bank, for a version that comes from there.
pub async fn put_preset_on_air<R: Runtime>(
    app: &AppHandle<R>,
    preset: &mut serde_json::Value,
) -> Result<PresetSaved, String> {
    save_look(
        &get_preset_storage_path(app),
        preset,
        |preset| write_preset_file(app, preset),
        |_, _| {},
        async |preset| deploy_preset(app, preset).await,
    )
    .await
}

/// The choice of the station logo, next to the look file. It is a fact of the station: no look
/// brings or takes it, and one that cannot be read does not lose it. Not there until a logo was
/// chosen in Aether; until then a look may bring its own path, as ever.
fn station_logo_file(look_file: &Path) -> PathBuf {
    look_file.with_file_name("station_logo.json")
}

/// `Err` when it is there and cannot be read now.
fn chosen_logo(look_file: &Path) -> Result<Option<StationLogo>, String> {
    let file = station_logo_file(look_file);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("The choice of the station logo cannot be read, '{}': {e}", file.display())),
    };
    Ok(serde_json::from_str(&text)
        .inspect_err(|e| log::error!("the choice of the station logo is damaged, '{}': {e}", file.display()))
        .ok())
}

/// Writes the logo into a look, also for Aether 3.x, which knows only the look and shows the SVG.
fn set_logo_keys(look: &mut serde_json::Value, logo: &StationLogo) {
    if let Some(look) = look.as_object_mut() {
        look.insert("customLogoSvgPath".into(), logo.custom_logo_svg_path.clone().into());
        look.insert("customLogoImage".into(), logo.custom_logo_image.clone().into());
    }
}

/// The station logo is chosen in Aether. A Studio that was opened before the choice, or an old
/// look, does not take it back.
fn keep_station_logo(look_file: &Path, look: &mut serde_json::Value) -> Result<(), String> {
    if let Some(logo) = chosen_logo(look_file)? {
        set_logo_keys(look, &logo);
    }
    Ok(())
}

/// The picture that a deploy puts next to the pages: the one that was chosen, else that of the look.
pub fn station_logo_image<R: Runtime>(app: &AppHandle<R>, look: Option<&serde_json::Value>) -> Option<String> {
    logo_image_of(&get_preset_storage_path(app), look)
}

fn logo_image_of(look_file: &Path, look: Option<&serde_json::Value>) -> Option<String> {
    let chosen = chosen_logo(look_file).unwrap_or_default().map(|logo| logo.custom_logo_image);
    chosen.or_else(|| look?.get("customLogoImage")?.as_str().map(str::to_string)).filter(|image| !image.is_empty())
}

/// Saves the choice of the station logo, and writes it into the look on air if there is one.
pub fn save_station_logo<R: Runtime>(app: &AppHandle<R>, logo: &StationLogo) -> Result<(), String> {
    let look_file = get_preset_storage_path(app);
    save_logo_choice(&look_file, logo, || load_saved_default_preset(app), |look| {
        let previous = std::fs::read_to_string(&look_file).ok();
        write_preset_file(app, look)?;
        crate::graphics::look_saved(app, previous, look.clone());
        Ok(())
    })
}

/// Without a look only the choice is saved. A look with nothing but a logo in it would change
/// everything else on air.
fn save_logo_choice(
    look_file: &Path,
    logo: &StationLogo,
    load_look: impl FnOnce() -> Option<serde_json::Value>,
    write_look: impl FnOnce(&serde_json::Value) -> Result<(), String>,
) -> Result<(), String> {
    let _turn = LOOK_FILE.lock().unwrap_or_else(PoisonError::into_inner);
    let look = load_look();
    let file = station_logo_file(look_file);
    let before = std::fs::read(&file).ok();
    let choice = serde_json::to_vec_pretty(logo).map_err(|e| e.to_string())?;
    crate::atomic_fs::write_atomic(&file, &choice).map_err(|e| format!("The choice of the logo was not saved: {e}"))?;
    let Some(mut look) = look.filter(serde_json::Value::is_object) else { return Ok(()) };
    set_logo_keys(&mut look, logo);
    write_look(&look).inspect_err(|_| {
        // It failed as a whole: the next deploy must not bring this logo.
        let undone = match &before {
            Some(before) => crate::atomic_fs::write_atomic(&file, before),
            None => std::fs::remove_file(&file),
        };
        if let Err(e) = undone {
            log::error!("the choice of the station logo that failed is still in '{}': {e}", file.display());
        }
    })
}

fn write_preset_file<R: Runtime>(app: &AppHandle<R>, preset: &serde_json::Value) -> Result<(), String> {
    let preset_json = serde_json::to_string_pretty(preset).map_err(|e| e.to_string())?;

    // 1. Save to App Data Directory
    let storage_path = get_preset_storage_path(app);
    if let Some(parent) = storage_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    crate::atomic_fs::write_atomic(&storage_path, preset_json.as_bytes())
        .map_err(|e| format!("Failed to write preset storage: {}", e))?;

    // 2. Development only: mirror into public & assets so `tauri dev` and git
    //    stay in sync. Release builds keep the preset in app-data exclusively.
    if cfg!(debug_assertions) {
        let rel_targets = [
            "public/templates/playout/advisory_default_preset.json",
            "src/assets/templates/playout/advisory_default_preset.json",
        ];

        for rel in &rel_targets {
            for candidate in resolve_all_workspace_targets(rel) {
                if let Some(parent) = candidate.parent() {
                    if parent.exists() {
                        let _ = std::fs::write(&candidate, &preset_json);
                    }
                }
            }
        }
    }

    Ok(())
}

async fn deploy_preset<R: Runtime>(app: &AppHandle<R>, preset: &serde_json::Value) -> PresetSaved {
    // 3. Bake preset directly into source template files so dev server and git stay in sync
    bake_preset_into_template_files(preset);

    // 4. Automatically deploy updated templates to CasparCG (which emits caspar://template-deployed)
    let deploy_error = crate::caspar_config::deploy_caspar_templates(app.clone(), None, None, Some(true))
        .await
        .err();
    if let Some(why) = &deploy_error {
        log::error!("the default preset was saved but not deployed: {why}");
    }

    PresetSaved { deploy_error }
}

#[tauri::command]
pub async fn save_studio_default_preset<R: Runtime>(
    app: AppHandle<R>,
    mut preset: serde_json::Value,
) -> Result<String, String> {
    save_default_preset_and_sync(&app, &mut preset).await?.deployed()
}

#[tauri::command]
pub async fn get_studio_default_preset<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Option<serde_json::Value>, String> {
    Ok(load_saved_default_preset(&app))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_preset_that_did_not_reach_casparcg_is_not_a_success() {
        assert!(PresetSaved { deploy_error: None }.deployed().is_ok());
        let err = PresetSaved { deploy_error: Some("Failed to write template 'X:/advisory.html'".into()) }
            .deployed()
            .unwrap_err();
        assert!(err.contains("saved") && err.contains("X:/advisory.html"), "{err}");
    }

    #[tokio::test]
    async fn a_saved_look_is_recorded_with_the_one_before_it_and_then_deployed() {
        let file = std::env::temp_dir().join(format!("aether_look_{}.json", std::process::id()));
        std::fs::write(&file, "old").unwrap();
        let steps = std::cell::RefCell::new(Vec::new());
        let step = |what: String| steps.borrow_mut().push(what);
        let save = async |written: Result<(), String>| {
            save_look(
                &file,
                &mut json!({}),
                |_| {
                    step("write".into());
                    std::fs::write(&file, "new").unwrap();
                    written
                },
                |previous, _| step(format!("record after {previous:?}")),
                async |_| {
                    step("deploy".into());
                    PresetSaved { deploy_error: None }
                },
            )
            .await
        };
        save(Ok(())).await.unwrap();
        assert_eq!(steps.take(), ["write", "record after Some(\"old\")", "deploy"]);
        save(Err("disk full".into())).await.unwrap_err();
        assert_eq!(steps.take(), ["write"], "what was not saved is neither recorded nor deployed");
        let _ = std::fs::remove_file(&file);

        // Every way to save goes through this one, and what it records goes to the bank.
        let source = include_str!("studio_server.rs").split("mod tests {").next().unwrap();
        assert_eq!(source.matches("|previous, preset| crate::graphics::look_saved(app, previous, preset.clone())").count(), 1);
    }

    /// A folder with a look file in it, or none yet.
    struct Station(PathBuf);

    impl Station {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("aether_station_{}_{:x}", std::process::id(), rand::random::<u64>()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn look_file(&self) -> PathBuf {
            self.0.join("advisory_default_preset.json")
        }
        fn look(&self) -> serde_json::Value {
            serde_json::from_str(&std::fs::read_to_string(self.look_file()).unwrap()).unwrap()
        }
        fn write(&self, look: &serde_json::Value) -> Result<(), String> {
            std::fs::write(self.look_file(), look.to_string()).map_err(|e| e.to_string())
        }
        fn choose(&self, logo: &StationLogo, look: Option<serde_json::Value>) {
            save_logo_choice(&self.look_file(), logo, || look, |look| self.write(look)).unwrap();
        }
        /// As both routes of the Studio, Save in the settings and a restore from the history do.
        async fn save(&self, mut look: serde_json::Value) -> serde_json::Value {
            let deployed = std::cell::RefCell::new(json!(null));
            save_look(&self.look_file(), &mut look, |look| self.write(look), |_, _| {}, async |look| {
                deployed.replace(look.clone());
                PresetSaved { deploy_error: None }
            })
            .await
            .unwrap();
            assert_eq!(deployed.take(), look);
            assert_eq!(self.look(), look);
            look
        }
    }

    impl Drop for Station {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn picture(name: &str) -> StationLogo {
        StationLogo { custom_logo_image: format!("assets/{name}.png"), ..Default::default() }
    }

    #[test]
    fn every_way_to_save_a_look_keeps_the_station_logo() {
        let source = include_str!("studio_server.rs").split("mod tests {").next().unwrap();
        let route = |name: &str| source.split(&format!("(\"POST\", \"{name}\") =>")).nth(1).unwrap().split("(\"").next().unwrap();
        for name in ["/api/save-default-preset", "/api/deploy"] {
            assert!(route(name).contains("save_default_preset_and_sync(&app, &mut preset)"), "{name}");
        }
        // Nothing but these writes or deploys a look: the two that go through `save_look`, and the choice itself.
        assert_eq!(source.matches("|preset| write_preset_file(app, preset)").count(), 2);
        assert_eq!(source.matches("write_preset_file(app, look)").count(), 1);
        assert_eq!(source.matches("write_preset_file(").count(), 3);
        assert_eq!(source.matches("deploy_preset(app, preset)").count(), 2);
        assert_eq!(source.matches("save_look(\n").count() + source.matches("save_look(\r\n").count(), 3);
    }

    #[tokio::test]
    async fn no_look_takes_the_station_logo_back() {
        let station = Station::new();
        let stale = json!({ "logoSize": 90, "customLogoSvgPath": "C:/old.svg" });
        // Never chosen in Aether: a look brings its own path, as ever.
        assert_eq!(station.save(stale.clone()).await, stale);

        station.choose(&picture("a"), Some(stale.clone()));
        let kept = json!({ "logoSize": 90, "customLogoSvgPath": "", "customLogoImage": "assets/a.png" });
        assert_eq!(station.look(), kept, "3.x reads it from the look");
        assert_eq!(station.save(stale.clone()).await, kept);
        // The file of the look says otherwise: an older Aether wrote it.
        station.write(&stale).unwrap();
        assert_eq!(station.save(stale.clone()).await, kept);

        // Removed by the operator, and still in the Studio.
        station.choose(&StationLogo::default(), Some(kept.clone()));
        assert_eq!(station.save(kept).await, json!({ "logoSize": 90, "customLogoSvgPath": "", "customLogoImage": "" }));
        // The SVG of the bank is in the look with its path, for 3.x.
        let svg = StationLogo { custom_logo_svg_path: "C:/bank/x.svg".into(), ..Default::default() };
        station.choose(&svg, Some(stale));
        assert_eq!(station.look()["customLogoSvgPath"], "C:/bank/x.svg");
    }

    #[tokio::test]
    async fn the_choice_survives_the_first_look_and_one_that_cannot_be_read() {
        let station = Station::new();
        station.choose(&picture("a"), None);
        assert!(!station.look_file().exists(), "a logo alone is not a look");
        assert_eq!(logo_image_of(&station.look_file(), None).as_deref(), Some("assets/a.png"));
        let first = json!({ "logoSize": 90, "customLogoSvgPath": "" });
        assert_eq!(station.save(first.clone()).await["customLogoImage"], "assets/a.png");

        std::fs::write(station.look_file(), "{ half").unwrap();
        assert_eq!(station.save(first).await["customLogoImage"], "assets/a.png");
        // The choice cannot be read: nothing is saved with another logo.
        std::fs::remove_file(station_logo_file(&station.look_file())).unwrap();
        std::fs::create_dir(station_logo_file(&station.look_file())).unwrap();
        assert!(keep_station_logo(&station.look_file(), &mut json!({})).is_err());
    }

    /// Starts `other` in the middle of a save, and gives it time to come in between if it can.
    fn meanwhile(other: impl FnOnce() + Send + 'static) -> std::thread::JoinHandle<()> {
        let (done, is_done) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            other();
            let _ = done.send(());
        });
        let _ = is_done.recv_timeout(std::time::Duration::from_millis(300));
        thread
    }

    #[test]
    fn a_look_that_is_saved_while_a_logo_is_chosen_is_kept() {
        let station = std::sync::Arc::new(Station::new());
        station.write(&json!({ "logoSize": 50 })).unwrap();
        let mut studio = None;
        let load = || {
            let look = station.look();
            let station = station.clone();
            studio = Some(meanwhile(move || {
                tauri::async_runtime::block_on(station.save(json!({ "logoSize": 90 })));
            }));
            Some(look)
        };
        save_logo_choice(&station.look_file(), &picture("a"), load, |look| station.write(look)).unwrap();
        studio.unwrap().join().unwrap();
        assert_eq!(station.look(), json!({ "logoSize": 90, "customLogoSvgPath": "", "customLogoImage": "assets/a.png" }));
    }

    #[test]
    fn a_logo_that_is_chosen_while_a_look_is_saved_is_kept() {
        let station = std::sync::Arc::new(Station::new());
        station.write(&json!({ "logoSize": 50 })).unwrap();
        let mut operator = None;
        let write = |look: &serde_json::Value| {
            let chooses = station.clone();
            operator = Some(meanwhile(move || {
                let write = |look: &serde_json::Value| chooses.write(look);
                save_logo_choice(&chooses.look_file(), &picture("a"), || Some(chooses.look()), write).unwrap();
            }));
            station.write(look)
        };
        let deploy = async |_: &serde_json::Value| PresetSaved { deploy_error: None };
        tauri::async_runtime::block_on(save_look(&station.look_file(), &mut json!({ "logoSize": 90 }), write, |_, _| {}, deploy)).unwrap();
        operator.unwrap().join().unwrap();
        assert_eq!(station.look(), json!({ "logoSize": 90, "customLogoSvgPath": "", "customLogoImage": "assets/a.png" }));
    }

    #[test]
    fn a_choice_that_was_not_saved_whole_is_no_choice() {
        let station = Station::new();
        let fails = |logo: &StationLogo| {
            save_logo_choice(&station.look_file(), logo, || Some(json!({})), |_| Err("disk full".into())).unwrap_err()
        };
        assert_eq!(fails(&picture("a")), "disk full");
        assert_eq!(chosen_logo(&station.look_file()), Ok(None));
        station.choose(&picture("a"), None);
        fails(&picture("b"));
        assert_eq!(chosen_logo(&station.look_file()), Ok(Some(picture("a"))));
    }

    #[test]
    fn a_deploy_brings_the_picture_that_was_chosen_and_else_that_of_the_look() {
        let station = Station::new();
        let of = |look: Option<serde_json::Value>| logo_image_of(&station.look_file(), look.as_ref());
        let look = json!({ "customLogoImage": "assets/look.png" });
        assert_eq!(of(None), None);
        assert_eq!(of(Some(json!({ "customLogoImage": "" }))), None);
        assert_eq!(of(Some(look.clone())).as_deref(), Some("assets/look.png"));
        station.choose(&picture("a"), None);
        assert_eq!(of(Some(look.clone())).as_deref(), Some("assets/a.png"));
        station.choose(&StationLogo::default(), None);
        assert_eq!(of(Some(look)), None);
    }

    #[test]
    fn test_bake_preset_into_template_content_initial() {
        let sample = r#"
    let currentLogoShape = 'squircle';
    let currentRatingShape = 'squircle';

    let BAKED_DEFAULT_PRESET = null;

    // Broadcast standard master preset packages
    const MASTER_STANDARD_PRESETS = {
"#;
        let preset = json!({
            "id": "default",
            "logoShape": "squircle",
            "badgeShape": "squircle",
            "fontFamily": "Outfit; -apple-system; sans-serif"
        });

        let baked = bake_preset_into_template_content(sample, &preset);
        assert!(baked.contains("let BAKED_DEFAULT_PRESET = {\"badgeShape\":\"squircle\",\"fontFamily\":\"Outfit; -apple-system; sans-serif\",\"id\":\"default\",\"logoShape\":\"squircle\"};"));
        assert!(baked.contains("const MASTER_STANDARD_PRESETS = {"));
        assert!(!baked.contains("BAKED_DEFAULT_PRESET = null;"));
    }

    #[test]
    fn test_bake_preset_into_template_content_overwrite_existing() {
        let sample = r#"
    let currentLogoShape = 'circle';
    let currentRatingShape = 'circle';

    let BAKED_DEFAULT_PRESET = {"id":"default","badgeShape":"circle","logoShape":"circle"};

    // Broadcast standard master preset packages
    const MASTER_STANDARD_PRESETS = {
"#;
        let preset = json!({
            "id": "default",
            "logoShape": "squircle",
            "badgeShape": "squircle"
        });

        let baked = bake_preset_into_template_content(sample, &preset);
        assert!(baked.contains("let BAKED_DEFAULT_PRESET = {\"badgeShape\":\"squircle\",\"id\":\"default\",\"logoShape\":\"squircle\"};"));
        assert!(baked.contains("const MASTER_STANDARD_PRESETS = {"));
        assert!(!baked.contains("\"badgeShape\":\"circle\""));
    }

    #[test]
    fn test_bake_preset_into_template_content_tolerates_semicolons_in_json_values() {
        let sample = r#"
    let currentLogoShape = 'squircle';

    let BAKED_DEFAULT_PRESET = null;

    const MASTER_STANDARD_PRESETS = {
"#;
        let preset = json!({
            "id": "default",
            "fontFamily": "font-family: 'Outfit'; font-size: 14px;",
            "dataUri": "data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http..."
        });

        let baked = bake_preset_into_template_content(sample, &preset);
        assert!(baked.contains("let BAKED_DEFAULT_PRESET = {"));
        assert!(baked.contains("data:image/svg+xml;charset=utf-8"));
        assert!(baked.contains("const MASTER_STANDARD_PRESETS = {"));
    }

    #[test]
    fn bake_escapes_script_breakout_in_preset_values() {
        let sample = "let BAKED_DEFAULT_PRESET = null;\n\n    const MASTER_STANDARD_PRESETS = {";
        let preset = json!({
            "id": "default",
            "fontFamily": "</script><script>alert(1)</script>",
            "customLogoSvg": "<svg xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M0 0\"/></svg>",
            "note": "a & b \u{2028} c"
        });
        let baked = bake_preset_into_template_content(sample, &preset);
        assert!(!baked.contains("</script>"), "script terminator must be escaped: {}", baked);
        assert!(!baked.contains("<svg"), "raw markup must be escaped: {}", baked);
        assert!(baked.contains("\\u003c/script\\u003e"));
        assert!(baked.contains("\\u0026"));
        assert!(baked.contains("\\u2028"));
        // Escaped form must still decode to the original value as JS/JSON.
        let start = baked.find("let BAKED_DEFAULT_PRESET = ").unwrap() + "let BAKED_DEFAULT_PRESET = ".len();
        let end = baked[start..].find(";\n").unwrap() + start;
        let decoded: serde_json::Value = serde_json::from_str(&baked[start..end]).expect("valid JSON");
        assert_eq!(decoded["fontFamily"], "</script><script>alert(1)</script>");
        assert_eq!(decoded["customLogoSvg"], preset["customLogoSvg"]);
    }

    #[test]
    fn bearer_authorization_requires_exact_launch_token() {
        let token = "0123456789abcdef0123456789abcdef";
        assert!(is_authorized_bearer(Some("Bearer 0123456789abcdef0123456789abcdef"), token));
        assert!(is_authorized_bearer(Some("  bearer 0123456789abcdef0123456789abcdef  "), token));
        assert!(!is_authorized_bearer(None, token));
        assert!(!is_authorized_bearer(Some(""), token));
        assert!(!is_authorized_bearer(Some("Bearer "), token));
        assert!(!is_authorized_bearer(Some("Bearer 0123456789abcdef0123456789abcdeX"), token));
        assert!(!is_authorized_bearer(Some("Bearer 0123"), token));
        assert!(!is_authorized_bearer(Some("Basic 0123456789abcdef0123456789abcdef"), token));
    }

    #[test]
    fn launch_token_is_stable_and_high_entropy() {
        let a = studio_bridge_token();
        let b = studio_bridge_token();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(a.chars().collect::<std::collections::HashSet<_>>().len() > 4);
    }

    /// The template is generated by scripts/build-advisory.mjs now. The baker
    /// finds the preset by string anchor, so a reshaped declaration in the
    /// source tree would break Save & Deploy without any test noticing — this
    /// asserts against the real emitted template, not a hand-written sample.
    #[test]
    fn emitted_template_still_carries_the_baker_anchor() {
        for template in [crate::caspar_config::TEMPLATE_ADVISORY, crate::caspar_config::TEMPLATE_LOGO, crate::caspar_config::TEMPLATE_ADVISORY_STUDIO] {
            assert_eq!(
                template.matches("let BAKED_DEFAULT_PRESET =").count(),
                1,
                "the anchor must appear exactly once in the emitted template"
            );
            assert!(
                template.contains("const MASTER_STANDARD_PRESETS"),
                "the baker uses this as the statement terminator"
            );

            let preset = json!({ "id": "default", "logoShape": "pill", "wordmark": "SITIA" });
            let baked = bake_preset_into_template_content(template, &preset);
            assert!(baked.contains(
                "let BAKED_DEFAULT_PRESET = {\"id\":\"default\",\"logoShape\":\"pill\",\"wordmark\":\"SITIA\"};"
            ));
            assert!(baked.contains("const MASTER_STANDARD_PRESETS"));
            // And the rest of the document survives intact.
            assert!(baked.contains("id=\"sitia-logo-chassis\"") || baked.contains("sitia-logo-chassis"));
            assert!(baked.contains("window.update"));
        }
    }

    /// The vendored faces the template's @font-face rules point at have to be
    /// compiled in, or a deploy leaves the render host with no fonts again.
    #[test]
    fn every_referenced_font_is_vendored() {
        let template = crate::caspar_config::TEMPLATE_ADVISORY;
        assert!(!template.contains("fonts.googleapis.com"));

        let mut referenced = Vec::new();
        for part in template.split("url('fonts/").skip(1) {
            if let Some(name) = part.split('\'').next() {
                referenced.push(name.to_string());
            }
        }
        assert!(!referenced.is_empty(), "template references no vendored fonts");

        for name in &referenced {
            assert!(
                crate::caspar_config::TEMPLATE_FONTS.iter().any(|(n, _)| n == name),
                "template references fonts/{} but TEMPLATE_FONTS does not carry it",
                name
            );
        }
        for (name, bytes) in crate::caspar_config::TEMPLATE_FONTS {
            assert!(bytes.len() > 1024, "{} looks empty", name);
            assert_eq!(&bytes[0..4], b"wOF2", "{} is not a woff2 file", name);
        }
    }

    #[test]
    fn preset_body_must_be_a_json_object() {
        assert!(parse_preset_body("{\"id\":\"x\"}").is_ok());
        assert!(parse_preset_body("[1,2]").is_err());
        assert!(parse_preset_body("null").is_err());
        assert!(parse_preset_body("\"str\"").is_err());
        assert!(parse_preset_body("{not json").is_err());
    }

    /// Aether opens no port for a part that nobody opened.
    #[test]
    fn nothing_starts_the_studio_server_except_opening_the_studio() {
        let lib = include_str!("lib.rs");
        assert!(!lib.contains("studio_server::ensure") && !lib.contains("start_studio_server"));
        let config = include_str!("caspar_config.rs");
        assert_eq!(config.matches("ensure_studio_server(").count(), 1);
    }

    #[tokio::test]
    async fn the_second_port_is_used_when_the_first_is_taken_and_no_port_is_an_error() {
        let taken = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let first = taken.local_addr().unwrap().port();
        let second = {
            let free = TcpListener::bind("127.0.0.1:0").await.unwrap();
            free.local_addr().unwrap().port()
        };
        let (_listener, port) = bind_first_free(&[first, second]).await.unwrap();
        assert_eq!(port, second);
        let error = bind_first_free(&[first, second]).await.unwrap_err();
        assert!(error.contains(&format!("{first} or {second}")), "{error}");
    }

    #[tokio::test]
    async fn test_read_http_request_rejects_oversized_body_declaration() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let client_task = tokio::spawn(async move {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let headers = format!(
                "POST /api/deploy HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY_BYTES + 1
            );
            stream.write_all(headers.as_bytes()).await.unwrap();
        });
        let (mut server_stream, _) = listener.accept().await.unwrap();
        let err = read_http_request(&mut server_stream).await.err().expect("must reject");
        assert!(err.contains("too large"));
        client_task.await.unwrap();
    }

    #[tokio::test]
    async fn test_read_http_request_captures_authorization_header() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let client_task = tokio::spawn(async move {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let headers = "POST /api/deploy HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer abc123\r\nContent-Length: 2\r\n\r\n{}";
            stream.write_all(headers.as_bytes()).await.unwrap();
        });
        let (mut server_stream, _) = listener.accept().await.unwrap();
        let req = read_http_request(&mut server_stream).await.unwrap();
        assert_eq!(req.authorization.as_deref(), Some("Bearer abc123"));
        assert_eq!(req.body, "{}");
        client_task.await.unwrap();
    }

    #[tokio::test]
    async fn test_read_http_request_chunked_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let client_task = tokio::spawn(async move {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            // Send headers first
            let headers = "POST /api/deploy HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 18\r\n\r\n";
            stream.write_all(headers.as_bytes()).await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            // Send body in separate TCP write
            let body = "{\"shape\":\"circle\"}";
            stream.write_all(body.as_bytes()).await.unwrap();
        });

        let (mut server_stream, _) = listener.accept().await.unwrap();
        let req = read_http_request(&mut server_stream).await.unwrap();
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/api/deploy");
        assert_eq!(req.body, "{\"shape\":\"circle\"}");

        client_task.await.unwrap();
    }
}


