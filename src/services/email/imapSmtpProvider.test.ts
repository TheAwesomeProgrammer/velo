import { describe, it, expect, vi, beforeEach } from "vitest";
import { ImapSmtpProvider } from "./imapSmtpProvider";

// Mock all external dependencies
vi.mock("../db/accounts", () => ({
  getAccount: vi.fn(),
}));

vi.mock("../imap/imapConfigBuilder", () => ({
  buildImapConfig: vi.fn(),
  buildSmtpConfig: vi.fn(),
}));

vi.mock("../imap/imapSync", () => ({
  imapInitialSync: vi.fn(),
  imapDeltaSync: vi.fn(),
  imapMessageToParsedMessage: vi.fn(),
}));

vi.mock("../imap/folderMapper", () => ({
  mapFolderToLabel: vi.fn(),
  getSyncableFolders: vi.fn(),
}));

vi.mock("../imap/tauriCommands", () => ({
  imapListFolders: vi.fn(),
  imapSetFlags: vi.fn(),
  imapMoveMessages: vi.fn(),
  imapDeleteMessages: vi.fn(),
  imapFetchMessageBody: vi.fn(),
  imapFetchAttachment: vi.fn(),
  imapFetchRawMessage: vi.fn(),
  imapTestConnection: vi.fn(),
  imapAppendMessage: vi.fn(),
  smtpSendEmail: vi.fn(),
  smtpTestConnection: vi.fn(),
}));

vi.mock("../imap/messageHelper", () => ({
  findSpecialFolder: vi.fn(),
  resolveImapFolderPath: vi.fn(),
  applyImapMoveToLocalDb: vi.fn(),
}));

vi.mock("../db/messages", () => ({
  upsertMessage: vi.fn(),
}));

vi.mock("../db/threads", () => ({
  upsertThread: vi.fn(),
  setThreadLabels: vi.fn(),
  getThreadLabelIds: vi.fn().mockResolvedValue([]),
}));

import { getAccount } from "../db/accounts";
import { buildImapConfig, buildSmtpConfig } from "../imap/imapConfigBuilder";
import { mapFolderToLabel, getSyncableFolders } from "../imap/folderMapper";
import {
  imapListFolders,
  imapSetFlags,
  imapMoveMessages,
  imapDeleteMessages,
  imapTestConnection,
  imapAppendMessage,
  smtpSendEmail,
  smtpTestConnection,
} from "../imap/tauriCommands";
import {
  findSpecialFolder,
  resolveImapFolderPath,
  applyImapMoveToLocalDb,
} from "../imap/messageHelper";
import { upsertMessage } from "../db/messages";
import { upsertThread, setThreadLabels, getThreadLabelIds } from "../db/threads";

const mockImapConfig = {
  host: "imap.example.com",
  port: 993,
  security: "tls" as const,
  username: "user@example.com",
  password: "secret",
  auth_method: "password" as const,
};

const mockSmtpConfig = {
  host: "smtp.example.com",
  port: 587,
  security: "starttls" as const,
  username: "user@example.com",
  password: "secret",
  auth_method: "password" as const,
};

const mockAccount = {
  id: "acc-1",
  email: "user@example.com",
  display_name: "Test User",
  imap_host: "imap.example.com",
  imap_port: 993,
  imap_security: "ssl",
  smtp_host: "smtp.example.com",
  smtp_port: 587,
  smtp_security: "starttls",
  auth_method: "password",
  imap_password: "secret",
  oauth_provider: null,
  oauth_client_id: null,
  oauth_client_secret: null,
};

