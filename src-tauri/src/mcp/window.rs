//! What only the window knows: the rundown. It is asked, and answers with `mcp_answer`.

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::oneshot;

const ASK_EVENT: &str = "mcp://ask";
const LIMIT: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct Questions {
    next: AtomicU64,
    open: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
}

#[derive(Clone, Serialize)]
struct Question {
    id: u64,
    what: &'static str,
}

/// Takes the question back when nobody waits for the answer any more.
struct Asked<'a>(&'a Questions, u64);

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        self.0.open.lock().remove(&self.1);
    }
}

impl Questions {
    async fn ask(&self, send: impl FnOnce(u64) -> Result<(), String>, limit: Duration) -> Result<Value, String> {
        let (answer, answered) = oneshot::channel();
        let asked = Asked(self, self.next.fetch_add(1, Ordering::Relaxed));
        self.open.lock().insert(asked.1, answer);
        send(asked.1)?;
        match tokio::time::timeout(limit, answered).await {
            Ok(Ok(answer)) => Ok(answer),
            _ => Err("The window of Aether does not answer now. Try again in a moment.".into()),
        }
    }

    fn answer(&self, id: u64, answer: Value) {
        if let Some(waits) = self.open.lock().remove(&id) {
            let _ = waits.send(answer);
        }
    }
}

pub async fn ask<R: Runtime>(app: &AppHandle<R>, what: &'static str) -> Result<Value, String> {
    let send = |id| app.emit_to("main", ASK_EVENT, Question { id, what }).map_err(|e| e.to_string());
    app.state::<super::McpState>().questions.ask(send, LIMIT).await
}

#[tauri::command]
pub fn mcp_answer(state: State<'_, super::McpState>, id: u64, answer: Value) {
    state.questions.answer(id, answer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn each_answer_goes_to_its_question_and_nothing_stays_behind() {
        let questions = Questions::default();
        let slow = Duration::from_secs(5);
        let (first, second) = tokio::join!(
            questions.ask(|_| Ok(()), slow),
            questions.ask(
                |id| {
                    questions.answer(id, json!("second"));
                    questions.answer(id, json!("twice"));
                    questions.answer(id - 1, json!("first"));
                    questions.answer(99, json!("nobody"));
                    Ok(())
                },
                slow
            )
        );
        assert_eq!((first, second), (Ok(json!("first")), Ok(json!("second"))));
        assert!(questions.ask(|_| Ok(()), Duration::from_millis(20)).await.is_err());
        assert!(questions.ask(|_| Err("no window".into()), slow).await.is_err());
        assert!(questions.open.lock().is_empty());
    }
}
