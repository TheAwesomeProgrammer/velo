import type { ParsedMessage } from "../gmail/messageParser";
import { getSetting } from "../db/settings";
import { getMutedThreadIds } from "../db/threads";
import { getThreadCategory } from "../db/threadCategories";
import { getVipSenders } from "../db/notificationVips";
import {
  shouldNotifyForMessage,
  queueNewEmailNotification,
} from "../notifications/notificationManager";

/**
 * Fire desktop notifications for newly arrived IMAP inbox messages.
 *
 * Mirrors the Gmail delta-sync notification logic (muted threads, smart
 * notifications / categories, VIP senders, global notifications toggle).
 * Callers must only pass messages that arrived after the account's first
 * full sync (i.e. from a delta sync against a folder with saved UID state),
 * so the historical initial sync never produces notifications.
 *
 * Returns the number of notifications queued.
 */
export async function notifyNewImapMessages(
  accountId: string,
  messages: ParsedMessage[],
): Promise<number> {
  if (messages.length === 0) return 0;

  // Respect the global toggle even if it changed after startup.
  if ((await getSetting("notifications_enabled")) === "false") return 0;

  const candidates = messages.filter(
    (m) => m.labelIds.includes("INBOX") && m.labelIds.includes("UNREAD") && !m.isRead,
  );
  if (candidates.length === 0) return 0;

  const mutedThreadIds = await getMutedThreadIds(accountId);
  const smartNotifications = (await getSetting("smart_notifications")) !== "false";
  const notifyCategories = new Set(
    ((await getSetting("notify_categories")) ?? "Primary")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const vipSenders = smartNotifications ? await getVipSenders(accountId) : new Set<string>();

  let queued = 0;
  for (const msg of candidates) {
    if (msg.threadId && mutedThreadIds.has(msg.threadId)) continue;
    const fromAddr = msg.fromAddress ?? undefined;
    const category = msg.threadId ? await getThreadCategory(accountId, msg.threadId) : null;
    if (!shouldNotifyForMessage(smartNotifications, notifyCategories, vipSenders, category, fromAddr)) {
      continue;
    }
    const sender = msg.fromName ?? msg.fromAddress ?? "Unknown";
    queueNewEmailNotification(sender, msg.subject ?? "", msg.threadId, accountId, fromAddr);
    queued++;
  }
  return queued;
}
