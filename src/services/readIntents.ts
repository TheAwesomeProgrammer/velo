// Latest requested read state per thread, while that request is still being
// written. A bulk mark-read shows its result for the whole selection at once
// but writes the threads one after another, so until a thread's turn comes:
//  - a list reload from the DB must keep showing the requested state,
//  - a newer read/unread request for that thread must win over the queued one,
//  - the unread badge must already count the requested state, and
//  - a sync must not take the server's (older) state for the current one.
const readIntents = new Map<string, { seq: number; read: boolean }>();
/** When a thread's read state was last requested or written here. */
const lastRequested = new Map<string, number>();
let readIntentSeq = 0;

/** Tell the unread badge that the number of unread inbox threads may have changed. */
export function notifyUnreadChanged(): void {
  try {
    window.dispatchEvent(new Event("velo-unread-changed"));
  } catch {
    // non-DOM environment
  }
}

/** Record `read` as the latest requested state for the threads; returns the claim id. */
export function claimReadIntent(threadIds: Iterable<string>, read: boolean): number {
  const seq = ++readIntentSeq;
  const now = Date.now();
  for (const id of threadIds) {
    readIntents.set(id, { seq, read });
    lastRequested.set(id, now);
  }
  notifyUnreadChanged();
  return seq;
}

/** True while no newer read/unread request has replaced claim `seq` for the thread. */
export function isReadIntentCurrent(threadId: string, seq: number): boolean {
  return readIntents.get(threadId)?.seq === seq;
}

/** Drop the claim once its write settled (no-op when a newer request took over). */
export function releaseReadIntent(threadId: string, seq: number): void {
  if (readIntents.get(threadId)?.seq !== seq) return;
  readIntents.delete(threadId);
  lastRequested.set(threadId, Date.now());
  notifyUnreadChanged();
}

/** Requested-but-not-yet-written read state of a thread, if any. */
export function getPendingReadState(threadId: string): boolean | undefined {
  return readIntents.get(threadId)?.read;
}

/** All requested-but-not-yet-written read states. */
export function getPendingReadStates(): Map<string, boolean> {
  return new Map([...readIntents].map(([id, intent]) => [id, intent.read]));
}

/** True if a read/unread request for the thread was made or written at or after `since` (ms). */
export function wasReadStateRequestedSince(threadId: string, since: number): boolean {
  return (lastRequested.get(threadId) ?? 0) >= since;
}
