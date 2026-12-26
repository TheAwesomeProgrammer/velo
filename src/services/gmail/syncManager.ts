import { getGmailClient } from "./tokenManager";
import { initialSync, deltaSync, type SyncProgress } from "./sync";
import { getAccount, clearAccountHistoryId } from "../db/accounts";
import { getSetting } from "../db/settings";
import { getThreadCountForAccount, deleteAllThreadsForAccount } from "../db/threads";
import { deleteAllMessagesForAccount } from "../db/messages";
import { imapInitialSync, imapDeltaSync } from "../imap/imapSync";
import type { ParsedMessage } from "./messageParser";
import { clearAllFolderSyncStates } from "../db/folderSyncState";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { hasCalendarSupport, getCalendarProvider } from "../calendar/providerFactory";
import { getVisibleCalendars, upsertCalendar, updateCalendarSyncToken } from "../db/calendars";
import { upsertCalendarEvent, deleteEventByRemoteId } from "../db/calendarEvents";
import { notifyNewImapMessages } from "../imap/imapNotifications";
import { startImapIdle, stopImapIdle } from "../imap/imapIdle";

// Fallback poll. IMAP INBOX changes are pushed instantly via IDLE (imapIdle.ts);
// this catches other folders, servers without IDLE and Gmail API accounts.
const SYNC_INTERVAL_MS = 60_000;

/** Map IMAP sync phases to the SyncProgress phases the UI understands. */
function mapImapPhase(phase: string): "labels" | "threads" | "messages" | "done" {
  if (phase === "folders") return "labels";
  if (phase === "threading" || phase === "storing_threads") return "threads";
  if (phase === "messages") return "messages";
  if (phase === "done") return "done";
  return phase as "labels" | "threads" | "messages" | "done";
}

let syncTimer: ReturnType<typeof setInterval> | null = null;

/**
 * In-flight sync lanes ("full:<id>", "inbox:<id>"). Accounts sync
 * independently and in parallel, so one huge (or stalled) mailbox never blocks
 * the others; within an account the INBOX lane runs beside the full sync (the
 * full sync leaves the INBOX to it). DB writes are serialised centrally in
 * db/connection.ts, so parallel syncs are safe.
 */
const inFlight = new Map<string, Promise<unknown>>();
/** Lanes that were requested again while already running. */
const rerunRequested = new Set<string>();

export type SyncStatusCallback = (
  accountId: string,
  status: "syncing" | "done" | "error",
  progress?: SyncProgress,
  error?: string,
) => void;

let statusCallback: SyncStatusCallback | null = null;

export function onSyncStatus(cb: SyncStatusCallback): () => void {
  statusCallback = cb;
  return () => {
    statusCallback = null;
  };
}

/**
 * Run a sync for a single Gmail API account (initial or delta).
 */
async function syncGmailAccount(accountId: string): Promise<void> {
  const client = await getGmailClient(accountId);
  const account = await getAccount(accountId);

  if (!account) {
    throw new Error("Account not found");
  }

  const syncPeriodStr = await getSetting("sync_period_days");
  const syncDays = parseInt(syncPeriodStr ?? "365", 10) || 365;

  if (account.history_id) {
    // Delta sync
    try {
      await deltaSync(client, accountId, account.history_id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err ?? "");
      if (message === "HISTORY_EXPIRED") {
        // Fallback to full sync
        await initialSync(client, accountId, syncDays, (progress) => {
          statusCallback?.(accountId, "syncing", progress);
        });
      } else {
        throw err;
      }
    }
  } else {
    // First time — full initial sync
    await initialSync(client, accountId, syncDays, (progress) => {
      statusCallback?.(accountId, "syncing", progress);
    });
  }
}

/** Desktop notifications for newly arrived inbox mail (never for the initial historical sync). */
async function notifyNew(accountId: string, messages: ParsedMessage[] | undefined): Promise<void> {
  if (!messages?.length) return;
  try {
    await notifyNewImapMessages(accountId, messages);
  } catch (err) {
    console.warn(`[syncManager] Failed to send IMAP notifications for ${accountId}:`, err);
  }
}

/**
 * INBOX-only delta sync (one IMAP connection, no folder LIST), serialised per
 * account in its own lane so it never waits behind a full sync of the other
 * folders. Used for IDLE pushes and as the first step of every account sync.
 * Refreshes the UI as soon as anything new is stored. Returns the number of
 * messages stored.
 */
function syncImapInbox(accountId: string): Promise<number> {
  return runLane(`inbox:${accountId}`, async () => {
    const account = await getAccount(accountId);
    if (!account?.history_id || account.provider !== "imap") return 0;
    if (account.auth_method === "oauth2") await ensureFreshToken(account);
    const syncDays = parseInt((await getSetting("sync_period_days")) ?? "365", 10) || 365;

    const result = await imapDeltaSync(accountId, syncDays, "inbox");
    if (result.messages.length > 0 || result.readElsewhere) {
      window.dispatchEvent(new Event("velo-sync-done"));
      await notifyNew(accountId, result.newInboxMessages);
    }
    return result.messages.length;
  });
}

