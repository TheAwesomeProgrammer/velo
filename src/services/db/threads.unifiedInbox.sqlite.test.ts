// @vitest-environment node
/**
 * Runs getUnifiedInboxThreads' SQL against a real SQLite engine (node:sqlite,
 * Node >= 22.5). Skipped on runtimes without node:sqlite (e.g. Node 20 in CI);
 * the SQL shape is also covered by the mocked tests in threads.test.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));

import { getDb } from "@/services/db/connection";
import { getThreadsForAccount, getUnifiedInboxThreads } from "./threads";

interface SqliteStatement {
  all: (...params: unknown[]) => unknown[];
}
interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
}
interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabase;
}

let sqlite: SqliteModule | null = null;
try {
  const specifier = "node:sqlite";
  sqlite = (await import(/* @vite-ignore */ specifier)) as SqliteModule;
} catch {
  sqlite = null;
}

const SCHEMA = `
CREATE TABLE threads (
  id TEXT NOT NULL, account_id TEXT NOT NULL, subject TEXT, snippet TEXT,
  last_message_at INTEGER, message_count INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0,
  is_starred INTEGER DEFAULT 0, is_important INTEGER DEFAULT 0, has_attachments INTEGER DEFAULT 0,
  is_snoozed INTEGER DEFAULT 0, snooze_until INTEGER, is_pinned INTEGER DEFAULT 0, is_muted INTEGER DEFAULT 0,
  PRIMARY KEY (account_id, id)
);
CREATE TABLE thread_labels (account_id TEXT, thread_id TEXT, label_id TEXT, PRIMARY KEY (account_id, thread_id, label_id));
CREATE TABLE thread_categories (account_id TEXT, thread_id TEXT, category TEXT, is_manual INTEGER DEFAULT 0, PRIMARY KEY (account_id, thread_id));
CREATE TABLE messages (id TEXT, account_id TEXT, thread_id TEXT, from_name TEXT, from_address TEXT, date INTEGER, PRIMARY KEY (account_id, id));
`;

function seed(db: SqliteDatabase) {
  const rows: [string, string, number, string[], string | null, number?][] = [
    // [account, thread, last_message_at, labels, category, pinned]
    ["acc-a", "a1", 100, ["INBOX"], null],
    ["acc-a", "a2", 400, ["INBOX"], "Social"],
    ["acc-a", "a3", 900, ["SENT"], null], // not in inbox
    ["acc-b", "b1", 300, ["INBOX"], "Primary"],
    ["acc-b", "b2", 50, ["INBOX"], null, 1], // pinned, old
    ["acc-c", "c1", 800, ["INBOX"], null], // account not requested
    // same conversation delivered to two accounts (IMAP ids collide)
    ["acc-a", "dup", 500, ["INBOX"], null],
    ["acc-b", "dup", 600, ["INBOX"], null],
  ];
  for (const [acc, id, ts, labels, cat, pinned] of rows) {
    db.prepare(
      "INSERT INTO threads (id, account_id, subject, last_message_at, is_pinned) VALUES (?, ?, ?, ?, ?)",
    ).all(id, acc, `subject ${id}`, ts, pinned ?? 0);
    for (const l of labels) {
      db.prepare("INSERT INTO thread_labels VALUES (?, ?, ?)").all(acc, id, l);
    }
    if (cat) db.prepare("INSERT INTO thread_categories (account_id, thread_id, category) VALUES (?, ?, ?)").all(acc, id, cat);
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)").all(`m-${acc}-${id}`, acc, id, `Sender ${id}`, `${id}@example.com`, ts);
  }
}

describe.skipIf(!sqlite)("getUnifiedInboxThreads (real SQLite)", () => {
  let db: SqliteDatabase;

  beforeAll(() => {
    // Adapter matching the tauri-plugin-sql API used by the services ($1..$n params)
    vi.mocked(getDb).mockImplementation(async () => ({
      select: async (sql: string, params: unknown[] = []) =>
        db.prepare(sql.replace(/\$(\d+)/g, "?$1")).all(...params),
      execute: async () => ({ rowsAffected: 0 }),
    }) as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  beforeEach(() => {
    db = new sqlite!.DatabaseSync(":memory:");
    db.exec(SCHEMA);
    seed(db);
  });

  it("merges inbox threads of the requested accounts, pinned first then newest first", async () => {
    const rows = await getUnifiedInboxThreads(["acc-a", "acc-b"], null);
    expect(rows.map((r) => `${r.account_id}/${r.id}`)).toEqual([
      "acc-b/b2", // pinned
      "acc-b/dup", // newer copy of the shared conversation
      "acc-a/a2",
      "acc-b/b1",
      "acc-a/a1",
    ]);
    expect(rows[0]?.from_address).toBe("b2@example.com");
  });

  it("filters by category across accounts (Primary includes uncategorized)", async () => {
    const primary = await getUnifiedInboxThreads(["acc-a", "acc-b"], "Primary");
    expect(primary.map((r) => r.id).sort()).toEqual(["a1", "b1", "b2", "dup"]);
    const social = await getUnifiedInboxThreads(["acc-a", "acc-b"], "Social");
    expect(social.map((r) => `${r.account_id}/${r.id}`)).toEqual(["acc-a/a2"]);
  });

  it("pages with limit/offset", async () => {
    const page1 = await getUnifiedInboxThreads(["acc-a", "acc-b"], null, 2, 0);
    const page2 = await getUnifiedInboxThreads(["acc-a", "acc-b"], null, 2, 2);
    expect(page1.map((r) => r.id)).toEqual(["b2", "dup"]);
    expect(page2.map((r) => r.id)).toEqual(["a2", "b1"]);
  });

  it("includes a third account only when requested", async () => {
    const rows = await getUnifiedInboxThreads(["acc-a", "acc-b", "acc-c"], null);
    expect(rows.map((r) => r.id)).toContain("c1");
  });
});

describe.skipIf(!sqlite)("getThreadsForAccount without a label (All Mail, real SQLite)", () => {
  let db: SqliteDatabase;

  beforeAll(() => {
    vi.mocked(getDb).mockImplementation(async () => ({
      select: async (sql: string, params: unknown[] = []) =>
        db.prepare(sql.replace(/\$(\d+)/g, "?$1")).all(...params),
      execute: async () => ({ rowsAffected: 0 }),
    }) as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  beforeEach(() => {
    db = new sqlite!.DatabaseSync(":memory:");
    db.exec(SCHEMA);
    seed(db);
  });

  it("returns a thread once even when its latest messages share a timestamp", async () => {
    // Second message with the same date as the latest one (e.g. two mails
    // delivered in the same second) used to duplicate the row.
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)").all("m-acc-a-a2-bis", "acc-a", "a2", "Sender a2", "a2@example.com", 400);
    const rows = await getThreadsForAccount("acc-a");
    expect(rows.map((r) => r.id)).toEqual(["a3", "dup", "a2", "a1"]);
  });
});
