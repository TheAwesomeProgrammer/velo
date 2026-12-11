//! IMAP IDLE push watcher (RFC 2177).
//!
//! Keeps one long-lived connection per watched folder in IDLE state and emits
//! an `imap-idle` Tauri event as soon as the server reports new mail
//! (`* n EXISTS`). The frontend reacts by running an immediate delta sync, so
//! new mail shows up within a second or two instead of on the next poll tick.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_imap::extensions::idle::IdleResponse;
use async_imap::imap_proto::{MailboxDatum, Response};
use async_imap::types::UnsolicitedResponse;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use super::client;
use super::types::ImapConfig;

/// Re-issue IDLE well inside the 29-minute limit of RFC 2177. The timer is
/// reset by any server traffic (e.g. Dovecot's "* OK Still here"), so this
/// also bounds how long a silently dead connection goes unnoticed.
const IDLE_REFRESH: Duration = Duration::from_secs(9 * 60);
const IDLE_CMD_TIMEOUT: Duration = Duration::from_secs(30);

pub const IDLE_UNSUPPORTED: &str = "IDLE_UNSUPPORTED";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IdleEvent<'a> {
    watch_id: &'a str,
    /// "ready" once IDLE is established, "exists" when new mail arrived.
    kind: &'static str,
}

fn cancels() -> &'static Mutex<HashMap<String, Arc<Notify>>> {
    static CANCELS: OnceLock<Mutex<HashMap<String, Arc<Notify>>>> = OnceLock::new();
    CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cancel_handle(watch_id: &str) -> Arc<Notify> {
    cancels()
        .lock()
        .unwrap()
        .entry(watch_id.to_string())
        .or_insert_with(|| Arc::new(Notify::new()))
        .clone()
}

/// Stop a watcher. Safe to call before the watcher has started: `notify_one`
/// stores a permit, so the watcher exits as soon as it starts waiting.
pub fn stop(watch_id: &str) {
    cancel_handle(watch_id).notify_one();
}

fn emit(app: &AppHandle, watch_id: &str, kind: &'static str) {
    if let Err(e) = app.emit("imap-idle", IdleEvent { watch_id, kind }) {
        log::warn!("[imap-idle] emit failed: {e}");
    }
}

/// Run an IDLE watcher until it is stopped (`Ok`) or the connection fails
/// (`Err`). Watch ids must be unique per run; the caller restarts with a fresh
/// id (and fresh credentials) after an error.
pub async fn watch(app: AppHandle, watch_id: String, config: ImapConfig, folder: String) -> Result<(), String> {
    let cancel = cancel_handle(&watch_id);
    let result = tokio::select! {
        r = watch_inner(&app, &watch_id, &config, &folder) => r,
        _ = cancel.notified() => Ok(()),
    };
    cancels().lock().unwrap().remove(&watch_id);
    result
}

async fn watch_inner(app: &AppHandle, watch_id: &str, config: &ImapConfig, folder: &str) -> Result<(), String> {
    let mut session = client::connect(config).await?;

    let caps = tokio::time::timeout(IDLE_CMD_TIMEOUT, session.capabilities())
        .await
        .map_err(|_| "CAPABILITY timed out".to_string())?
        .map_err(|e| format!("CAPABILITY failed: {e}"))?;
    if !caps.has_str("IDLE") {
        let _ = session.logout().await;
        return Err(IDLE_UNSUPPORTED.to_string());
    }

    tokio::time::timeout(IDLE_CMD_TIMEOUT, session.select(folder))
        .await
        .map_err(|_| format!("SELECT {folder} timed out"))?
        .map_err(|e| format!("SELECT {folder} failed: {e}"))?;
    // Discard anything queued by SELECT itself.
    while session.unsolicited_responses.try_recv().is_ok() {}

    let mut announced_ready = false;
    loop {
        let mut idle = session.idle();
        tokio::time::timeout(IDLE_CMD_TIMEOUT, idle.init())
            .await
            .map_err(|_| "IDLE init timed out".to_string())?
            .map_err(|e| format!("IDLE init failed: {e}"))?;

        if !announced_ready {
            announced_ready = true;
            emit(app, watch_id, "ready");
        }

        let response = {
            let (fut, _stop) = idle.wait_with_timeout(IDLE_REFRESH);
            fut.await.map_err(|e| format!("IDLE wait failed: {e}"))?
        };

        let mut new_mail = matches!(
            &response,
            IdleResponse::NewData(data)
                if matches!(data.parsed(), Response::MailboxData(MailboxDatum::Exists(_)))
        );

        session = tokio::time::timeout(IDLE_CMD_TIMEOUT, idle.done())
            .await
            .map_err(|_| "IDLE DONE timed out".to_string())?
            .map_err(|e| format!("IDLE DONE failed: {e}"))?;

        // EXISTS can also arrive while entering/leaving IDLE; those land on
        // the unsolicited channel instead of being returned as NewData.
        while let Ok(u) = session.unsolicited_responses.try_recv() {
            if matches!(u, UnsolicitedResponse::Exists(_)) {
                new_mail = true;
            }
        }

        if new_mail {
            emit(app, watch_id, "exists");
        }
    }
}
