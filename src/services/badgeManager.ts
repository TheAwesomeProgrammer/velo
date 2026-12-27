import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { countInboxThreadsAmong, getUnreadInboxCount } from "./db/threads";
import { getPendingReadStates } from "./readIntents";
import { drawBadge } from "./taskbarBadge";

/**
 * Unread badge: the number of unread inbox THREADS of all accounts, the same
 * number the sidebar shows for "All inboxes". Shown on the taskbar button and
 * in the tray tooltip.
 */

/** Window events after which the number of unread inbox threads may differ. */
const CHANGE_EVENTS = ["velo-unread-changed", "velo-sync-done"] as const;
/** Same news from a pop-out window, which cannot reach the main window's events. */
const POPOUT_EVENT = "unread-changed";

let shown: string | null = null;
let running: Promise<void> | null = null;
let again = false;

/** Unread inbox threads, counting requested read/unread changes as already made. */
async function countUnread(): Promise<number> {
  const count = await getUnreadInboxCount();
  const pending = [...getPendingReadStates()];
  if (pending.length === 0) return count;
  const toRead = pending.filter(([, read]) => read).map(([id]) => id);
  const toUnread = pending.filter(([, read]) => !read).map(([id]) => id);
  const stillUnread = await countInboxThreadsAmong(toRead, false);
  const stillRead = await countInboxThreadsAmong(toUnread, true);
  return Math.max(0, count - stillUnread + stillRead);
}

async function refresh(): Promise<void> {
  try {
    const count = await countUnread();
    const key = `${count}@${window.devicePixelRatio}`;
    if (key === shown) return;

    try {
      await getCurrentWindow().setBadgeCount(count > 0 ? count : undefined);
    } catch {
      // macOS and Linux only; Windows gets the overlay below
    }

    const tooltip = count > 0 ? `Velo - ${count} unread` : "Velo";
    try {
      await invoke("set_tray_tooltip", { tooltip });
    } catch {
      // tray tooltip update is best-effort
    }

    const badge = count > 0 ? drawBadge(count) : { rgba: [], size: 0 };
    await invoke("set_taskbar_badge", { rgba: badge.rgba, size: badge.size });
    shown = key; // only once it is really shown, so a failure is tried again
  } catch (err) {
    console.error("Failed to update badge count:", err);
  }
}

/** Refresh the badge. Calls during a running refresh share one follow-up run. */
export function updateBadgeCount(): Promise<void> {
  again = true;
  running ??= (async () => {
    while (again) {
      again = false;
      await refresh(); // never throws
    }
    running = null; // in the same step as the last check, so no call is lost
  })();
  return running;
}

const onChange = () => void updateBadgeCount();
let unlistenPopouts: Promise<UnlistenFn> | null = null;

/** Main window: show the badge and keep it current. */
export function startBadgeUpdates(): void {
  stopBadgeUpdates();
  for (const event of CHANGE_EVENTS) window.addEventListener(event, onChange);
  // The window moved to a monitor with another scale.
  window.addEventListener("resize", onChange);
  unlistenPopouts = listen(POPOUT_EVENT, onChange);
  unlistenPopouts.catch((err) => console.warn("Badge: cannot listen to pop-out windows:", err));
  onChange();
}

export function stopBadgeUpdates(): void {
  for (const event of CHANGE_EVENTS) window.removeEventListener(event, onChange);
  window.removeEventListener("resize", onChange);
  unlistenPopouts?.then((unlisten) => unlisten()).catch(() => {});
  unlistenPopouts = null;
}

/** Pop-out window: pass unread changes on to the main window. Returns the cleanup. */
export function forwardUnreadChanges(): () => void {
  const forward = () => void emit(POPOUT_EVENT).catch(() => {});
  for (const event of CHANGE_EVENTS) window.addEventListener(event, forward);
  return () => {
    for (const event of CHANGE_EVENTS) window.removeEventListener(event, forward);
  };
}
