import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db/settings", () => ({ getSetting: vi.fn() }));
vi.mock("../db/threads", () => ({ getMutedThreadIds: vi.fn() }));
vi.mock("../db/threadCategories", () => ({ getThreadCategory: vi.fn() }));
vi.mock("../db/notificationVips", () => ({ getVipSenders: vi.fn() }));
vi.mock("../notifications/notificationManager", async () => {
  // Use the real (pure) smart-notification filter, mock only the side effect.
  const { normalizeEmail } = await import("@/utils/emailUtils");
  return {
    queueNewEmailNotification: vi.fn(),
    shouldNotifyForMessage: (
      smartEnabled: boolean,
      allowed: Set<string>,
      vips: Set<string>,
      category: string | null,
      from?: string,
    ) => {
      if (!smartEnabled) return true;
      if (from && vips.has(normalizeEmail(from))) return true;
      return allowed.has(category ?? "Primary");
    },
  };
});

import { notifyNewImapMessages } from "./imapNotifications";
import { getSetting } from "../db/settings";
import { getMutedThreadIds } from "../db/threads";
import { getThreadCategory } from "../db/threadCategories";
import { getVipSenders } from "../db/notificationVips";
import { queueNewEmailNotification } from "../notifications/notificationManager";
import type { ParsedMessage } from "../gmail/messageParser";

const mockQueue = vi.mocked(queueNewEmailNotification);

function msg(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "imap-acc-INBOX-1",
    threadId: "thread-1",
    fromAddress: "alice@example.com",
    fromName: "Alice",
    toAddresses: "me@example.com",
    ccAddresses: null,
    bccAddresses: null,
    replyTo: null,
    subject: "Lunch?",
    snippet: "",
    date: Date.now(),
    isRead: false,
    isStarred: false,
    bodyHtml: null,
    bodyText: null,
    rawSize: 0,
    internalDate: Date.now(),
    labelIds: ["INBOX", "UNREAD"],
    hasAttachments: false,
    attachments: [],
    listUnsubscribe: null,
    listUnsubscribePost: null,
    authResults: null,
    ...overrides,
  } as ParsedMessage;
}

let settings: Record<string, string | null>;

describe("notifyNewImapMessages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = { notifications_enabled: "true", smart_notifications: "true", notify_categories: "Primary" };
    vi.mocked(getSetting).mockImplementation(async (k: string) => settings[k] ?? null);
    vi.mocked(getMutedThreadIds).mockResolvedValue(new Set());
    vi.mocked(getThreadCategory).mockResolvedValue(null);
    vi.mocked(getVipSenders).mockResolvedValue(new Set());
  });

  it("queues a notification with sender name and subject", async () => {
    const n = await notifyNewImapMessages("acc", [msg()]);
    expect(n).toBe(1);
    expect(mockQueue).toHaveBeenCalledWith("Alice", "Lunch?", "thread-1", "acc", "alice@example.com");
  });

  it("falls back to the address when there is no display name", async () => {
    await notifyNewImapMessages("acc", [msg({ fromName: null })]);
    expect(mockQueue).toHaveBeenCalledWith("alice@example.com", "Lunch?", "thread-1", "acc", "alice@example.com");
  });

  it("respects the global notifications setting", async () => {
    settings.notifications_enabled = "false";
    expect(await notifyNewImapMessages("acc", [msg()])).toBe(0);
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it("skips read messages and non-inbox messages", async () => {
    await notifyNewImapMessages("acc", [
      msg({ isRead: true, labelIds: ["INBOX"] }),
      msg({ labelIds: ["SENT", "UNREAD"] }),
    ]);
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it("skips muted threads", async () => {
    vi.mocked(getMutedThreadIds).mockResolvedValue(new Set(["thread-1"]));
    await notifyNewImapMessages("acc", [msg()]);
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it("applies smart-notification categories, but VIPs always notify", async () => {
    vi.mocked(getThreadCategory).mockResolvedValue("Promotions");
    await notifyNewImapMessages("acc", [msg()]);
    expect(mockQueue).not.toHaveBeenCalled();

    vi.mocked(getVipSenders).mockResolvedValue(new Set(["alice@example.com"]));
    await notifyNewImapMessages("acc", [msg()]);
    expect(mockQueue).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an empty list", async () => {
    expect(await notifyNewImapMessages("acc", [])).toBe(0);
    expect(getSetting).not.toHaveBeenCalled();
  });
});
