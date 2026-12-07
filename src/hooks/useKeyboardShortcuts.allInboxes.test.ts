import { describe, it, expect, vi, beforeEach } from "vitest";

// Action routing in the cross-account "All inboxes" view: keyboard actions
// must target each thread's own account, not the account switcher's selection.

const nav = vi.hoisted(() => ({ selectedId: null as string | null, label: "all-inboxes" }));

vi.mock("@/services/db/settings", () => ({ setSetting: vi.fn(() => Promise.resolve()) }));
vi.mock("@/stores/uiStore", () => ({
  useUIStore: { getState: () => ({ inboxViewMode: "unified", readingPanePosition: "right", toggleSidebar: vi.fn(), setSyncingFolder: vi.fn() }) },
}));
vi.mock("@/stores/shortcutStore", () => ({
  useShortcutStore: {
    getState: () => ({
      keyMap: {
        "action.archive": "e",
        "action.delete": "#",
        "action.star": "s",
        "action.spam": "!",
        "action.pin": "p",
      },
    }),
  },
}));
vi.mock("@/stores/contextMenuStore", () => ({
  useContextMenuStore: { getState: () => ({ menuType: null, closeMenu: vi.fn() }) },
}));
vi.mock("@/router/navigate", () => ({
  navigateToLabel: vi.fn(),
  navigateToThread: vi.fn(),
  navigateBack: vi.fn(),
  getActiveLabel: () => nav.label,
  getSelectedThreadId: () => nav.selectedId,
}));
vi.mock("@/services/emailActions", () => ({
  archiveThread: vi.fn(() => Promise.resolve({ success: true })),
  trashThread: vi.fn(() => Promise.resolve({ success: true })),
  permanentDeleteThread: vi.fn(() => Promise.resolve({ success: true })),
  starThread: vi.fn(() => Promise.resolve({ success: true })),
  spamThread: vi.fn(() => Promise.resolve({ success: true })),
}));
vi.mock("@/services/db/threads", () => ({
  deleteThread: vi.fn(),
  pinThread: vi.fn(() => Promise.resolve()),
  unpinThread: vi.fn(() => Promise.resolve()),
  muteThread: vi.fn(),
  unmuteThread: vi.fn(),
}));
vi.mock("@/services/gmail/draftDeletion", () => ({ deleteDraftsForThread: vi.fn() }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn() }));
vi.mock("@/components/email/MessageItem", () => ({ parseUnsubscribeUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/services/gmail/syncManager", () => ({ triggerSync: vi.fn() }));

import { renderHook, waitFor } from "@testing-library/react";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { archiveThread, trashThread, starThread, spamThread } from "@/services/emailActions";
import { pinThread } from "@/services/db/threads";

function makeThread(id: string, accountId: string): Thread {
  return {
    id, accountId, subject: id, snippet: null, lastMessageAt: 0, messageCount: 1,
    isRead: false, isStarred: false, isPinned: false, isMuted: false, hasAttachments: false,
    labelIds: ["INBOX"], fromName: null, fromAddress: null,
  };
}

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

describe("keyboard actions in All inboxes route to each thread's account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nav.selectedId = null;
    nav.label = "all-inboxes";
    useAccountStore.setState({
      accounts: [
        { id: "acc-a", email: "a@example.com", displayName: null, avatarUrl: null, isActive: true },
        { id: "acc-b", email: "b@example.com", displayName: null, avatarUrl: null, isActive: true },
      ],
      activeAccountId: "acc-a",
    });
    useThreadStore.getState().setThreads([
      makeThread("t-a1", "acc-a"),
      makeThread("t-b1", "acc-b"),
      makeThread("t-b2", "acc-b"),
    ]);
    useThreadStore.setState({ selectedThreadIds: new Set() });
  });

  it("archives a cross-account multi-selection per account", async () => {
    useThreadStore.setState({ selectedThreadIds: new Set(["t-a1", "t-b1", "t-b2"]) });
    renderHook(() => useKeyboardShortcuts());
    press("e");
    await waitFor(() => expect(archiveThread).toHaveBeenCalledTimes(3));
    expect(archiveThread).toHaveBeenCalledWith("acc-a", "t-a1", []);
    expect(archiveThread).toHaveBeenCalledWith("acc-b", "t-b1", []);
    expect(archiveThread).toHaveBeenCalledWith("acc-b", "t-b2", []);
  });

  it("trashes the open thread in its own account even when another account is active", async () => {
    nav.selectedId = "t-b1";
    renderHook(() => useKeyboardShortcuts());
    press("#");
    await waitFor(() => expect(trashThread).toHaveBeenCalledTimes(1));
    expect(trashThread).toHaveBeenCalledWith("acc-b", "t-b1", []);
  });

  it("stars, pins and reports spam in the thread's account", async () => {
    nav.selectedId = "t-b2";
    renderHook(() => useKeyboardShortcuts());
    press("s");
    await waitFor(() => expect(starThread).toHaveBeenCalledWith("acc-b", "t-b2", [], true));
    press("p");
    await waitFor(() => expect(pinThread).toHaveBeenCalledWith("acc-b", "t-b2"));
    press("!");
    await waitFor(() => expect(spamThread).toHaveBeenCalledWith("acc-b", "t-b2", [], true));
  });

  it("keeps single-account behaviour unchanged", async () => {
    nav.label = "inbox";
    useThreadStore.getState().setThreads([makeThread("t-a1", "acc-a")]);
    nav.selectedId = "t-a1";
    renderHook(() => useKeyboardShortcuts());
    press("e");
    await waitFor(() => expect(archiveThread).toHaveBeenCalledWith("acc-a", "t-a1", []));
  });
});
