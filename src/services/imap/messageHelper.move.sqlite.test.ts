// @vitest-environment node
/**
 * applyImapMoveToLocalDb against a real SQLite engine (node:sqlite, Node >= 22.5).
 * Skipped where node:sqlite is unavailable.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

vi.mock("../db/connection", () => ({ getDb: vi.fn() }));

import { getDb } from "../db/connection";
import { applyImapMoveToLocalDb, resolveImapFolderPath, _resetMessageColumnsCache } from "./messageHelper";

interface Stmt { all: (...p: unknown[]) => unknown[]; run: (...p: unknown[]) => unknown }
interface SqliteDb { exec: (sql: string) => void; prepare: (sql: string) => Stmt }
interface SqliteModule { DatabaseSync: new (path: string) => SqliteDb }

let sqlite: SqliteModule | null = null;
try {
  const specifier = "node:sqlite";
  sqlite = (await import(/* @vite-ignore */ specifier)) as SqliteModule;
} catch {
  sqlite = null;
}

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE messages (id TEXT NOT NULL, account_id TEXT NOT NULL, thread_id TEXT, subject TEXT,
  date INTEGER, is_read INTEGER, imap_uid INTEGER, imap_folder TEXT, PRIMARY KEY (account_id, id));
CREATE TABLE attachments (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, account_id TEXT NOT NULL, filename TEXT,
  FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE);
CREATE TABLE follow_up_reminders (id TEXT PRIMARY KEY, account_id TEXT, thread_id TEXT, message_id TEXT);
CREATE TABLE link_scan_results (message_id TEXT, account_id TEXT, result_json TEXT, PRIMARY KEY (message_id, account_id));
CREATE TABLE labels (id TEXT, account_id TEXT, name TEXT, imap_folder_path TEXT, PRIMARY KEY (account_id, id));
`;

describe.skipIf(!sqlite)("applyImapMoveToLocalDb (real SQLite)", () => {
  let db: SqliteDb;

  beforeAll(() => {
    vi.mocked(getDb).mockImplementation(async () => ({
      select: async (sql: string, params: unknown[] = []) =>
        db.prepare(sql.replace(/\$(\d+)/g, "?$1")).all(...params),
      execute: async (sql: string, params: unknown[] = []) => {
        db.prepare(sql.replace(/\$(\d+)/g, "?$1")).run(...params);
        return { rowsAffected: 1 };
      },
    }) as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  beforeEach(() => {
    _resetMessageColumnsCache();
    db = new sqlite!.DatabaseSync(":memory:");
    db.exec(SCHEMA);
    const ins = db.prepare("INSERT INTO messages VALUES (?, 'a', 't1', ?, ?, 0, ?, ?)");
    ins.run("imap-a-INBOX-100", "hello", 1000, 100, "INBOX");
    ins.run("imap-a-INBOX-101", "again", 2000, 101, "INBOX");
    db.prepare("INSERT INTO attachments VALUES ('att1', 'imap-a-INBOX-100', 'a', 'x.pdf')").run();
    db.prepare("INSERT INTO link_scan_results VALUES ('imap-a-INBOX-100', 'a', '{}')").run();
    db.prepare("INSERT INTO labels VALUES ('folder-Sorted.Travel', 'a', 'Travel', 'Sorted.Travel')").run();
  });

  it("re-keys moved rows (and their dependants) to the COPYUID destination", async () => {
    await applyImapMoveToLocalDb("a", "INBOX", "Archive", [100, 101], [[100, 7], [101, 8]]);

    const rows = db.prepare("SELECT id, imap_uid, imap_folder, subject, thread_id FROM messages ORDER BY id").all();
    expect(rows).toEqual([
      { id: "imap-a-Archive-7", imap_uid: 7, imap_folder: "Archive", subject: "hello", thread_id: "t1" },
      { id: "imap-a-Archive-8", imap_uid: 8, imap_folder: "Archive", subject: "again", thread_id: "t1" },
    ]);
    expect(db.prepare("SELECT message_id FROM attachments").all()).toEqual([{ message_id: "imap-a-Archive-7" }]);
    expect(db.prepare("SELECT message_id FROM link_scan_results").all()).toEqual([{ message_id: "imap-a-Archive-7" }]);
  });

  it("round-trips (archive and back) without duplicates", async () => {
    await applyImapMoveToLocalDb("a", "INBOX", "Archive", [100], [[100, 7]]);
    await applyImapMoveToLocalDb("a", "Archive", "INBOX", [7], [[7, 32200]]);
    const ids = db.prepare("SELECT id FROM messages ORDER BY id").all().map((r) => (r as { id: string }).id);
    expect(ids).toEqual(["imap-a-INBOX-101", "imap-a-INBOX-32200"]);
  });

  it("drops the stale source row when the server reports no new UID", async () => {
    await applyImapMoveToLocalDb("a", "INBOX", "Archive", [101], []);
    const ids = db.prepare("SELECT id FROM messages").all().map((r) => (r as { id: string }).id);
    expect(ids).toEqual(["imap-a-INBOX-100"]);
  });

  it("does not duplicate when sync already stored the destination copy", async () => {
    db.prepare("INSERT INTO messages VALUES ('imap-a-Archive-7', 'a', 't1', 'hello', 1000, 0, 7, 'Archive')").run();
    await applyImapMoveToLocalDb("a", "INBOX", "Archive", [100], [[100, 7]]);
    const ids = db.prepare("SELECT id FROM messages ORDER BY id").all().map((r) => (r as { id: string }).id);
    expect(ids).toEqual(["imap-a-Archive-7", "imap-a-INBOX-101"]);
  });

  it("resolveImapFolderPath maps label ids to folder paths", async () => {
    expect(await resolveImapFolderPath("a", "folder-Sorted.Travel")).toBe("Sorted.Travel");
    expect(await resolveImapFolderPath("a", "folder-Unknown.X")).toBe("Unknown.X");
    expect(await resolveImapFolderPath("a", "INBOX")).toBe("INBOX");
  });
});
