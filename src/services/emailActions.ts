import { useUIStore } from "@/stores/uiStore";
import { useThreadStore } from "@/stores/threadStore";
import { getEmailProvider } from "@/services/email/providerFactory";
import { enqueuePendingOperation } from "@/services/db/pendingOperations";
import { classifyError } from "@/utils/networkErrors";
import { getDb } from "@/services/db/connection";
import { navigateToThread, getSelectedThreadId } from "@/router/navigate";

// ---------------------------------------------------------------------------
// Action types
// ---------------------------------------------------------------------------

export type EmailAction =
  | { type: "archive"; threadId: string; messageIds: string[] }
  | { type: "trash"; threadId: string; messageIds: string[] }
  | { type: "permanentDelete"; threadId: string; messageIds: string[] }
  | {
      type: "markRead";
      threadId: string;
      messageIds: string[];
      read: boolean;
    }
  | {
      type: "star";
      threadId: string;
      messageIds: string[];
      starred: boolean;
    }
  | {
      type: "spam";
      threadId: string;
      messageIds: string[];
      isSpam: boolean;
    }
  | {
      type: "moveToFolder";
      threadId: string;
      messageIds: string[];
      folderPath: string;
    }
  | { type: "addLabel"; threadId: string; labelId: string }
  | { type: "removeLabel"; threadId: string; labelId: string }
  | {
      type: "sendMessage";
      rawBase64Url: string;
      threadId?: string;
    }
  | {
      type: "createDraft";
      rawBase64Url: string;
      threadId?: string;
    }
  | {
      type: "updateDraft";
      draftId: string;
      rawBase64Url: string;
      threadId?: string;
    }
  | { type: "deleteDraft"; draftId: string };

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface ActionResult {
  success: boolean;
  queued?: boolean;
  error?: string;
  data?: unknown;
}

// ---------------------------------------------------------------------------
// Optimistic UI helpers
// ---------------------------------------------------------------------------

function getNextThreadId(currentId: string): string | null {
  // Only auto-advance if the removed thread is the one being viewed
  const selectedId = getSelectedThreadId();
  if (selectedId !== currentId) return null;
  const { threads } = useThreadStore.getState();
  const idx = threads.findIndex((t) => t.id === currentId);
  if (idx === -1) return null;
  // Prefer next thread, fall back to previous
  const next = threads[idx + 1];
  if (next) return next.id;
  const prev = threads[idx - 1];
  if (prev) return prev.id;
  return null;
}

function applyOptimisticUpdate(action: EmailAction): void {
  const store = useThreadStore.getState();
  switch (action.type) {
    case "archive":
    case "trash":
    case "permanentDelete":
    case "spam":
    case "moveToFolder": {
      const nextId = getNextThreadId(action.threadId);
      store.removeThread(action.threadId);
      if (nextId) {
        navigateToThread(nextId);
      }
      break;
    }
    case "markRead":
      store.updateThread(action.threadId, { isRead: action.read });
      break;
    case "star":
      store.updateThread(action.threadId, { isStarred: action.starred });
      break;
    case "addLabel":
    case "removeLabel":
    case "sendMessage":
    case "createDraft":
    case "updateDraft":
    case "deleteDraft":
      // No universal optimistic update for these
      break;
  }
}

