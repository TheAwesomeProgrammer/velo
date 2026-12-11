import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock all dependencies before importing the module under test
vi.mock("./tokenManager", () => ({
  getGmailClient: vi.fn(),
}));
vi.mock("./sync", () => ({
  initialSync: vi.fn(),
  deltaSync: vi.fn(),
}));
vi.mock("../db/accounts", () => ({
  getAccount: vi.fn(),
  clearAccountHistoryId: vi.fn(),
}));
vi.mock("../db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue("365"),
}));
vi.mock("../db/threads", () => ({
  getThreadCountForAccount: vi.fn(),
  deleteAllThreadsForAccount: vi.fn(),
}));
vi.mock("../db/messages", () => ({
  deleteAllMessagesForAccount: vi.fn(),
}));
vi.mock("../imap/imapSync", () => ({
  imapInitialSync: vi.fn(),
  imapDeltaSync: vi.fn(),
}));
vi.mock("../db/folderSyncState", () => ({
  clearAllFolderSyncStates: vi.fn(),
}));
vi.mock("../oauth/oauthTokenManager", () => ({
  ensureFreshToken: vi.fn(),
}));
vi.mock("../calendar/providerFactory", () => ({
  hasCalendarSupport: vi.fn().mockResolvedValue(false),
  getCalendarProvider: vi.fn(),
}));
vi.mock("../db/calendars", () => ({
  getVisibleCalendars: vi.fn().mockResolvedValue([]),
  upsertCalendar: vi.fn(),
  updateCalendarSyncToken: vi.fn(),
}));
vi.mock("../db/calendarEvents", () => ({
  upsertCalendarEvent: vi.fn(),
  deleteEventByRemoteId: vi.fn(),
}));
vi.mock("../imap/imapNotifications", () => ({
  notifyNewImapMessages: vi.fn().mockResolvedValue(0),
}));

// Import after mocks
import {
  syncAccount,
  startBackgroundSync,
  stopBackgroundSync,
  triggerSync,
  onSyncStatus,
} from "./syncManager";
import { getAccount } from "../db/accounts";
import { getGmailClient } from "./tokenManager";
import { initialSync, deltaSync } from "./sync";
import { imapInitialSync, imapDeltaSync } from "../imap/imapSync";
import { notifyNewImapMessages } from "../imap/imapNotifications";

const mockGetAccount = vi.mocked(getAccount);
const mockGetGmailClient = vi.mocked(getGmailClient);
const mockInitialSync = vi.mocked(initialSync);
const mockDeltaSync = vi.mocked(deltaSync);
const mockImapInitialSync = vi.mocked(imapInitialSync);
const mockImapDeltaSync = vi.mocked(imapDeltaSync);
const mockNotifyNewImap = vi.mocked(notifyNewImapMessages);

