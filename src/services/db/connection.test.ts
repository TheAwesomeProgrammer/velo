import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock Database before importing module under test
const mockExecute = vi.fn();
const mockSelect = vi.fn();
const mockDb = { execute: mockExecute, select: mockSelect, path: "sqlite:velo.db" };
const mockLoad = vi.fn(() => Promise.resolve(mockDb));

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: (...args: unknown[]) => mockLoad(...(args as [])),
  },
}));

// Use dynamic import so mocks are in place
const { withTransaction, getDb, isBusyError, withBusyRetry } = await import("./connection");

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("getDb", () => {
  it("returns the same instance on repeated calls and loads the plugin once", async () => {
    const [db1, db2] = await Promise.all([getDb(), getDb()]);
    const db3 = await getDb();
    expect(db1).toBe(db2);
    expect(db1).toBe(db3);
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it("enables WAL journal mode when opening the database", () => {
    expect(mockSelect).toHaveBeenCalledWith("PRAGMA journal_mode=WAL", []);
  });

  it("exposes non-wrapped properties of the underlying Database", async () => {
    const db = await getDb();
    expect(db.path).toBe("sqlite:velo.db");
  });
});

describe("withTransaction (issue #240)", () => {
  beforeEach(() => {
    mockExecute.mockReset();
    mockSelect.mockReset();
    mockExecute.mockResolvedValue({ rowsAffected: 1 });
  });

  it("never sends BEGIN/COMMIT/ROLLBACK to the pooled connection", async () => {
    await withTransaction(async (db) => {
      await db.execute("INSERT INTO t VALUES (1)", []);
    });
    await withTransaction(async () => {
      throw new Error("boom");
    }).catch(() => {});

    const sqls = mockExecute.mock.calls.map((c) => String(c[0]).toUpperCase());
    expect(sqls).toEqual(["INSERT INTO T VALUES (1)"]);
    for (const sql of sqls) {
      expect(sql).not.toMatch(/^(BEGIN|COMMIT|ROLLBACK|END)\b/);
    }
  });

  it("propagates callback errors", async () => {
    await expect(
      withTransaction(async () => {
        throw new Error("callback failed");
      }),
    ).rejects.toThrow("callback failed");
  });

  it("serialises concurrent batches", async () => {
    const log: string[] = [];
    const tx1 = withTransaction(async () => {
      log.push("tx1-start");
      await tick(10);
      log.push("tx1-end");
    });
    const tx2 = withTransaction(async () => {
      log.push("tx2-start");
    });
    await Promise.all([tx1, tx2]);
    expect(log).toEqual(["tx1-start", "tx1-end", "tx2-start"]);
  });

  it("unblocks the next batch even if the current one fails", async () => {
    const tx1 = withTransaction(async () => {
      throw new Error("tx1 failed");
    }).catch(() => {});
    let tx2Ran = false;
    const tx2 = withTransaction(async () => {
      tx2Ran = true;
    });
    await Promise.all([tx1, tx2]);
    expect(tx2Ran).toBe(true);
  });
});

describe("write serialisation", () => {
  beforeEach(() => {
    mockExecute.mockReset();
    mockSelect.mockReset();
  });

  it("never runs two writes concurrently, even from parallel callers", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockExecute.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick(2);
      inFlight--;
      return { rowsAffected: 1 };
    });

    const db = await getDb();
    // Simulate several accounts syncing in parallel
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => db.execute(`INSERT INTO t VALUES (${i})`, [])),
    );

    expect(mockExecute).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBe(1);
  });

  it("does not serialise reads behind writes", async () => {
    let releaseWrite!: () => void;
    mockExecute.mockImplementation(
      () => new Promise((r) => (releaseWrite = () => r({ rowsAffected: 1 }))),
    );
    mockSelect.mockResolvedValue([{ n: 1 }]);

    const db = await getDb();
    const write = db.execute("UPDATE t SET x = 1", []);
    await tick();
    await expect(db.select("SELECT 1 AS n", [])).resolves.toEqual([{ n: 1 }]);
    releaseWrite();
    await write;
  });

  it("a failed write does not block subsequent writes", async () => {
    mockExecute.mockRejectedValueOnce(new Error("constraint failed"));
    mockExecute.mockResolvedValue({ rowsAffected: 1 });
    const db = await getDb();
    await expect(db.execute("INSERT bad", [])).rejects.toThrow("constraint failed");
    await expect(db.execute("INSERT good", [])).resolves.toEqual({ rowsAffected: 1 });
  });
});

describe("SQLITE_BUSY handling", () => {
  beforeEach(() => {
    mockExecute.mockReset();
    mockSelect.mockReset();
  });

  it("recognises sqlx busy/locked errors", () => {
    expect(isBusyError("error returned from database: (code: 5) database is locked")).toBe(true);
    expect(isBusyError(new Error("(code: 6) database table is locked"))).toBe(true);
    expect(isBusyError("SQLITE_BUSY")).toBe(true);
    expect(isBusyError("UNIQUE constraint failed: messages.id")).toBe(false);
    expect(isBusyError(null)).toBe(false);
  });

  it("retries a write that hits SQLITE_BUSY and then succeeds", async () => {
    mockExecute
      .mockRejectedValueOnce("error returned from database: (code: 5) database is locked")
      .mockRejectedValueOnce("error returned from database: (code: 5) database is locked")
      .mockResolvedValue({ rowsAffected: 1 });
    const db = await getDb();
    await expect(db.execute("INSERT INTO t VALUES (1)", [])).resolves.toEqual({ rowsAffected: 1 });
    expect(mockExecute).toHaveBeenCalledTimes(3);
  });

  it("retries reads that hit SQLITE_BUSY", async () => {
    mockSelect.mockRejectedValueOnce("database is locked").mockResolvedValue([]);
    const db = await getDb();
    await expect(db.select("SELECT 1", [])).resolves.toEqual([]);
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-busy errors", async () => {
    const op = vi.fn().mockRejectedValue(new Error("syntax error"));
    await expect(withBusyRetry(op)).rejects.toThrow("syntax error");
    expect(op).toHaveBeenCalledTimes(1);
  });

  it("gives up after the max number of attempts", async () => {
    const op = vi.fn().mockRejectedValue("database is locked");
    await expect(withBusyRetry(op, 3)).rejects.toBe("database is locked");
    expect(op).toHaveBeenCalledTimes(3);
  });
});
