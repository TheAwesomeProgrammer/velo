import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/settings", () => ({
  setSetting: vi.fn(() => Promise.resolve()),
}));

import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { ACCOUNT_COLORS } from "@/constants/unifiedInbox";
import { getThreadAccountId, groupThreadIdsByAccount, getAccountColor } from "./threadAccount";

function makeThread(id: string, accountId: string): Thread {
  return {
    id,
    accountId,
    subject: id,
    snippet: null,
    lastMessageAt: 0,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isPinned: false,
    isMuted: false,
    hasAttachments: false,
    labelIds: ["INBOX"],
    fromName: null,
    fromAddress: null,
  };
}

describe("threadAccount", () => {
  beforeEach(() => {
    useAccountStore.setState({
      accounts: [
        { id: "acc-a", email: "a@example.com", displayName: null, avatarUrl: null, isActive: true },
        { id: "acc-b", email: "b@example.com", displayName: null, avatarUrl: null, isActive: true },
      ],
      activeAccountId: "acc-a",
    });
    useThreadStore.getState().setThreads([
      makeThread("t1", "acc-a"),
      makeThread("t2", "acc-b"),
      makeThread("t3", "acc-b"),
    ]);
  });

  it("resolves a thread to its own account, not the active one", () => {
    expect(getThreadAccountId("t1")).toBe("acc-a");
    expect(getThreadAccountId("t2")).toBe("acc-b");
  });

  it("falls back to the active account for threads not in the list", () => {
    expect(getThreadAccountId("unknown")).toBe("acc-a");
  });

  it("uses an explicit fallback when given", () => {
    expect(getThreadAccountId("unknown", "acc-z")).toBe("acc-z");
    expect(getThreadAccountId("unknown", null)).toBeNull();
    expect(getThreadAccountId("t2", "acc-z")).toBe("acc-b");
  });

  it("groups a cross-account selection by account", () => {
    const groups = groupThreadIdsByAccount(new Set(["t2", "t1", "t3"]));
    expect([...groups.entries()]).toEqual([
      ["acc-b", ["t2", "t3"]],
      ["acc-a", ["t1"]],
    ]);
  });

  it("assigns stable, distinct colours per account", () => {
    const accounts = useAccountStore.getState().accounts;
    expect(getAccountColor("acc-a", accounts)).toBe(ACCOUNT_COLORS[0]);
    expect(getAccountColor("acc-b", accounts)).toBe(ACCOUNT_COLORS[1]);
    expect(getAccountColor("missing", accounts)).toBe(ACCOUNT_COLORS[0]);
  });
});