function revertOptimisticUpdate(action: EmailAction): void {
  const store = useThreadStore.getState();
  switch (action.type) {
    case "markRead":
      store.updateThread(action.threadId, { isRead: !action.read });
      break;
    case "star":
      store.updateThread(action.threadId, { isStarred: !action.starred });
      break;
    // For removes (archive/trash/spam/move), we can't easily restore the thread
    // to the list from here. The next sync will fix it.
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Local DB updates (so offline reads reflect changes)
// ---------------------------------------------------------------------------

async function applyLocalDbUpdate(
  accountId: string,
  action: EmailAction,
): Promise<void> {
  const db = await getDb();
  switch (action.type) {
    case "markRead":
      await db.execute(
        "UPDATE threads SET is_read = $1 WHERE account_id = $2 AND id = $3",
        [action.read ? 1 : 0, accountId, action.threadId],
      );
      await db.execute(
        "UPDATE messages SET is_read = $1 WHERE account_id = $2 AND thread_id = $3",
        [action.read ? 1 : 0, accountId, action.threadId],
      );
      if (action.read) {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'UNREAD'",
          [accountId, action.threadId],
        );
      } else {
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'UNREAD')",
          [accountId, action.threadId],
        );
      }
      break;
    case "star":
      await db.execute(
        "UPDATE threads SET is_starred = $1 WHERE account_id = $2 AND id = $3",
        [action.starred ? 1 : 0, accountId, action.threadId],
      );
      if (action.starred) {
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'STARRED')",
          [accountId, action.threadId],
        );
      } else {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'STARRED'",
          [accountId, action.threadId],
        );
      }
      break;
    case "archive":
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
        [accountId, action.threadId],
      );
      break;
    case "trash":
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
        [accountId, action.threadId],
      );
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'TRASH')",
        [accountId, action.threadId],
      );
      break;
    case "permanentDelete":
      await db.execute(
        "DELETE FROM threads WHERE account_id = $1 AND id = $2",
        [accountId, action.threadId],
      );
      break;
    case "spam":
      if (action.isSpam) {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
          [accountId, action.threadId],
        );
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'SPAM')",
          [accountId, action.threadId],
        );
      } else {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'SPAM'",
          [accountId, action.threadId],
        );
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'INBOX')",
          [accountId, action.threadId],
        );
      }
      break;
    case "moveToFolder": {
      // Mirror the folder move in the thread's labels (IMAP folders are labels).
      const dest = await db.select<{ id: string }[]>(
        "SELECT id FROM labels WHERE account_id = $1 AND (id = $2 OR imap_folder_path = $2) LIMIT 1",
        [accountId, action.folderPath],
      );
      const destLabel = dest[0]?.id ?? action.folderPath;
      if (destLabel !== "INBOX") {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
          [accountId, action.threadId],
        );
      }
      if (dest.length > 0) {
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
          [accountId, action.threadId, destLabel],
        );
      }
      break;
    }
    case "addLabel":
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
        [accountId, action.threadId, action.labelId],
      );
      break;
    case "removeLabel":
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = $3",
        [accountId, action.threadId, action.labelId],
      );
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Core execution
// ---------------------------------------------------------------------------

function getResourceId(action: EmailAction): string {
  if ("threadId" in action && action.threadId) return action.threadId;
  if ("draftId" in action) return action.draftId;
  return crypto.randomUUID();
}

function actionToParams(action: EmailAction): Record<string, unknown> {
  // Strip the type field — it's stored separately as operation_type
  const { type: _, ...rest } = action;
  return rest;
}

async function executeViaProvider(
  accountId: string,
  action: EmailAction,
): Promise<unknown> {
  const provider = await getEmailProvider(accountId);
  switch (action.type) {
    case "archive":
      return provider.archive(action.threadId, action.messageIds);
    case "trash":
      return provider.trash(action.threadId, action.messageIds);
    case "permanentDelete":
      return provider.permanentDelete(action.threadId, action.messageIds);
    case "markRead":
      return provider.markRead(
        action.threadId,
        action.messageIds,
        action.read,
      );
    case "star":
      return provider.star(
        action.threadId,
        action.messageIds,
        action.starred,
      );
    case "spam":
      return provider.spam(
        action.threadId,
        action.messageIds,
        action.isSpam,
      );
    case "moveToFolder":
      return provider.moveToFolder(
        action.threadId,
        action.messageIds,
        action.folderPath,
      );
    case "addLabel":
      return provider.addLabel(action.threadId, action.labelId);
    case "removeLabel":
      return provider.removeLabel(action.threadId, action.labelId);
    case "sendMessage":
      return provider.sendMessage(action.rawBase64Url, action.threadId);
    case "createDraft":
      return provider.createDraft(action.rawBase64Url, action.threadId);
    case "updateDraft":
      return provider.updateDraft(
        action.draftId,
        action.rawBase64Url,
        action.threadId,
      );
    case "deleteDraft":
      return provider.deleteDraft(action.draftId);
  }
}

const MESSAGE_ACTIONS = new Set<EmailAction["type"]>([
  "archive",
  "trash",
  "permanentDelete",
  "markRead",
  "star",
  "spam",
  "moveToFolder",
]);

/**
 * Callers usually only know the thread, and pass `messageIds: []`. Gmail
 * acts on the thread id, but IMAP acts on individual messages — with an
 * empty list every IMAP action used to be a silent no-op on the server (only
 * the local DB changed). Resolve the thread's messages (oldest → newest)
 * before the local update, which may delete them (permanentDelete cascades).
 */
export async function withResolvedMessageIds(
  accountId: string,
  action: EmailAction,
): Promise<EmailAction> {
  if (!MESSAGE_ACTIONS.has(action.type) || !("messageIds" in action)) return action;
  if (action.messageIds.length > 0) return action;
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    "SELECT id FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date ASC, id ASC",
    [accountId, action.threadId],
  );
  return { ...action, messageIds: rows.map((r) => r.id) };
}

interface LocalSnapshot {
  labels: string[];
  isRead: number | null;
  isStarred: number | null;
}