/**
 * Run a sync for a single IMAP account (initial or delta).
 */
async function syncImapAccount(accountId: string): Promise<void> {
  const account = await getAccount(accountId);

  if (!account) {
    throw new Error("Account not found");
  }

  // Refresh OAuth2 token before syncing (if applicable)
  if (account.auth_method === "oauth2") {
    await ensureFreshToken(account);
  }

  const syncPeriodStr = await getSetting("sync_period_days");
  const syncDays = parseInt(syncPeriodStr ?? "365", 10) || 365;

  if (account.history_id) {
    // Delta sync — IMAP uses folder-level UID tracking.
    // INBOX first, in its own lane, so new mail is stored and shown before
    // the (much slower) pass over every other folder starts.
    const inboxCount = await syncImapInbox(accountId).catch((err) => {
      // The other folders still sync; the error surfaces if they fail too.
      console.warn(`[syncManager] INBOX sync failed for ${accountId}:`, err);
      return -1;
    });
    const result = await imapDeltaSync(accountId, syncDays, "exceptInbox");
    await notifyNew(accountId, result.newInboxMessages);

    // Recovery: if delta sync found nothing new but the DB has no threads,
    // the previous initial sync likely failed or stored data incorrectly.
    // Force a full re-sync to recover.
    if (result.messages.length === 0 && inboxCount === 0) {
      const threadCount = await getThreadCountForAccount(accountId);
      if (threadCount === 0) {
        console.warn(`[syncManager] IMAP delta sync returned 0 new messages and DB has 0 threads for ${accountId} — forcing full re-sync`);
        await clearAccountHistoryId(accountId);
        await clearAllFolderSyncStates(accountId);
        await imapInitialSync(accountId, syncDays, (progress) => {
          statusCallback?.(accountId, "syncing", {
            phase: mapImapPhase(progress.phase),
            current: progress.current,
            total: progress.total,
          });
        });
      }
    }
  } else {
    // First time — full initial sync
    await imapInitialSync(accountId, syncDays, (progress) => {
      statusCallback?.(accountId, "syncing", {
        phase: mapImapPhase(progress.phase),
        current: progress.current,
        total: progress.total,
      });
    });
  }
}

/**
 * Sync calendars for a single account via the CalendarProvider abstraction.
 * Discovers calendars, syncs events for each visible calendar, stores results in DB.
 */
async function syncCalendarForAccount(accountId: string): Promise<void> {
  try {
    const supported = await hasCalendarSupport(accountId);
    if (!supported) return;

    const provider = await getCalendarProvider(accountId);

    // Discover/update calendars
    const calendarInfos = await provider.listCalendars();
    for (const cal of calendarInfos) {
      await upsertCalendar({
        accountId,
        provider: provider.type,
        remoteId: cal.remoteId,
        displayName: cal.displayName,
        color: cal.color,
        isPrimary: cal.isPrimary,
      });
    }

    // Sync events for each visible calendar
    const visibleCals = await getVisibleCalendars(accountId);
    for (const cal of visibleCals) {
      try {
        const syncResult = await provider.syncEvents(cal.remote_id, cal.sync_token ?? undefined);

        // Upsert created/updated events
        for (const event of [...syncResult.created, ...syncResult.updated]) {
          await upsertCalendarEvent({
            accountId,
            googleEventId: event.remoteEventId,
            summary: event.summary,
            description: event.description,
            location: event.location,
            startTime: event.startTime,
            endTime: event.endTime,
            isAllDay: event.isAllDay,
            status: event.status,
            organizerEmail: event.organizerEmail,
            attendeesJson: event.attendeesJson,
            htmlLink: event.htmlLink,
            calendarId: cal.id,
            remoteEventId: event.remoteEventId,
            etag: event.etag,
            icalData: event.icalData,
            uid: event.uid,
          });
        }

        // Delete removed events
        for (const remoteId of syncResult.deletedRemoteIds) {
          await deleteEventByRemoteId(cal.id, remoteId);
        }

        // Update sync token
        if (syncResult.newSyncToken || syncResult.newCtag) {
          await updateCalendarSyncToken(cal.id, syncResult.newSyncToken, syncResult.newCtag);
        }
      } catch (err) {
        console.warn(`[syncManager] Calendar sync failed for ${cal.display_name ?? cal.remote_id}:`, err);
      }
    }

    // Emit event for UI update
    window.dispatchEvent(new CustomEvent("velo-calendar-sync-done"));
  } catch (err) {
    console.warn(`[syncManager] Calendar sync failed for account ${accountId}:`, err);
  }
}

/**
 * Run a sync for a single account (initial or delta).
 * Routes to Gmail or IMAP sync based on account provider.
 */
