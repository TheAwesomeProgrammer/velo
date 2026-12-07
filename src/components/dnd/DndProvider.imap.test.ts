import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/services/emailActions", () => ({
  addThreadLabel: vi.fn(),
  removeThreadLabel: vi.fn(),
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
  spamThread: vi.fn(),
  starThread: vi.fn(),
  moveThread: vi.fn(),
}));

import { applyImapDrop } from "./DndProvider";
import {
  addThreadLabel,
  archiveThread,
  trashThread,
  spamThread,
  starThread,
  moveThread,
} from "@/services/emailActions";

describe("applyImapDrop (IMAP drag & drop becomes a server move)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("trash / spam / archive use the real actions", async () => {
    expect(await applyImapDrop("a", "t", "trash", "inbox")).toBe(true);
    expect(trashThread).toHaveBeenCalledWith("a", "t", []);
    expect(await applyImapDrop("a", "t", "spam", "inbox")).toBe(true);
    expect(spamThread).toHaveBeenCalledWith("a", "t", [], true);
    expect(await applyImapDrop("a", "t", "archive", "inbox")).toBe(true);
    expect(archiveThread).toHaveBeenCalledWith("a", "t", []);
  });

  it("user folders and INBOX become moveThread with the label id", async () => {
    expect(await applyImapDrop("a", "t", "folder-Sorted.Travel", "inbox")).toBe(true);
    expect(moveThread).toHaveBeenCalledWith("a", "t", [], "folder-Sorted.Travel");
    expect(await applyImapDrop("a", "t", "inbox", "archive")).toBe(true);
    expect(moveThread).toHaveBeenCalledWith("a", "t", [], "INBOX");
  });

  it("starred flags instead of moving; sent/drafts/same folder are ignored", async () => {
    expect(await applyImapDrop("a", "t", "starred", "inbox")).toBe(false);
    expect(starThread).toHaveBeenCalledWith("a", "t", [], true);
    expect(await applyImapDrop("a", "t", "sent", "inbox")).toBe(false);
    expect(await applyImapDrop("a", "t", "inbox", "inbox")).toBe(false);
    expect(moveThread).not.toHaveBeenCalled();
    expect(addThreadLabel).not.toHaveBeenCalled();
  });
});