function makeImapAccount(id: string, historyId: string | null = null) {
  return {
    ...makeGmailAccount(id, historyId),
    email: `${id}@example.com`,
    provider: "imap" as const,
    imap_host: "imap.example.com",
    imap_port: 993,
    imap_security: "ssl",
    auth_method: "password",
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeGmailAccount(id: string, historyId: string | null = null) {
  return {
    id,
    email: `${id}@gmail.com`,
    display_name: id,
    avatar_url: null,
    is_active: 1,
    provider: "gmail_api" as const,
    history_id: historyId,
    refresh_token: "tok",
    access_token: "tok",
    token_expiry: Date.now() + 60_000,
    client_id: "cid",
    client_secret: null,
    created_at: new Date().toISOString(),
    imap_host: null,
    imap_port: null,
    imap_security: null,
    smtp_host: null,
    smtp_port: null,
    smtp_security: null,
    auth_method: null,
    imap_password: null,
    imap_username: null,
  };
}

describe("syncManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stopBackgroundSync();
    mockGetGmailClient.mockResolvedValue(
      {} as ReturnType<typeof getGmailClient> extends Promise<infer T>
        ? T
        : never,
    );
    mockInitialSync.mockResolvedValue();
    mockDeltaSync.mockResolvedValue();
  });

  afterEach(() => {
    stopBackgroundSync();
  });

  describe("syncAccount", () => {
    it("runs initial sync for an account without history_id", async () => {
      mockGetAccount.mockResolvedValue(makeGmailAccount("a1"));

      await syncAccount("a1");

      expect(mockInitialSync).toHaveBeenCalledTimes(1);
      expect(mockDeltaSync).not.toHaveBeenCalled();
    });

    it("runs delta sync for an account with history_id", async () => {
      mockGetAccount.mockResolvedValue(makeGmailAccount("a1", "12345"));

      await syncAccount("a1");

      expect(mockDeltaSync).toHaveBeenCalledTimes(1);
      expect(mockInitialSync).not.toHaveBeenCalled();
    });

    it("IMAP delta sync does the INBOX first, then the other folders", async () => {
      mockGetAccount.mockResolvedValue(makeImapAccount("i1", "imap-synced-1"));
      mockImapDeltaSync.mockResolvedValue({ messages: [], newInboxMessages: [] });

      await syncAccount("i1");

      expect(mockImapDeltaSync.mock.calls.map((c) => c[2])).toEqual(["inbox", "exceptInbox"]);
    });

    it("queues a second account while sync is in progress", async () => {
      const a1 = makeGmailAccount("a1", "100");
      const a2 = makeGmailAccount("a2", "200");

      mockGetAccount.mockImplementation(async (id: string) => {
        if (id === "a1") return a1;
        if (id === "a2") return a2;
        return null;
      });

      // Make first sync slow
      const barrier = new Promise<void>((r) => {
        // Resolve after 50ms
        setTimeout(r, 50);
      });
      let firstCall = true;
      mockDeltaSync.mockImplementation(() => {
        if (firstCall) {
          firstCall = false;
          return barrier;
        }
        return Promise.resolve();
      });

      const first = syncAccount("a1");
      // a2 will be queued since a1 is in progress
      const second = syncAccount("a2");

      await first;
      await second;

      // Both accounts synced (a1 directly, a2 via queue drain)
      expect(mockDeltaSync).toHaveBeenCalledTimes(2);
    });
  });

  describe("startBackgroundSync", () => {
    it("triggers an immediate sync by default", async () => {
      mockGetAccount.mockResolvedValue(makeGmailAccount("a1", "100"));

      startBackgroundSync(["a1"]);

      // Wait for async sync chain to complete
      await wait(50);

      expect(mockDeltaSync).toHaveBeenCalledTimes(1);
    });

    it("skips immediate sync when skipImmediateSync is true", async () => {
      mockGetAccount.mockResolvedValue(makeGmailAccount("a1", "100"));

      startBackgroundSync(["a1"], true);

      // Wait — no sync should have fired (next interval is 15s away)
      await wait(50);

      expect(mockDeltaSync).not.toHaveBeenCalled();
      expect(mockGetAccount).not.toHaveBeenCalled();
    });
  });

  describe("new account sync priority", () => {
    it("new account syncs immediately when background sync skips immediate run", async () => {
      const existingAccount = makeGmailAccount("existing", "100");
      const newAccount = makeGmailAccount("new-acc");

      mockGetAccount.mockImplementation(async (id: string) => {
        if (id === "existing") return existingAccount;
        if (id === "new-acc") return newAccount;
        return null;
      });

      // Simulate the fix: sync new account first, then start background with skipImmediate
      const syncPromise = syncAccount("new-acc");
      startBackgroundSync(["existing", "new-acc"], true);

      await syncPromise;

      // The new account got an initial sync immediately
      expect(mockInitialSync).toHaveBeenCalledTimes(1);
      // No delta sync ran (background timer hasn't fired)
      expect(mockDeltaSync).not.toHaveBeenCalled();
    });

    it("a slow account does not block other accounts (parallel sync)", async () => {
      const slow = makeGmailAccount("slow", "100");
      const fast = makeGmailAccount("fast", "200");
      mockGetAccount.mockImplementation(async (id: string) => {
        if (id === "slow") return slow;
        if (id === "fast") return fast;
        return null;
      });

      let releaseSlow!: () => void;
      const order: string[] = [];
      mockDeltaSync.mockImplementation(async (_client, accountId) => {
        if (accountId === "slow") {
          await new Promise<void>((r) => (releaseSlow = r));
        }
        order.push(accountId);
      });

      const all = triggerSync(["slow", "fast"]);
      await wait(20);
      // fast finished while slow is still running
      expect(order).toEqual(["fast"]);
      releaseSlow();
      await all;
      expect(order).toEqual(["fast", "slow"]);
    });
  });

  describe("per-account de-duplication", () => {
    it("coalesces repeated requests for an account that is already syncing into one re-run", async () => {
      mockGetAccount.mockResolvedValue(makeGmailAccount("a1", "100"));
      let release!: () => void;
      let calls = 0;
      mockDeltaSync.mockImplementation(async () => {
        calls++;
        if (calls === 1) await new Promise<void>((r) => (release = r));
      });

      const p1 = syncAccount("a1");
      await wait(5);
      const p2 = syncAccount("a1");
      const p3 = syncAccount("a1");
      release();
      await Promise.all([p1, p2, p3]);

      // initial run + exactly one coalesced follow-up
      expect(mockDeltaSync).toHaveBeenCalledTimes(2);
    });
  });

  describe("calendar independence", () => {
    it("still syncs the calendar when the mail sync fails", async () => {
      const pf = await import("../calendar/providerFactory");
      const listCalendars = vi.fn().mockResolvedValue([]);
      vi.mocked(pf.hasCalendarSupport).mockResolvedValueOnce(true);
      vi.mocked(pf.getCalendarProvider).mockResolvedValueOnce({ type: "caldav", listCalendars } as never);
      mockGetAccount.mockResolvedValue(makeImapAccount("cal1", "imap-synced-1"));
      mockImapDeltaSync.mockRejectedValueOnce(new Error("All folders failed to sync: X"));

      await syncAccount("cal1");
      await wait(10);

      expect(listCalendars).toHaveBeenCalledTimes(1);
    });
  });

  describe("IMAP new-mail notifications", () => {
    it("notifies for new inbox messages found by delta sync", async () => {
      mockGetAccount.mockResolvedValue(makeImapAccount("imap1", "imap-synced-1"));
      const newMsg = { id: "m1", threadId: "t1", subject: "Hello", labelIds: ["INBOX", "UNREAD"] };
      mockImapDeltaSync.mockResolvedValue({
        messages: [newMsg],
        newInboxMessages: [newMsg],
      } as never);

      await syncAccount("imap1");

      expect(mockNotifyNewImap).toHaveBeenCalledWith("imap1", [newMsg]);
    });

    it("does not notify during the initial (historical) sync", async () => {
      mockGetAccount.mockResolvedValue(makeImapAccount("imap2", null));
      mockImapInitialSync.mockResolvedValue({ messages: [] });

      await syncAccount("imap2");

      expect(mockImapInitialSync).toHaveBeenCalledTimes(1);
      expect(mockNotifyNewImap).not.toHaveBeenCalled();
    });

    it("does not notify when delta sync found nothing new", async () => {
      mockGetAccount.mockResolvedValue(makeImapAccount("imap3", "imap-synced-1"));
      mockImapDeltaSync.mockResolvedValue({ messages: [], newInboxMessages: [] } as never);
      vi.mocked((await import("../db/threads")).getThreadCountForAccount).mockResolvedValue(10);

      await syncAccount("imap3");

      expect(mockNotifyNewImap).not.toHaveBeenCalled();
    });

    it("a notification failure does not fail the sync", async () => {
      mockGetAccount.mockResolvedValue(makeImapAccount("imap4", "imap-synced-1"));
      const newMsg = { id: "m1", threadId: "t1", labelIds: ["INBOX", "UNREAD"] };
      mockImapDeltaSync.mockResolvedValue({ messages: [newMsg], newInboxMessages: [newMsg] } as never);
      mockNotifyNewImap.mockRejectedValueOnce(new Error("notif broke"));

      const statuses: string[] = [];
      const unsub = onSyncStatus((_id, status) => statuses.push(status));
      await syncAccount("imap4");
      unsub();

      expect(statuses).toContain("done");
      expect(statuses).not.toContain("error");
    });
  });

  describe("triggerSync", () => {
    it("syncs all provided accounts", async () => {
      const a1 = makeGmailAccount("a1", "100");
      const a2 = makeGmailAccount("a2", "200");

      mockGetAccount.mockImplementation(async (id: string) => {
        if (id === "a1") return a1;
        if (id === "a2") return a2;
        return null;
      });

      await triggerSync(["a1", "a2"]);

      expect(mockDeltaSync).toHaveBeenCalledTimes(2);
    });
  });

  describe("error coercion", () => {
    it("propagates plain string errors from Tauri IPC (not 'Unknown error')", async () => {
      const account = makeGmailAccount("a1", "100");
      mockGetAccount.mockResolvedValue(account);
      // Tauri IPC rejects with a plain string, not an Error instance
      mockDeltaSync.mockRejectedValue("authentication failed for user@test.com");

      const errors: string[] = [];
      const unsub = onSyncStatus((_id, status, _progress, error) => {
        if (status === "error" && error) errors.push(error);
      });

      await syncAccount("a1");
      unsub();

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBe("authentication failed for user@test.com");
      expect(errors[0]).not.toBe("Unknown error");
    });

    it("handles null/undefined errors gracefully", async () => {
      const account = makeGmailAccount("a1", "100");
      mockGetAccount.mockResolvedValue(account);
      mockDeltaSync.mockRejectedValue(null);

      const errors: string[] = [];
      const unsub = onSyncStatus((_id, status, _progress, error) => {
        if (status === "error" && error) errors.push(error);
      });

      await syncAccount("a1");
      unsub();

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBe("Unknown error");
    });
  });
});
