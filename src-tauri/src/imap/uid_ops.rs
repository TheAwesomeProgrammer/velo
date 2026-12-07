//! UID-based move / expunge helpers that report what the server did.
//!
//! `async_imap::Session::uid_mv` discards the server's response codes, so the
//! caller cannot learn the new UIDs of moved messages (RFC 4315 `COPYUID`).
//! Without them the local DB keeps pointing at the old folder/UID and every
//! follow-up action (move back, mark read, ...) targets a message that no
//! longer exists there. These helpers run the commands directly and collect
//! the `COPYUID` mapping.

use std::fmt;
use std::time::Duration;

use async_imap::imap_proto::{Response, ResponseCode, Status, UidSetMember};
use async_imap::Session;
use futures::StreamExt;
use tokio::io::{AsyncRead, AsyncWrite};

/// `(source_uid, destination_uid)` pairs reported by the server.
pub type UidMap = Vec<(u32, u32)>;

/// Why a tagged command failed.
#[derive(Debug)]
pub enum CmdError {
    /// Server answered `NO` / `BAD` (the command was understood and refused).
    Rejected(String),
    /// Network / protocol / timeout failure — outcome on the server unknown.
    Transport(String),
}

impl fmt::Display for CmdError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CmdError::Rejected(m) => write!(f, "{m}"),
            CmdError::Transport(m) => write!(f, "{m}"),
        }
    }
}

/// Quote a mailbox name as an IMAP quoted string.
pub fn quote_mailbox(name: &str) -> String {
    format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""))
}

fn expand(set: &[UidSetMember]) -> Vec<u32> {
    let mut out = Vec::new();
    for m in set {
        match m {
            UidSetMember::Uid(u) => out.push(*u),
            UidSetMember::UidRange(r) => out.extend(r.clone()),
        }
    }
    out
}

/// Pair up the source and destination sets of a `COPYUID` response code.
/// RFC 4315: the n-th UID of the source set corresponds to the n-th UID of
/// the destination set. Mismatched lengths mean we can't trust the mapping.
pub fn copyuid_pairs(src: &[UidSetMember], dst: &[UidSetMember]) -> UidMap {
    let s = expand(src);
    let d = expand(dst);
    if s.len() != d.len() {
        return Vec::new();
    }
    s.into_iter().zip(d).collect()
}

/// Run a tagged command and collect any `COPYUID` codes (tagged or untagged).
async fn run_collecting_copyuid<T>(
    session: &mut Session<T>,
    command: &str,
    timeout: Duration,
) -> Result<UidMap, CmdError>
where
    T: AsyncRead + AsyncWrite + Unpin + fmt::Debug + Send,
{
    let fut = async {
        let id = session
            .run_command(command)
            .await
            .map_err(|e| CmdError::Transport(format!("{command}: {e}")))?;
        let mut pairs: UidMap = Vec::new();
        loop {
            let resp = match session.read_response().await {
                Some(Ok(r)) => r,
                Some(Err(e)) => return Err(CmdError::Transport(format!("{command}: {e}"))),
                None => return Err(CmdError::Transport(format!("{command}: connection lost"))),
            };
            match resp.parsed() {
                Response::Done { tag, status, code, information } => {
                    if let Some(ResponseCode::CopyUid(_, s, d)) = code {
                        pairs.extend(copyuid_pairs(s, d));
                    }
                    if *tag == id {
                        return match status {
                            Status::Ok => Ok(pairs),
                            other => Err(CmdError::Rejected(format!(
                                "{command}: {other:?} {}",
                                information.as_deref().unwrap_or("")
                            ))),
                        };
                    }
                }
                Response::Data { status: Status::Ok, code: Some(ResponseCode::CopyUid(_, s, d)), .. } => {
                    pairs.extend(copyuid_pairs(s, d));
                }
                _ => {}
            }
        }
    };
    match tokio::time::timeout(timeout, fut).await {
        Ok(r) => r,
        Err(_) => Err(CmdError::Transport(format!(
            "{command} timed out after {}s",
            timeout.as_secs()
        ))),
    }
}

/// Capabilities relevant to moving. `None` if CAPABILITY itself failed.
async fn move_caps<T>(session: &mut Session<T>, timeout: Duration) -> Option<(bool, bool)>
where
    T: AsyncRead + AsyncWrite + Unpin + fmt::Debug + Send,
{
    match tokio::time::timeout(timeout, session.capabilities()).await {
        Ok(Ok(c)) => Some((c.has_str("MOVE"), c.has_str("UIDPLUS"))),
        _ => None,
    }
}