describe("ImapSmtpProvider", () => {
  let provider: ImapSmtpProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ImapSmtpProvider("acc-1");

    vi.mocked(getAccount).mockResolvedValue(mockAccount as never);
    vi.mocked(buildImapConfig).mockReturnValue(mockImapConfig);
    vi.mocked(buildSmtpConfig).mockReturnValue(mockSmtpConfig);
  });

  it("has correct accountId and type", () => {
    expect(provider.accountId).toBe("acc-1");
    expect(provider.type).toBe("imap");
  });

  // ---------- Folder operations ----------

  describe("listFolders", () => {
    it("calls imapListFolders and maps results", async () => {
      const rawFolders = [
        {
          path: "INBOX",
          name: "INBOX",
          delimiter: "/",
          special_use: "\\Inbox",
          exists: 42,
          unseen: 5,
        },
        {
          path: "Sent",
          name: "Sent",
          delimiter: "/",
          special_use: "\\Sent",
          exists: 100,
          unseen: 0,
        },
      ];

      vi.mocked(imapListFolders).mockResolvedValue(rawFolders);
      vi.mocked(getSyncableFolders).mockReturnValue(rawFolders);
      vi.mocked(mapFolderToLabel).mockImplementation((f) => ({
        labelId: f.path,
        labelName: f.name,
        type: f.special_use ? "system" : "user",
      }));

      const folders = await provider.listFolders();

      expect(imapListFolders).toHaveBeenCalledWith(mockImapConfig);
      expect(folders).toHaveLength(2);
      expect(folders[0]).toEqual({
        id: "INBOX",
        name: "INBOX",
        path: "INBOX",
        type: "system",
        specialUse: "\\Inbox",
        delimiter: "/",
        messageCount: 42,
        unreadCount: 5,
      });
    });
  });

  describe("createFolder", () => {
    it("throws an informative error", async () => {
      await expect(provider.createFolder("test")).rejects.toThrow(
        "not supported",
      );
    });
  });

  describe("deleteFolder", () => {
    it("throws an informative error", async () => {
      await expect(provider.deleteFolder("test")).rejects.toThrow(
        "not supported",
      );
    });
  });

  describe("renameFolder", () => {
    it("throws an informative error", async () => {
      await expect(provider.renameFolder("old", "new")).rejects.toThrow(
        "not supported",
      );
    });
  });

  // ---------- Raw message ----------

  describe("fetchRawMessage", () => {
    it("parses IMAP message ID and calls imapFetchRawMessage", async () => {
      const { imapFetchRawMessage } = await import("../imap/tauriCommands");
      vi.mocked(imapFetchRawMessage).mockResolvedValue("From: test@example.com\r\nSubject: Hello\r\n\r\nBody");

      const result = await provider.fetchRawMessage("imap-acc-1-INBOX-42");

      expect(imapFetchRawMessage).toHaveBeenCalledWith(mockImapConfig, "INBOX", 42);
      expect(result).toBe("From: test@example.com\r\nSubject: Hello\r\n\r\nBody");
    });

    it("throws for invalid message ID format", async () => {
      await expect(provider.fetchRawMessage("invalid-id")).rejects.toThrow(
        "Invalid IMAP message ID format",
      );
    });
  });

  // ---------- Actions ----------

  const SPECIAL: Record<string, string | null> = {
    "\\Archive": "Archive",
    "\\Trash": "Trash",
    "\\Junk": "Junk",
    "\\Sent": "Sent",
    "\\Drafts": "Drafts",
  };
  function mockSpecialFolders(overrides: Record<string, string | null> = {}) {
    const map = { ...SPECIAL, ...overrides };
    vi.mocked(findSpecialFolder).mockImplementation(async (_acc, use) => map[use] ?? null);
  }

  describe("archive", () => {
    beforeEach(() => mockSpecialFolders());

    it("moves the INBOX messages to the account's \\Archive folder", async () => {
      vi.mocked(imapMoveMessages).mockResolvedValue([[100, 7], [200, 8]]);

      await provider.archive("thread-1", [
        "imap-acc-1-INBOX-100",
        "imap-acc-1-INBOX-200",
      ]);

      expect(findSpecialFolder).toHaveBeenCalledWith("acc-1", "\\Archive");
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100, 200], "Archive");
      // local rows follow the messages to their new folder/UID
      expect(applyImapMoveToLocalDb).toHaveBeenCalledWith(
        "acc-1", "INBOX", "Archive", [100, 200], [[100, 7], [200, 8]],
      );
    });

    it("leaves Sent copies of the conversation alone", async () => {
      vi.mocked(imapMoveMessages).mockResolvedValue([]);

      await provider.archive("thread-1", ["imap-acc-1-Sent-5", "imap-acc-1-INBOX-100"]);

      expect(imapMoveMessages).toHaveBeenCalledTimes(1);
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], "Archive");
    });

    it("is a no-op when nothing is left in INBOX", async () => {
      await provider.archive("thread-1", ["imap-acc-1-Archive-100"]);
      expect(imapMoveMessages).not.toHaveBeenCalled();
    });

    it("falls back to 'Archive' when no special folder is known", async () => {
      mockSpecialFolders({ "\\Archive": null });
      vi.mocked(imapMoveMessages).mockResolvedValue([]);

      await provider.archive("thread-1", ["imap-acc-1-INBOX-100"]);

      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], "Archive");
    });

    it("throws instead of silently doing nothing when no message ids are given", async () => {
      await expect(provider.archive("thread-1", [])).rejects.toThrow(/no server messages/);
      expect(imapMoveMessages).not.toHaveBeenCalled();
    });

    it("propagates server errors", async () => {
      vi.mocked(imapMoveMessages).mockRejectedValue(new Error("UID MOVE failed: No NO [TRYCREATE]"));
      await expect(provider.archive("thread-1", ["imap-acc-1-INBOX-1"])).rejects.toThrow(/UID MOVE failed/);
      expect(applyImapMoveToLocalDb).not.toHaveBeenCalled();
    });
  });

  describe("trash", () => {
    it("moves the conversation (except Sent/Drafts) to the \\Trash folder", async () => {
      mockSpecialFolders({ "\\Trash": "Deleted Items" });
      vi.mocked(imapMoveMessages).mockResolvedValue([]);

      await provider.trash("thread-1", [
        "imap-acc-1-INBOX-100",
        "imap-acc-1-Sorted.Travel-3",
        "imap-acc-1-Sent-9",
      ]);

      expect(findSpecialFolder).toHaveBeenCalledWith("acc-1", "\\Trash");
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], "Deleted Items");
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "Sorted.Travel", [3], "Deleted Items");
      expect(imapMoveMessages).toHaveBeenCalledTimes(2);
    });
  });

  describe("permanentDelete", () => {
    beforeEach(() => mockSpecialFolders());

    it("only expunges messages that are in Trash or Junk", async () => {
      vi.mocked(imapDeleteMessages).mockResolvedValue(undefined);

      await provider.permanentDelete("thread-1", [
        "imap-acc-1-Trash-100",
        "imap-acc-1-Junk-7",
        "imap-acc-1-Sent-200",
      ]);

      expect(imapDeleteMessages).toHaveBeenCalledTimes(2);
      expect(imapDeleteMessages).toHaveBeenCalledWith(mockImapConfig, "Trash", [100]);
      expect(imapDeleteMessages).toHaveBeenCalledWith(mockImapConfig, "Junk", [7]);
    });

    it("refuses when nothing is in Trash/Junk", async () => {
      await expect(
        provider.permanentDelete("thread-1", ["imap-acc-1-INBOX-1"]),
      ).rejects.toThrow(/Trash or Junk/);
      expect(imapDeleteMessages).not.toHaveBeenCalled();
    });
  });

  describe("markRead", () => {
    it("sets Seen on every message, grouped by folder", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.markRead("thread-1", ["imap-acc-1-INBOX-100", "imap-acc-1-Sent-3", "imap-acc-1-INBOX-101"], true);

      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100, 101], ["Seen"], true);
      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "Sent", [3], ["Seen"], true);
    });

    it("removes Seen flag when read=false", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.markRead("thread-1", ["imap-acc-1-INBOX-100"], false);

      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], ["Seen"], false);
    });

    it("throws when there are no messages to flag", async () => {
      await expect(provider.markRead("thread-1", [], true)).rejects.toThrow(/no server messages/);
    });
  });

  describe("star", () => {
    it("flags the latest message when starring", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.star("thread-1", ["imap-acc-1-INBOX-100", "imap-acc-1-INBOX-140"], true);

      expect(imapSetFlags).toHaveBeenCalledTimes(1);
      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "INBOX", [140], ["Flagged"], true);
    });

    it("clears the flag on every message when unstarring", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.star("thread-1", ["imap-acc-1-INBOX-100", "imap-acc-1-Archive-2"], false);

      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], ["Flagged"], false);
      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "Archive", [2], ["Flagged"], false);
    });
  });

  describe("spam", () => {
    it("moves to the \\Junk folder when isSpam=true", async () => {
      mockSpecialFolders({ "\\Junk": "Junk E-Mail" });
      vi.mocked(imapMoveMessages).mockResolvedValue([]);

      await provider.spam("thread-1", ["imap-acc-1-INBOX-100", "imap-acc-1-Sent-1"], true);

      expect(imapMoveMessages).toHaveBeenCalledTimes(1);
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], "Junk E-Mail");
    });

    it("moves Junk messages back to INBOX when isSpam=false", async () => {
      mockSpecialFolders();
      vi.mocked(imapMoveMessages).mockResolvedValue([]);

      await provider.spam("thread-1", ["imap-acc-1-Junk-100", "imap-acc-1-Archive-4"], false);

      expect(imapMoveMessages).toHaveBeenCalledTimes(1);
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "Junk", [100], "INBOX");
    });
  });

  describe("moveToFolder", () => {
    beforeEach(() => mockSpecialFolders());

    it("resolves the label id to the folder path and moves there", async () => {
      vi.mocked(resolveImapFolderPath).mockResolvedValue("Sorted.Travel");
      vi.mocked(imapMoveMessages).mockResolvedValue([[100, 55]]);

      await provider.moveToFolder("thread-1", ["imap-acc-1-INBOX-100"], "folder-Sorted.Travel");

      expect(resolveImapFolderPath).toHaveBeenCalledWith("acc-1", "folder-Sorted.Travel");
      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "INBOX", [100], "Sorted.Travel");
      expect(applyImapMoveToLocalDb).toHaveBeenCalledWith("acc-1", "INBOX", "Sorted.Travel", [100], [[100, 55]]);
    });

    it("moves archived messages back to INBOX", async () => {
      vi.mocked(resolveImapFolderPath).mockResolvedValue("INBOX");
      vi.mocked(imapMoveMessages).mockResolvedValue([[7, 32200]]);

      await provider.moveToFolder("thread-1", ["imap-acc-1-Archive-7"], "INBOX");

      expect(imapMoveMessages).toHaveBeenCalledWith(mockImapConfig, "Archive", [7], "INBOX");
    });

    it("skips messages already in the target folder", async () => {
      vi.mocked(resolveImapFolderPath).mockResolvedValue("Work");

      await provider.moveToFolder("thread-1", ["imap-acc-1-Work-100"], "Work");

      expect(imapMoveMessages).not.toHaveBeenCalled();
    });
  });

  describe("addLabel / removeLabel", () => {
    it("addLabel does not throw (warns instead)", async () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await provider.addLabel("thread-1", "Label_1");
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it("removeLabel does not throw (warns instead)", async () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await provider.removeLabel("thread-1", "Label_1");
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  // ---------- Send / Draft operations ----------

  describe("sendMessage", () => {
    // A valid base64url-encoded RFC 2822 email for testing
    const rawEmail = "From: user@example.com\r\nTo: bob@example.com\r\nSubject: Test\r\nDate: Thu, 20 Feb 2025 12:00:00 GMT\r\nMessage-ID: <test123@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nHello World";
    const rawBase64Url = btoa(rawEmail).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    it("sends via SMTP, saves locally, and copies to Sent folder", async () => {
      vi.mocked(smtpSendEmail).mockResolvedValue({
        success: true,
        message: "OK",
      });
      vi.mocked(findSpecialFolder).mockResolvedValue("Sent Items");
      vi.mocked(imapAppendMessage).mockResolvedValue(undefined);

      const result = await provider.sendMessage(rawBase64Url);

      expect(smtpSendEmail).toHaveBeenCalledWith(mockSmtpConfig, rawBase64Url);
      // Should save message to local DB
      expect(upsertThread).toHaveBeenCalled();
      expect(setThreadLabels).toHaveBeenCalledWith(
        "acc-1",
        expect.stringMatching(/^imap-sent-/),
        ["SENT"],
      );
      expect(upsertMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acc-1",
          fromAddress: "user@example.com",
          toAddresses: "bob@example.com",
          subject: "Test",
          isRead: true,
        }),
      );
      // Should copy to server Sent folder
      expect(imapAppendMessage).toHaveBeenCalledWith(
        mockImapConfig,
        "Sent Items",
        rawBase64Url,
        "(\\Seen)",
      );
      expect(result.id).toMatch(/^imap-sent-/);
    });

    it("adds SENT label to existing thread when replying", async () => {
      vi.mocked(smtpSendEmail).mockResolvedValue({
        success: true,
        message: "OK",
      });
      vi.mocked(findSpecialFolder).mockResolvedValue("Sent");
      vi.mocked(imapAppendMessage).mockResolvedValue(undefined);
      vi.mocked(getThreadLabelIds).mockResolvedValue(["INBOX"]);

      const result = await provider.sendMessage(rawBase64Url, "existing-thread-1");

      // Should add SENT to existing labels
      expect(setThreadLabels).toHaveBeenCalledWith(
        "acc-1",
        "existing-thread-1",
        ["INBOX", "SENT"],
      );
      // Should NOT create a new thread (reply uses existing thread)
      expect(upsertThread).not.toHaveBeenCalled();
      // Should save message with existing thread ID
      expect(upsertMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "existing-thread-1",
        }),
      );
      expect(result.id).toMatch(/^imap-sent-/);
    });

    it("throws if SMTP send fails", async () => {
      vi.mocked(smtpSendEmail).mockResolvedValue({
        success: false,
        message: "Authentication failed",
      });

      await expect(provider.sendMessage(rawBase64Url)).rejects.toThrow(
        "SMTP send failed: Authentication failed",
      );
    });

    it("succeeds even if Sent folder copy fails", async () => {
      vi.mocked(smtpSendEmail).mockResolvedValue({
        success: true,
        message: "OK",
      });
      vi.mocked(findSpecialFolder).mockResolvedValue("Sent");
      vi.mocked(imapAppendMessage).mockRejectedValue(
        new Error("APPEND failed"),
      );

      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = await provider.sendMessage(rawBase64Url);
      expect(result.id).toMatch(/^imap-sent-/);
      // Should still have saved locally
      expect(upsertMessage).toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe("createDraft", () => {
    it("appends to Drafts folder with Draft flag", async () => {
      vi.mocked(findSpecialFolder).mockResolvedValue("INBOX.Drafts");
      vi.mocked(imapAppendMessage).mockResolvedValue(undefined);

      const result = await provider.createDraft("base64data");

      expect(imapAppendMessage).toHaveBeenCalledWith(
        mockImapConfig,
        "INBOX.Drafts",
        "base64data",
        "(\\Draft)",
      );
      expect(result.draftId).toMatch(/^imap-draft-/);
    });

    it("falls back to 'Drafts' when special folder not found", async () => {
      vi.mocked(findSpecialFolder).mockResolvedValue(null);
      vi.mocked(imapAppendMessage).mockResolvedValue(undefined);

      await provider.createDraft("base64data");

      expect(imapAppendMessage).toHaveBeenCalledWith(
        mockImapConfig,
        "Drafts",
        "base64data",
        "(\\Draft)",
      );
    });
  });

  describe("updateDraft", () => {
    it("deletes old draft and creates new one", async () => {
      vi.mocked(findSpecialFolder).mockResolvedValue("Drafts");
      vi.mocked(imapDeleteMessages).mockResolvedValue(undefined);
      vi.mocked(imapAppendMessage).mockResolvedValue(undefined);

      const result = await provider.updateDraft(
        "imap-acc-1-Drafts-500",
        "newBase64data",
      );

      // Should delete old draft
      expect(imapDeleteMessages).toHaveBeenCalledWith(
        mockImapConfig,
        "Drafts",
        [500],
      );
      // Should create new draft
      expect(imapAppendMessage).toHaveBeenCalledWith(
        mockImapConfig,
        "Drafts",
        "newBase64data",
        "(\\Draft)",
      );
      expect(result.draftId).toMatch(/^imap-draft-/);
    });
  });

  describe("deleteDraft", () => {
    it("deletes draft by parsed message ID", async () => {
      vi.mocked(imapDeleteMessages).mockResolvedValue(undefined);

      await provider.deleteDraft("imap-acc-1-Drafts-500");

      expect(imapDeleteMessages).toHaveBeenCalledWith(
        mockImapConfig,
        "Drafts",
        [500],
      );
    });

    it("warns for generated draft IDs that cannot be deleted", async () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await provider.deleteDraft("imap-draft-1234567890-abc");

      expect(imapDeleteMessages).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  // ---------- Connection / Profile ----------

  describe("testConnection", () => {
    it("tests both IMAP and SMTP", async () => {
      vi.mocked(imapTestConnection).mockResolvedValue("OK");
      vi.mocked(smtpTestConnection).mockResolvedValue({
        success: true,
        message: "OK",
      });

      const result = await provider.testConnection();

      expect(result.success).toBe(true);
      expect(result.message).toContain("Connected");
      expect(imapTestConnection).toHaveBeenCalledWith(mockImapConfig);
      expect(smtpTestConnection).toHaveBeenCalledWith(mockSmtpConfig);
    });

    it("reports SMTP failure even if IMAP succeeds", async () => {
      vi.mocked(imapTestConnection).mockResolvedValue("OK");
      vi.mocked(smtpTestConnection).mockResolvedValue({
        success: false,
        message: "Auth failed",
      });

      const result = await provider.testConnection();

      expect(result.success).toBe(false);
      expect(result.message).toContain("SMTP failed");
    });

    it("reports IMAP failure", async () => {
      vi.mocked(imapTestConnection).mockRejectedValue(
        new Error("Connection refused"),
      );

      const result = await provider.testConnection();

      expect(result.success).toBe(false);
      expect(result.message).toContain("IMAP connection failed");
    });
  });

  describe("getProfile", () => {
    it("returns email and name from DB account", async () => {
      const profile = await provider.getProfile();

      expect(profile.email).toBe("user@example.com");
      expect(profile.name).toBe("Test User");
    });

    it("throws if account not found", async () => {
      vi.mocked(getAccount).mockResolvedValue(null);

      await expect(provider.getProfile()).rejects.toThrow("not found");
    });
  });

  // ---------- Config caching ----------

  describe("config caching", () => {
    it("caches IMAP config after first call", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.markRead("t1", ["imap-acc-1-INBOX-100"], true);
      await provider.markRead("t1", ["imap-acc-1-INBOX-200"], true);

      // buildImapConfig should be called once (cached after first call)
      expect(buildImapConfig).toHaveBeenCalledTimes(1);
    });

    it("clearConfigCache forces re-fetch", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.markRead("t1", ["imap-acc-1-INBOX-100"], true);
      provider.clearConfigCache();
      await provider.markRead("t1", ["imap-acc-1-INBOX-200"], true);

      expect(buildImapConfig).toHaveBeenCalledTimes(2);
    });
  });

  // ---------- Message ID parsing ----------

  describe("message id parsing (via actions)", () => {
    beforeEach(() => mockSpecialFolders());

    it("handles folder names with hyphens", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);

      await provider.markRead("thread-1", ["imap-acc-1-INBOX.Sub-Folder-100"], true);

      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "INBOX.Sub-Folder", [100], ["Seen"], true);
    });

    it("skips foreign/invalid ids but still acts on valid ones", async () => {
      vi.mocked(imapSetFlags).mockResolvedValue(undefined);
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await provider.markRead("thread-1", ["invalid-id", "imap-acc-2-INBOX-1", "imap-acc-1-INBOX-9"], true);

      expect(imapSetFlags).toHaveBeenCalledTimes(1);
      expect(imapSetFlags).toHaveBeenCalledWith(mockImapConfig, "INBOX", [9], ["Seen"], true);
      spy.mockRestore();
    });

    it("throws when no id is valid", async () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(provider.trash("thread-1", ["invalid-id"])).rejects.toThrow(/no server messages/);
      spy.mockRestore();
    });
  });
});
