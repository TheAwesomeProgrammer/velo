import Database from "@tauri-apps/plugin-sql";

/*
 * Why this module looks the way it does (upstream issue #240):
 *
 * tauri-plugin-sql opens the database through an sqlx *connection pool*
 * (up to 10 connections). Every `db.execute()` / `db.select()` IPC call
 * borrows an arbitrary connection from that pool. Issuing
 * `BEGIN TRANSACTION`, the statements and `COMMIT` as separate calls
 * therefore spreads one logical transaction over several physical
 * connections: the connection that ran BEGIN takes the write lock and goes
 * back to the pool with the transaction still open, the follow-up writes
 * land on other connections and block for the full busy_timeout (5s each)
 * and then fail with SQLITE_BUSY ("database is locked"), and the COMMIT
 * fails with "cannot commit - no transaction is active". Large IMAP
 * mailboxes issue thousands of such writes, so sync appears frozen.
 *
 * The fix:
 *  1. Never issue BEGIN/COMMIT/ROLLBACK from withTransaction(). Every write
 *     is a short, independent autocommit statement.
 *  2. Funnel all writes from this process through a single in-process FIFO
 *     write lock, so no two writes from the app ever compete for SQLite's
 *     single writer slot (reads stay concurrent).
 *  3. Switch the database to WAL so readers never block the writer and vice
 *     versa.
 *  4. Retry statements that still hit SQLITE_BUSY/SQLITE_LOCKED (e.g. the
 *     write lock is held by another process or a stray pooled connection)
 *     with bounded exponential backoff instead of failing the whole sync.
 *
 * Trade-off: withTransaction() batches are no longer all-or-nothing. Sync
 * writes are idempotent upserts that reconcile on the next pass, so this
 * is acceptable (and strictly better than the previous behaviour where
 * the "transaction" was never atomic anyway).
 */

let dbPromise: Promise<Database> | null = null;

/** Max attempts for a statement that fails with SQLITE_BUSY / SQLITE_LOCKED. */
export const BUSY_MAX_ATTEMPTS = 8;
const BUSY_BASE_DELAY_MS = 50;
const BUSY_MAX_DELAY_MS = 2_000;

/**
 * True if the error is SQLite's "database is locked" / "table is locked"
 * (SQLITE_BUSY = 5, SQLITE_LOCKED = 6), as surfaced by sqlx through Tauri IPC.
 */
export function isBusyError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  return (
    msg.includes("database is locked") ||
    msg.includes("database table is locked") ||
    msg.includes("sqlite_busy") ||
    msg.includes("sqlite_locked") ||
    msg.includes("(code: 5)") ||
    msg.includes("(code: 6)")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `op`, retrying with exponential backoff while it fails with a
 * busy/locked error. Non-busy errors are rethrown immediately.
 */
export async function withBusyRetry<T>(
  op: () => Promise<T>,
  maxAttempts = BUSY_MAX_ATTEMPTS,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await op();
    } catch (err) {
      attempt++;
      if (!isBusyError(err) || attempt >= maxAttempts) throw err;
      const wait = Math.min(BUSY_BASE_DELAY_MS * 2 ** (attempt - 1), BUSY_MAX_DELAY_MS);
      console.warn(`[db] SQLITE_BUSY, retrying in ${wait}ms (attempt ${attempt}/${maxAttempts})`);
      await sleep(wait);
    }
  }
}

// ---------------------------------------------------------------------------
// Process-wide write lock
// ---------------------------------------------------------------------------

let writeChain: Promise<void> = Promise.resolve();

/**
 * Run `fn` exclusively with respect to all other writes issued through
 * getDb(). FIFO ordering; a failing write never blocks later ones.
 */
export function runExclusiveWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function wrapDatabase(raw: Database): Database {
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === "execute") {
        return (query: string, bindValues?: unknown[]) =>
          runExclusiveWrite(() => withBusyRetry(() => target.execute(query, bindValues)));
      }
      if (prop === "select") {
        return <T>(query: string, bindValues?: unknown[]) =>
          withBusyRetry(() => target.select<T>(query, bindValues));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function openDatabase(): Promise<Database> {
  const raw = await Database.load("sqlite:velo.db");
  // WAL is persistent in the database file, so setting it once on any
  // connection applies to the whole pool (and to future launches).
  try {
    await raw.select("PRAGMA journal_mode=WAL", []);
  } catch (err) {
    console.warn("[db] Failed to enable WAL journal mode:", err);
  }
  return wrapDatabase(raw);
}

export async function getDb(): Promise<Database> {
  if (!dbPromise) {
    dbPromise = openDatabase().catch((err) => {
      dbPromise = null; // allow a later retry
      throw err;
    });
  }
  return dbPromise;
}

/**
 * Build a dynamic SQL UPDATE statement from a set of field updates.
 * Returns null if no fields to update.
 */
export function buildDynamicUpdate(
  table: string,
  idColumn: string,
  id: unknown,
  fields: [string, unknown][],
): { sql: string; params: unknown[] } | null {
  if (fields.length === 0) return null;

  const sets: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  for (const [column, value] of fields) {
    sets.push(`${column} = $${idx++}`);
    params.push(value);
  }

  params.push(id);
  return {
    sql: `UPDATE ${table} SET ${sets.join(", ")} WHERE ${idColumn} = $${idx}`,
    params,
  };
}

/**
 * Serialise a batch of related DB writes.
 *
 * NOTE: this deliberately does NOT issue BEGIN/COMMIT — see the comment at
 * the top of this file. Batches run one after another (so two sync batches
 * never interleave), and each statement inside is an independent autocommit
 * write that goes through the process-wide write lock.
 */
let txQueue: Promise<void> = Promise.resolve();

export async function withTransaction(fn: (db: Database) => Promise<void>): Promise<void> {
  const prev = txQueue;
  let resolve!: () => void;
  txQueue = new Promise<void>((r) => {
    resolve = r;
  });

  try {
    await prev;
  } catch {
    // previous batch errored — that's fine, we can still proceed
  }

  try {
    const database = await getDb();
    await fn(database);
  } finally {
    resolve(); // always unblock the next queued batch
  }
}

/**
 * Execute a SELECT query and return the first result or null.
 */
export async function selectFirstBy<T>(
  query: string,
  params: unknown[] = [],
): Promise<T | null> {
  const db = await getDb();
  const rows = await db.select<T[]>(query, params);
  return rows[0] ?? null;
}

/**
 * Execute a COUNT(*) query and return whether any rows exist.
 */
export async function existsBy(
  query: string,
  params: unknown[] = [],
): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ count: number }[]>(query, params);
  return (rows[0]?.count ?? 0) > 0;
}

/**
 * Convert a boolean to SQLite integer (0 or 1).
 */
export function boolToInt(value: boolean | undefined | null): number {
  return value ? 1 : 0;
}