/// Expunge exactly `uid_set` (UIDPLUS `UID EXPUNGE`); without UIDPLUS fall
/// back to a plain `EXPUNGE` (RFC 3501 — removes every `\Deleted` message in
/// the selected mailbox, which is what the server would do on close anyway).
pub async fn expunge_uids<T>(
    session: &mut Session<T>,
    uid_set: &str,
    uidplus: bool,
    timeout: Duration,
) -> Result<(), String>
where
    T: AsyncRead + AsyncWrite + Unpin + fmt::Debug + Send,
{
    let fut = async {
        if uidplus {
            let stream = session
                .uid_expunge(uid_set)
                .await
                .map_err(|e| format!("UID EXPUNGE failed: {e}"))?;
            let _: Vec<_> = stream.collect().await;
        } else {
            let stream = session
                .expunge()
                .await
                .map_err(|e| format!("EXPUNGE failed: {e}"))?;
            let _: Vec<_> = stream.collect().await;
        }
        Ok::<_, String>(())
    };
    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| format!("EXPUNGE timed out after {}s", timeout.as_secs()))?
}

/// Whether the server advertises UIDPLUS (false if CAPABILITY fails).
pub async fn has_uidplus<T>(session: &mut Session<T>, timeout: Duration) -> bool
where
    T: AsyncRead + AsyncWrite + Unpin + fmt::Debug + Send,
{
    move_caps(session, timeout).await.map(|(_, u)| u).unwrap_or(false)
}

/// Move `uid_set` from the currently selected mailbox to `dest`.
///
/// Uses `UID MOVE` (RFC 6851) when advertised, otherwise `UID COPY` +
/// `\Deleted` + `UID EXPUNGE`. Returns the `COPYUID` mapping (empty when
/// the server doesn't send one). A transport failure/timeout is returned as
/// an error and never followed by the COPY fallback, because the MOVE may
/// already have happened.
pub async fn move_selected<T>(
    session: &mut Session<T>,
    uid_set: &str,
    dest: &str,
    timeout: Duration,
) -> Result<UidMap, String>
where
    T: AsyncRead + AsyncWrite + Unpin + fmt::Debug + Send,
{
    let caps = move_caps(session, timeout).await;
    let (has_move, uidplus) = caps.unwrap_or((true, false));
    let quoted = quote_mailbox(dest);

    if has_move {
        match run_collecting_copyuid(session, &format!("UID MOVE {uid_set} {quoted}"), timeout).await {
            Ok(map) => return Ok(map),
            // Only fall back when we merely guessed MOVE support.
            Err(CmdError::Rejected(e)) if caps.is_none() => {
                log::warn!("UID MOVE rejected ({e}); falling back to COPY + EXPUNGE");
            }
            Err(e) => return Err(format!("UID MOVE failed: {e}")),
        }
    }

    let map = run_collecting_copyuid(session, &format!("UID COPY {uid_set} {quoted}"), timeout)
        .await
        .map_err(|e| format!("UID COPY failed: {e}"))?;

    let store = async {
        let stream = session
            .uid_store(uid_set, "+FLAGS.SILENT (\\Deleted)")
            .await
            .map_err(|e| format!("UID STORE +Deleted failed: {e}"))?;
        let _: Vec<_> = stream.collect().await;
        Ok::<_, String>(())
    };
    tokio::time::timeout(timeout, store)
        .await
        .map_err(|_| format!("UID STORE +Deleted timed out after {}s", timeout.as_secs()))??;

    expunge_uids(session, uid_set, uidplus, timeout).await?;
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairs_ranges_and_single_uids_in_order() {
        let src = vec![UidSetMember::UidRange(10..=12), UidSetMember::Uid(20)];
        let dst = vec![UidSetMember::Uid(100), UidSetMember::UidRange(101..=103)];
        assert_eq!(copyuid_pairs(&src, &dst), vec![(10, 100), (11, 101), (12, 102), (20, 103)]);
    }

    #[test]
    fn mismatched_lengths_give_no_mapping() {
        let src = vec![UidSetMember::UidRange(1..=3)];
        let dst = vec![UidSetMember::Uid(7)];
        assert!(copyuid_pairs(&src, &dst).is_empty());
    }

    #[test]
    fn quotes_mailbox_names() {
        assert_eq!(quote_mailbox("Archive"), "\"Archive\"");
        assert_eq!(quote_mailbox("Trash.[object Object]"), "\"Trash.[object Object]\"");
        assert_eq!(quote_mailbox("a\"b\\c"), "\"a\\\"b\\\\c\"");
    }
}
