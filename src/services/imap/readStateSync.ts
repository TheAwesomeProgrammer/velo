import { getDb } from "../db/connection";
import { getPendingReadState, wasReadStateRequestedSince } from "../readIntents";

/**
 * Mail read in another client.
 *
 * Delta sync only fetches messages newer than `last_uid`, so on its own a
 * message read on a phone would stay unread here forever. For folders that
 * hold unread mail locally, the delta check also asks the server which
 * messages are unread; whatever is no longer among them was read, moved or
 * deleted elsewhere and is marked read here.
 *
 * One direction only: older versions marked mail read locally without telling
 * an IMAP server, so copying "unread" back would revive long-read mail.
 */

/** Ids per statement, well below SQLite's bound-variable limit. */
const ID_CHUNK = 400;
/** A read/unread request this recent may not have reached the server yet. */
const LOCAL_CHANGE_GRACE_MS = 30_000;

export interface UnreadLocalMessage {
  id: string;
  thread_id: string;
  imap_folder: string;
  imap_uid: number;
}

/** Locally unread IMAP messages of an account, by folder. */
export async function getUnreadByFolder(accountId: string): Promise<Map<string, UnreadLocalMessage[]>> {
  const byFolder = new Map<string, UnreadLocalMessage[]>();
  try {
    const db = await getDb();
    const rows = await db.select<UnreadLocalMessage[]>(
      `SELECT id, thread_id, imap_folder, imap_uid FROM messages
       WHERE account_id = $1 AND is_read = 0 AND imap_folder IS NOT NULL AND imap_uid IS NOT NULL`,
      [accountId],
    );
    for (const row of rows) {
      const list = byFolder.get(row.imap_folder);
      if (list) list.push(row);
      else byFolder.set(row.imap_folder, [row]);
    }
  } catch (err) {
    console.warn("[readStateSync] Could not list unread messages:", err);
  }
  return byFolder;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, (_, i) => `$${i + 2}`).join(", ");
}

/**
 * Mark messages read that are no longer unread on the server.
 * `candidates` must have been listed before the server was asked at
 * `checkedAt`. Returns how many messages changed.
 */
export async function applyReadElsewhere(
  accountId: string,
  candidates: UnreadLocalMessage[],
  lastUid: number,
  unseenUids: number[],
  checkedAt: number,
): Promise<number> {
  const unseen = new Set(unseenUids);
  const read = candidates.filter((m) => m.imap_uid <= lastUid && !unseen.has(m.imap_uid));
  if (read.length === 0) return 0;

  const db = await getDb();
  const queued = await db.select<{ resource_id: string }[]>(
    "SELECT DISTINCT resource_id FROM pending_operations WHERE account_id = $1 AND status = 'pending'",
    [accountId],
  );
  const busy = new Set(queued.map((q) => q.resource_id));
  const settled = read.filter(
    (m) =>
      !busy.has(m.thread_id) &&
      getPendingReadState(m.thread_id) === undefined &&
      !wasReadStateRequestedSince(m.thread_id, checkedAt - LOCAL_CHANGE_GRACE_MS),
  );

  for (let i = 0; i < settled.length; i += ID_CHUNK) {
    const chunk = settled.slice(i, i + ID_CHUNK);
    await db.execute(
      `UPDATE messages SET is_read = 1 WHERE account_id = $1 AND id IN (${placeholders(chunk.length)})`,
      [accountId, ...chunk.map((m) => m.id)],
    );
    const threadIds = [...new Set(chunk.map((m) => m.thread_id))];
    await db.execute(
      `UPDATE threads SET is_read = 1
       WHERE account_id = $1 AND id IN (${placeholders(threadIds.length)})
         AND NOT EXISTS (SELECT 1 FROM messages m
                         WHERE m.account_id = threads.account_id AND m.thread_id = threads.id AND m.is_read = 0)`,
      [accountId, ...threadIds],
    );
    await db.execute(
      `DELETE FROM thread_labels
       WHERE account_id = $1 AND label_id = 'UNREAD' AND thread_id IN (${placeholders(threadIds.length)})
         AND EXISTS (SELECT 1 FROM threads t
                     WHERE t.account_id = thread_labels.account_id AND t.id = thread_labels.thread_id AND t.is_read = 1)`,
      [accountId, ...threadIds],
    );
  }
  return settled.length;
}