async function syncAccountInternal(accountId: string): Promise<void> {
  try {
    const account = await getAccount(accountId);

    if (!account) {
      throw new Error("Account not found");
    }

    statusCallback?.(accountId, "syncing");

    console.log(`[syncManager] Syncing account ${accountId} (provider=${account.provider}, history_id=${account.history_id ?? "null"})`);

    if (account.provider === "caldav") {
      // CalDAV-only accounts — skip email sync, only sync calendar
      await syncCalendarForAccount(accountId);
      statusCallback?.(accountId, "done");
      return;
    }

    if (account.provider === "imap") {
      await syncImapAccount(accountId);
    } else {
      await syncGmailAccount(accountId);
    }

    // Always emit "done" when an initial sync completes (clears the bar).
    // Also emit for delta syncs that fell back to initial (recovery re-sync)
    // since those emit progress via statusCallback inside syncImapAccount.
    statusCallback?.(accountId, "done");

    // Sync calendar alongside email (non-blocking — calendar errors don't affect email sync)
    syncCalendarForAccount(accountId).catch((err) => {
      console.warn(`[syncManager] Calendar sync error for ${accountId}:`, err);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err ?? "Unknown error");
    console.error(`[syncManager] Sync failed for account ${accountId}:`, message);
    statusCallback?.(accountId, "error", undefined, message);

    // Calendar sync is independent of mail sync — still attempt it so an
    // IMAP problem never blocks CalDAV events (no-op without calendar support).
    syncCalendarForAccount(accountId).catch((calErr) => {
      console.warn(`[syncManager] Calendar sync error for ${accountId}:`, calErr);
    });
  }
}

/**
 * Run `fn` in a serialised lane. A request while the lane is busy is
 * coalesced into a single follow-up run (so changes made meanwhile are still
 * picked up, without stacking duplicates); callers get the promise of the
 * whole run, follow-ups included.
 */
function runLane<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) {
    rerunRequested.add(key);
    return existing;
  }

  const run = (async () => {
    try {
      let result = await fn();
      while (rerunRequested.delete(key)) {
        result = await fn();
      }
      return result;
    } finally {
      inFlight.delete(key);
      rerunRequested.delete(key);
    }
  })();
  inFlight.set(key, run);
  return run;
}

function syncOne(accountId: string): Promise<void> {
  return runLane(`full:${accountId}`, () => syncAccountInternal(accountId));
}

async function runSync(accountIds: string[]): Promise<void> {
  // syncAccountInternal never rejects (errors are reported via statusCallback),
  // but use allSettled so one account can never block or fail the others.
  await Promise.allSettled([...new Set(accountIds)].map((id) => syncOne(id)));
}

/**
 * Run sync for a single account, queuing if already running.
 */
export async function syncAccount(accountId: string): Promise<void> {
  return runSync([accountId]);
}

/**
 * Start the background sync timer for all accounts.
 * When `skipImmediateSync` is true the first periodic sync is deferred to the
 * next interval tick — useful when the caller already triggered a sync for a
 * newly-added account and doesn't want existing accounts to block it.
 */
export function startBackgroundSync(accountIds: string[], skipImmediateSync = false): void {
  stopBackgroundSync();

  if (!skipImmediateSync) {
    // Immediate sync
    runSync(accountIds);
  }

  // Periodic sync
  syncTimer = setInterval(() => {
    runSync(accountIds);
  }, SYNC_INTERVAL_MS);

  // Push: sync an IMAP account the moment its server announces new mail.
  startImapIdle(accountIds, (accountId) => {
    syncImapInbox(accountId).catch((err) => console.warn(`[syncManager] Pushed INBOX sync failed for ${accountId}:`, err));
  }).catch((err) => console.warn("[syncManager] Failed to start IMAP IDLE:", err));
}

/**
 * Stop the background sync timer and IMAP IDLE watchers.
 */
export function stopBackgroundSync(): void {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
  stopImapIdle();
}

/**
 * Trigger an immediate sync for all provided accounts.
 * Waits for completion even if a background sync is in progress.
 */
export async function triggerSync(accountIds: string[]): Promise<void> {
  // Check the INBOX right away, even if a full sync is still busy with the
  // other folders (a manual refresh must not wait behind it).
  for (const id of new Set(accountIds)) {
    syncImapInbox(id).catch((err) => console.warn(`[syncManager] INBOX sync failed for ${id}:`, err));
  }
  await runSync(accountIds);
}

/**
 * Clear history IDs and perform a full re-sync for all provided accounts.
 * This re-downloads all threads from scratch.
 */
export async function forceFullSync(accountIds: string[]): Promise<void> {
  for (const id of accountIds) {
    await clearAccountHistoryId(id);
  }
  await runSync(accountIds);
}

/**
 * Delete all local data for a single account and re-sync from scratch.
 * Removes all threads, messages, history ID, and IMAP folder sync states,
 * then runs a fresh initial sync.
 */
export async function resyncAccount(accountId: string): Promise<void> {
  await deleteAllThreadsForAccount(accountId);
  await deleteAllMessagesForAccount(accountId);
  await clearAccountHistoryId(accountId);
  await clearAllFolderSyncStates(accountId);
  await runSync([accountId]);
}