async function snapshotThread(accountId: string, threadId: string): Promise<LocalSnapshot | null> {
  try {
    const db = await getDb();
    const labels = await db.select<{ label_id: string }[]>(
      "SELECT label_id FROM thread_labels WHERE account_id = $1 AND thread_id = $2",
      [accountId, threadId],
    );
    const t = await db.select<{ is_read: number; is_starred: number }[]>(
      "SELECT is_read, is_starred FROM threads WHERE account_id = $1 AND id = $2",
      [accountId, threadId],
    );
    return {
      labels: labels.map((l) => l.label_id),
      isRead: t[0]?.is_read ?? null,
      isStarred: t[0]?.is_starred ?? null,
    };
  } catch {
    return null;
  }
}

/** Undo the local DB change of an action the server refused. */
async function restoreThread(accountId: string, threadId: string, snap: LocalSnapshot): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2",
    [accountId, threadId],
  );
  for (const label of snap.labels) {
    await db.execute(
      "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
      [accountId, threadId, label],
    );
  }
  if (snap.isRead !== null && snap.isStarred !== null) {
    await db.execute(
      "UPDATE threads SET is_read = $1, is_starred = $2 WHERE account_id = $3 AND id = $4",
      [snap.isRead, snap.isStarred, accountId, threadId],
    );
    await db.execute(
      "UPDATE messages SET is_read = $1 WHERE account_id = $2 AND thread_id = $3",
      [snap.isRead, accountId, threadId],
    );
  }
}

/** Tell the user an action did not reach the server (App shows it in the status bar). */
export function reportActionError(message: string): void {
  try {
    window.dispatchEvent(new CustomEvent("velo-action-error", { detail: { message } }));
  } catch {
    // non-DOM environment
  }
}

const ACTION_LABELS: Partial<Record<EmailAction["type"], string>> = {
  archive: "Archive",
  trash: "Delete",
  permanentDelete: "Permanent delete",
  markRead: "Mark read/unread",
  star: "Star",
  spam: "Spam",
  moveToFolder: "Move",
  addLabel: "Add label",
  removeLabel: "Remove label",
};

export async function executeEmailAction(
  accountId: string,
  requested: EmailAction,
): Promise<ActionResult> {
  // 0. Resolve which messages the action applies to (and snapshot the local
  //    state so a refused action can be rolled back locally).
  let action = requested;
  try {
    action = await withResolvedMessageIds(accountId, requested);
  } catch (err) {
    console.warn("Resolving message ids failed:", err);
  }
  const snapshot =
    "threadId" in action && action.threadId && action.type !== "permanentDelete"
      ? await snapshotThread(accountId, action.threadId)
      : null;

  // 1. Optimistic UI update
  applyOptimisticUpdate(action);

  // 2. Local DB update
  try {
    await applyLocalDbUpdate(accountId, action);
  } catch (err) {
    console.warn("Local DB update failed:", err);
  }

  // 3. If offline, queue
  if (!useUIStore.getState().isOnline) {
    await enqueuePendingOperation(
      accountId,
      action.type,
      getResourceId(action),
      actionToParams(action),
    );
    return { success: true, queued: true };
  }

  // 4. Try online execution
  try {
    const data = await executeViaProvider(accountId, action);
    return { success: true, data };
  } catch (err) {
    const classified = classifyError(err);

    if (classified.isRetryable) {
      // Queue for retry
      await enqueuePendingOperation(
        accountId,
        action.type,
        getResourceId(action),
        actionToParams(action),
      );
      return { success: true, queued: true };
    }

    // Permanent error — revert optimistic + local DB update and tell the user
    revertOptimisticUpdate(action);
    if (snapshot && "threadId" in action && action.threadId) {
      try {
        await restoreThread(accountId, action.threadId, snapshot);
        window.dispatchEvent(new Event("velo-sync-done")); // refresh lists
      } catch (restoreErr) {
        console.warn("Restoring local state failed:", restoreErr);
      }
    }
    console.error(`Email action ${action.type} failed permanently:`, err);
    reportActionError(
      `${ACTION_LABELS[action.type] ?? action.type} failed on the server: ${classified.message}`,
    );
    return { success: false, error: classified.message };
  }
}

// ---------------------------------------------------------------------------
// Execute a queued operation (used by queue processor)
// ---------------------------------------------------------------------------

export async function executeQueuedAction(
  accountId: string,
  operationType: string,
  params: Record<string, unknown>,
): Promise<void> {
  const action = await withResolvedMessageIds(
    accountId,
    { type: operationType, ...params } as EmailAction,
  );
  await executeViaProvider(accountId, action);
}

