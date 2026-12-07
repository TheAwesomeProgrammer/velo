import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return {
    ...actual,
    getDb: vi.fn(),
  };
});

import { getDb } from "@/services/db/connection";
import { muteThread, unmuteThread, getMutedThreadIds, deleteAllThreadsForAccount, getUnifiedInboxThreads } from "./threads";
import { createMockDb } from "@/test/mocks";

const mockDb = createMockDb();

describe("threads service - deleteAllThreadsForAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  it("deletes all threads for the given account", async () => {
    await deleteAllThreadsForAccount("acc-1");

    expect(mockDb.execute).toHaveBeenCalledWith(
      "DELETE FROM threads WHERE account_id = $1",
      ["acc-1"],
    );
  });
});

describe("threads service - mute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  describe("muteThread", () => {
    it("calls db.execute with correct SQL to set is_muted = 1", async () => {
      await muteThread("acc-1", "thread-1");

      expect(mockDb.execute).toHaveBeenCalledWith(
        "UPDATE threads SET is_muted = 1 WHERE account_id = $1 AND id = $2",
        ["acc-1", "thread-1"],
      );
    });
  });

  describe("unmuteThread", () => {
    it("calls db.execute with correct SQL to set is_muted = 0", async () => {
      await unmuteThread("acc-1", "thread-1");

      expect(mockDb.execute).toHaveBeenCalledWith(
        "UPDATE threads SET is_muted = 0 WHERE account_id = $1 AND id = $2",
        ["acc-1", "thread-1"],
      );
    });
  });

  describe("getMutedThreadIds", () => {
    it("returns a Set of muted thread IDs", async () => {
      mockDb.select.mockResolvedValueOnce([
        { id: "thread-1" },
        { id: "thread-3" },
      ]);

      const result = await getMutedThreadIds("acc-1");

      expect(mockDb.select).toHaveBeenCalledWith(
        "SELECT id FROM threads WHERE account_id = $1 AND is_muted = 1",
        ["acc-1"],
      );
      expect(result).toBeInstanceOf(Set);
      expect(result.size).toBe(2);
      expect(result.has("thread-1")).toBe(true);
      expect(result.has("thread-3")).toBe(true);
    });

    it("returns an empty Set when no threads are muted", async () => {
      mockDb.select.mockResolvedValueOnce([]);

      const result = await getMutedThreadIds("acc-1");

      expect(result.size).toBe(0);
    });
  });
});

describe("threads service - getUnifiedInboxThreads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  it("returns [] without querying when there are no accounts", async () => {
    const result = await getUnifiedInboxThreads([], null);
    expect(result).toEqual([]);
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it("queries INBOX threads across all given accounts, newest first, with paging params last", async () => {
    await getUnifiedInboxThreads(["acc-1", "acc-2", "acc-3"], null, 50, 100);

    const [sql, params] = mockDb.select.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("t.account_id IN ($1, $2, $3)");
    expect(sql).toContain("tl.label_id = 'INBOX'");
    expect(sql).not.toContain("thread_categories");
    expect(sql).toContain("ORDER BY is_pinned DESC, last_message_at DESC");
    expect(sql).toContain("LIMIT $4 OFFSET $5");
    // duplicate thread ids across accounts are collapsed to one row
    expect(sql).toContain("PARTITION BY t.id");
    expect(sql).toContain("dup_rank = 1");
    expect(params).toEqual(["acc-1", "acc-2", "acc-3", 50, 100]);
  });

  it("treats 'All' like no category", async () => {
    await getUnifiedInboxThreads(["acc-1"], "All");
    const [sql, params] = mockDb.select.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).not.toContain("thread_categories");
    expect(params).toEqual(["acc-1", 50, 0]);
  });

  it("Primary includes uncategorized threads", async () => {
    await getUnifiedInboxThreads(["acc-1", "acc-2"], "Primary");
    const [sql, params] = mockDb.select.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("LEFT JOIN thread_categories tc");
    expect(sql).toContain("(tc.category IS NULL OR tc.category = 'Primary')");
    expect(params).toEqual(["acc-1", "acc-2", 50, 0]);
  });

  it("filters other categories with a bound parameter", async () => {
    await getUnifiedInboxThreads(["acc-1", "acc-2"], "Social", 25, 0);
    const [sql, params] = mockDb.select.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("tc.category = $3");
    expect(sql).toContain("LIMIT $4 OFFSET $5");
    expect(params).toEqual(["acc-1", "acc-2", "Social", 25, 0]);
  });
});
