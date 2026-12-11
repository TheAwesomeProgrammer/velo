import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getAccount } from "../db/accounts";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { buildImapConfig } from "./imapConfigBuilder";

/**
 * IMAP IDLE push: one long-lived connection per IMAP account, idling on the
 * INBOX. When the server announces new mail (`* n EXISTS`) the Rust side
 * emits an `imap-idle` event and we run an immediate delta sync, so new mail
 * appears within seconds instead of waiting for the next 60 s poll. The poll
 * stays on as a fallback (other folders, servers without IDLE, reconnects).
 */

interface IdleEventPayload {
  watchId: string;
  kind: "ready" | "exists";
}

interface Watcher {
  accountId: string;
  stopped: boolean;
  watchId: string | null;
  /** Number of times IDLE has become ready (first one needs no catch-up sync). */
  readyCount: number;
}

const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 120_000;
/** A connection that stayed up this long resets the reconnect backoff. */
const HEALTHY_RUN_MS = 60_000;

const watchers = new Map<string, Watcher>();
let unlisten: UnlistenFn | null = null;
let listenPromise: Promise<void> | null = null;
let seq = 0;
/** Bumped by every start/stop so a superseded async start does nothing. */
let generation = 0;
let onNewMailCb: ((accountId: string) => void) | null = null;

function findWatcher(watchId: string): Watcher | undefined {
  for (const w of watchers.values()) {
    if (w.watchId === watchId) return w;
  }
  return undefined;
}

function ensureListener(): Promise<void> {
  if (!listenPromise) {
    listenPromise = listen<IdleEventPayload>("imap-idle", (event) => {
      const w = findWatcher(event.payload.watchId);
      if (!w || w.stopped) return;
      if (event.payload.kind === "exists") {
        console.log(`[imapIdle] New mail pushed for ${w.accountId}`);
        onNewMailCb?.(w.accountId);
      } else if (event.payload.kind === "ready") {
        // After a reconnect, catch up on anything that arrived while the
        // connection was down.
        if (w.readyCount++ > 0) onNewMailCb?.(w.accountId);
      }
    }).then((fn) => {
      unlisten = fn;
    });
  }
  return listenPromise;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runWatcher(w: Watcher): Promise<void> {
  let backoff = MIN_BACKOFF_MS;
  while (!w.stopped) {
    const startedAt = Date.now();
    try {
      let account = await getAccount(w.accountId);
      if (!account || account.provider !== "imap") return;
      if (account.auth_method === "oauth2") {
        await ensureFreshToken(account);
        account = (await getAccount(w.accountId)) ?? account;
      }
      if (w.stopped) return;

      const watchId = `${w.accountId}#${++seq}`;
      w.watchId = watchId;
      await invoke("imap_idle_watch", {
        watchId,
        config: buildImapConfig(account),
        folder: "INBOX",
      });
      // Resolved normally: we were stopped.
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err ?? "");
      if (message.includes("IDLE_UNSUPPORTED")) {
        console.info(`[imapIdle] Server for ${w.accountId} has no IDLE support — using polling only`);
        return;
      }
      if (w.stopped) return;
      console.warn(`[imapIdle] IDLE connection for ${w.accountId} dropped: ${message}`);
    }
    if (Date.now() - startedAt > HEALTHY_RUN_MS) backoff = MIN_BACKOFF_MS;
    await sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}

/** Start (or restart) IDLE watchers for the given accounts. Non-IMAP accounts are ignored. */
export async function startImapIdle(
  accountIds: string[],
  onNewMail: (accountId: string) => void,
): Promise<void> {
  stopImapIdle();
  const gen = generation;
  onNewMailCb = onNewMail;
  try {
    await ensureListener();
  } catch (err) {
    console.warn("[imapIdle] Could not listen for IDLE events:", err);
    return;
  }
  if (gen !== generation) return;
  for (const accountId of new Set(accountIds)) {
    const w: Watcher = { accountId, stopped: false, watchId: null, readyCount: 0 };
    watchers.set(accountId, w);
    runWatcher(w).catch((err) => console.warn(`[imapIdle] Watcher for ${accountId} failed:`, err));
  }
}

/** Stop all IDLE watchers and close their connections. */
export function stopImapIdle(): void {
  generation++;
  for (const w of watchers.values()) {
    w.stopped = true;
    if (w.watchId) {
      invoke("imap_idle_stop", { watchId: w.watchId }).catch(() => {});
    }
  }
  watchers.clear();
}

/** Test helper: drop the event listener. */
export function _resetImapIdleForTests(): void {
  stopImapIdle();
  unlisten?.();
  unlisten = null;
  listenPromise = null;
  onNewMailCb = null;
}