// ---------------------------------------------------------------------------
// Convenience wrappers
// ---------------------------------------------------------------------------

export function archiveThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "archive",
    threadId,
    messageIds,
  });
}

export function trashThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "trash",
    threadId,
    messageIds,
  });
}

export function permanentDeleteThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "permanentDelete",
    threadId,
    messageIds,
  });
}

// Latest requested read state per thread, while that request is still being
// written. A bulk mark-read shows its result for the whole selection at once
// but writes the threads one after another, so until a thread's turn comes:
//  - a list reload from the DB must keep showing the requested state, and
//  - a newer read/unread request for that thread must win over the queued one.
const readIntents = new Map<string, { seq: number; read: boolean }>();
let readIntentSeq = 0;

/** Record `read` as the latest requested state for the threads; returns the claim id. */
export function claimReadIntent(threadIds: Iterable<string>, read: boolean): number {
  const seq = ++readIntentSeq;
  for (const id of threadIds) readIntents.set(id, { seq, read });
  return seq;
}

/** True while no newer read/unread request has replaced claim `seq` for the thread. */
export function isReadIntentCurrent(threadId: string, seq: number): boolean {
  return readIntents.get(threadId)?.seq === seq;
}

/** Drop the claim once its write settled (no-op when a newer request took over). */
export function releaseReadIntent(threadId: string, seq: number): void {
  if (readIntents.get(threadId)?.seq === seq) readIntents.delete(threadId);
}

/** Requested-but-not-yet-written read state of a thread, if any. */
export function getPendingReadState(threadId: string): boolean | undefined {
  return readIntents.get(threadId)?.read;
}

export function markThreadRead(
  accountId: string,
  threadId: string,
  messageIds: string[],
  read: boolean,
): Promise<ActionResult> {
  const seq = claimReadIntent([threadId], read);
  return executeEmailAction(accountId, {
    type: "markRead",
    threadId,
    messageIds,
    read,
  }).finally(() => releaseReadIntent(threadId, seq));
}

/**
 * Set several threads (possibly from different accounts) to the same read
 * state. The new state shows for all of them at once; the writes then run one
 * after another per account. A thread that gets a newer read/unread request
 * before its turn is skipped, so the newer request wins.
 */
export async function markThreadsRead(
  threadsByAccount: Map<string, string[]>,
  read: boolean,
): Promise<void> {
  const allIds = [...threadsByAccount.values()].flat();
  if (allIds.length === 0) return;
  const seq = claimReadIntent(allIds, read);
  const { updateThread } = useThreadStore.getState();
  for (const id of allIds) updateThread(id, { isRead: read });
  try {
    await Promise.all(
      [...threadsByAccount].map(async ([accountId, ids]) => {
        for (const id of ids) {
          if (!isReadIntentCurrent(id, seq)) continue;
          try {
            await markThreadRead(accountId, id, [], read);
          } catch (err) {
            console.error(`Mark ${read ? "read" : "unread"} failed for ${id}:`, err);
          }
        }
      }),
    );
  } finally {
    for (const id of allIds) releaseReadIntent(id, seq);
  }
}

export function starThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
  starred: boolean,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "star",
    threadId,
    messageIds,
    starred,
  });
}

export function spamThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
  isSpam: boolean,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "spam",
    threadId,
    messageIds,
    isSpam,
  });
}

export function moveThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
  folderPath: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "moveToFolder",
    threadId,
    messageIds,
    folderPath,
  });
}

export function addThreadLabel(
  accountId: string,
  threadId: string,
  labelId: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "addLabel",
    threadId,
    labelId,
  });
}

export function removeThreadLabel(
  accountId: string,
  threadId: string,
  labelId: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "removeLabel",
    threadId,
    labelId,
  });
}

export async function sendEmail(
  accountId: string,
  rawBase64Url: string,
  threadId?: string,
): Promise<ActionResult> {
  const result = await executeEmailAction(accountId, {
    type: "sendMessage",
    rawBase64Url,
    threadId,
  });

  // Notify the UI to refresh (so sent message appears in Sent folder)
  if (result.success) {
    window.dispatchEvent(new Event("velo-sync-done"));
  }

  return result;
}

export function createDraft(
  accountId: string,
  rawBase64Url: string,
  threadId?: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "createDraft",
    rawBase64Url,
    threadId,
  });
}

export function updateDraft(
  accountId: string,
  draftId: string,
  rawBase64Url: string,
  threadId?: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "updateDraft",
    draftId,
    rawBase64Url,
    threadId,
  });
}

export function deleteDraft(
  accountId: string,
  draftId: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, { type: "deleteDraft", draftId });
}
