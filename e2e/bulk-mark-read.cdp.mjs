#!/usr/bin/env node
/**
 * End-to-end test: mark several selected threads as read / unread.
 *
 * Drives the REAL installed Velo app (Tauri + WebView2) over the Chrome
 * DevTools Protocol with real pointer/keyboard input, and cross-checks every
 * state against Velo's SQLite DB, which is only ever opened READ-ONLY.
 *
 * Start Velo with a debugging port first (PowerShell):
 *   Get-Process velo | Stop-Process -Force
 *   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9223'
 *   Start-Process "$env:LOCALAPPDATA\Velo\velo.exe"
 *   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null
 *
 * Usage:
 *   node bulk-mark-read.cdp.mjs --observe [--view=inbox]   read-only, changes no mail
 *   node bulk-mark-read.cdp.mjs                            full test, toggles 3 read
 *                                                          Inbox threads and restores them
 * Options (or environment variable):
 *   --cdp=URL          VELO_CDP_URL      default http://127.0.0.1:9223
 *   --db=FILE          VELO_DB           default %APPDATA%\com.velomail.app\velo.db
 *   --log=FILE         VELO_LOG          default %LOCALAPPDATA%\com.velomail.app\logs\Velo.log
 *   --out=DIR          VELO_E2E_OUT      default ./artifacts/<timestamp> next to this file
 *   --view=NAME        (observe only)    inbox | all-inboxes | starred | sent | spam | all
 *   --pause=SECONDS    VELO_E2E_PAUSE    wait after each change (default 10)
 *   --settle=SECONDS   VELO_E2E_SETTLE   final wait for the server leg (default 130)
 *
 * playwright-core is resolved normally, else from $PLAYWRIGHT_CORE_DIR, else
 * from ../e2e-deps (npm install playwright-core there; no browser needed).
 *
 * The bar always shows "Mark selected as read" and "Mark selected as unread"
 * and disables the one that does not apply to the selection; the right-click
 * menu lists only the entries that apply.
 *
 * Exit code: 0 = pass, 1 = failed, 2 = the original read state of a thread
 * could not be confirmed (check the mailbox by hand). In observe mode 0 means
 * "observed cleanly and nothing changed", whether or not the bug is present.
 *
 * Output refers to threads by position and id, never by subject or sender.
 * Screenshots DO show subjects and senders: keep them local.
 */
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, openSync, readSync, closeSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const env = process.env;

const { values: args } = parseArgs({
  options: {
    observe: { type: "boolean", default: false },
    cdp: { type: "string", default: env.VELO_CDP_URL ?? "http://127.0.0.1:9223" },
    db: { type: "string", default: env.VELO_DB ?? join(env.APPDATA ?? "", "com.velomail.app", "velo.db") },
    log: { type: "string", default: env.VELO_LOG ?? join(env.LOCALAPPDATA ?? "", "com.velomail.app", "logs", "Velo.log") },
    out: { type: "string", default: env.VELO_E2E_OUT ?? join(HERE, "artifacts", new Date().toISOString().replace(/[:.]/g, "-")) },
    view: { type: "string", default: "inbox" },
    pause: { type: "string", default: env.VELO_E2E_PAUSE ?? "10" },
    settle: { type: "string", default: env.VELO_E2E_SETTLE ?? "130" },
  },
});

const OBSERVE = args.observe;
const OUT = resolve(args.out);
const PAUSE_MS = Number(args.pause) * 1000;
// Velo's IMAP timeouts add up to 120 s (connect 60 + SELECT 30 + STORE 30). A
// failed flag change must have surfaced (queued row, revert or error) by then.
const SETTLE_MS = Number(args.settle) * 1000;

const BAR_READ = "Mark selected as read";
const BAR_UNREAD = "Mark selected as unread";
const BAR_CLEAR = "Clear selection";
const MENU_READ = "Mark as Read";
const MENU_UNREAD = "Mark as Unread";
// Sidebar text of the views this script may visit. Trash and Drafts are left
// out on purpose: "Delete" is permanent there and a click opens the composer.
const VIEWS = { inbox: "Inbox", "all-inboxes": "All inboxes", starred: "Starred", sent: "Sent", spam: "Spam", all: "All Mail" };

// ---------------------------------------------------------------- reporting

const results = [];
let aborted = false;
let restoring = false;

function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
  return !!ok;
}
/** A check the following steps depend on: stop (and restore) when it fails. */
function must(name, ok, detail) {
  if (!check(name, ok, detail)) throw new Error(`stopped after failed check: ${name}`);
}
const info = (msg) => console.log(`      ${msg}`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function sleep(ms) {
  const end = Date.now() + ms;
  do {
    if (aborted && !restoring) throw new Error("aborted by signal");
    sampleQueue();
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(500, end - Date.now()))));
  } while (Date.now() < end);
}
/** Poll fn until it returns true. Resolves to false on timeout. */
async function until(fn, timeoutMs = 10_000, everyMs = 200) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() >= end) return false;
    await sleep(everyMs);
  }
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.log(`\n${sig}: stopping, touched threads will be restored first`);
    aborted = true;
  });
}

// ----------------------------------------------------------- DB (read-only)

const db = new DatabaseSync(args.db, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000");

/** Read state and labels of one thread. Ids must be unique across accounts. */
function dbThread(id) {
  const rows = db.prepare("SELECT account_id, is_read FROM threads WHERE id = ?").all(id);
  if (rows.length !== 1) return { id, error: `${rows.length} DB rows for this thread id` };
  const { account_id, is_read } = rows[0];
  const m = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(is_read), 0) AS r FROM messages WHERE account_id = ? AND thread_id = ?")
    .get(account_id, id);
  const labels = db
    .prepare("SELECT label_id FROM thread_labels WHERE account_id = ? AND thread_id = ? AND label_id <> 'UNREAD' ORDER BY label_id")
    .all(account_id, id)
    .map((l) => l.label_id);
  return { id, isRead: is_read, messages: m.n, messagesRead: m.r, labels };
}
function dbAll(ids, read) {
  return ids.every((id) => {
    const t = dbThread(id);
    return !t.error && t.isRead === (read ? 1 : 0) && t.messagesRead === (read ? t.messages : 0);
  });
}
const brief = (t) => (t.error ? t : { id: t.id, is_read: t.isRead, messages: t.messages, messages_read: t.messagesRead });

let watchedIds = [];
const queueSeen = new Map();
function queueRows(ids) {
  if (ids.length === 0) return [];
  return db
    .prepare(`SELECT id, operation_type, status, retry_count, error_message FROM pending_operations WHERE resource_id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids);
}
/** Runs during every wait, so rows that are queued and later drained are seen too. */
function sampleQueue() {
  for (const r of queueRows(watchedIds)) {
    queueSeen.set(r.id, `${r.operation_type}/${r.status}/retries=${r.retry_count}${r.error_message ? `/${r.error_message}` : ""}`);
  }
  readLog();
}

// ------------------------------------------------------------------ app log

// Follow the log from "now". The Tauri log plugin rotates at a small size by
// starting a new file, so a shrinking file means: read it from the start.
let logPos = existsSync(args.log) ? statSync(args.log).size : 0;
let logTail = "";
const logErrors = [];
const LOG_FLAG_ERROR = /UID STORE (failed|timed out)|imap_set_flags|set_flags|markRead/i;
function readLog() {
  if (!existsSync(args.log)) return;
  const fd = openSync(args.log, "r");
  try {
    // Not statSync: NTFS updates a path's size lazily while Velo holds the file
    const probe = Buffer.alloc(64 * 1024);
    if (logPos > 0 && readSync(fd, probe, 0, 1, logPos - 1) === 0) logPos = 0;
    for (let n; (n = readSync(fd, probe, 0, probe.length, logPos)) > 0; ) {
      logPos += n;
      logTail += probe.toString("utf8", 0, n);
    }
  } finally {
    closeSync(fd);
  }
  const lines = logTail.split("\n");
  logTail = lines.pop();
  for (const line of lines) if (LOG_FLAG_ERROR.test(line)) logErrors.push(line.trim().slice(0, 300));
}
// The size above can be stale for the same reason: skip what is already there
readLog();
logErrors.length = 0;

// ----------------------------------------------------------------- page (UI)

async function loadChromium() {
  try {
    const m = await import("playwright-core");
    return m.chromium ?? m.default.chromium;
  } catch (err) {
    if (err.code !== "ERR_MODULE_NOT_FOUND") throw err;
  }
  const dir = env.PLAYWRIGHT_CORE_DIR ?? join(HERE, "..", "e2e-deps");
  return createRequire(join(resolve(dir), "package.json"))("playwright-core").chromium;
}

let page;
const row = (id) => page.locator(`[data-thread-id=${JSON.stringify(id)}] > button`);
const bar = () => page.locator(`div:has(> div > button[title="${BAR_CLEAR}"])`);
const barButton = (title) => bar().locator(`button[title="${title}"]`);
const menu = () => page.locator('[role="menu"]:not([data-submenu-portal])');
const filterSelect = () => page.locator('select:has(option[value="unread"]):has(option[value="read"])');

/**
 * All list rows, top to bottom. Rows carry the DB thread id in data-thread-id.
 * Unread: the aria-label starts with "Unread email from " (else "email from ").
 * Multi-selected: the row button has class bg-accent/10 (aria-selected is the
 * thread open in the reading pane, not the multi-selection).
 */
function rows() {
  return page.evaluate(() =>
    [...document.querySelectorAll("[data-thread-id]")].map((el, index) => {
      const b = el.querySelector(":scope > button");
      return {
        index,
        id: el.getAttribute("data-thread-id"),
        unread: (b?.getAttribute("aria-label") ?? "").startsWith("Unread email from "),
        selected: !!b?.classList.contains("bg-accent/10"),
        open: b?.getAttribute("aria-selected") === "true",
      };
    }),
  );
}
async function uiState(ids) {
  const all = new Map((await rows()).map((r) => [r.id, r]));
  return ids.map((id) => all.get(id) ?? { id, missing: true });
}
const uiAll = async (ids, want) =>
  (await uiState(ids)).every((r) => !r.missing && Object.entries(want).every(([k, v]) => r[k] === v));

async function barInfo() {
  if ((await bar().count()) === 0) return null;
  return bar().evaluate((el) => ({
    count: Number(/(\d+) selected/.exec(el.textContent ?? "")?.[1] ?? NaN),
    buttons: [...el.querySelectorAll("button")].map((b) => ({
      title: b.getAttribute("title"),
      ariaLabel: b.getAttribute("aria-label"),
      text: b.textContent.trim() || null,
      disabled: b.disabled,
    })),
  }));
}
const barTitles = async () => ((await barInfo())?.buttons ?? []).map((b) => b.title).filter(Boolean);
/** Titles of the bar buttons that can be clicked (the fixed build always shows
 *  both read buttons and disables the one that does not apply). */
const barEnabledTitles = async () => ((await barInfo())?.buttons ?? []).filter((b) => !b.disabled).map((b) => b.title).filter(Boolean);

function menuItems() {
  return menu().locator('[role="menuitem"]').evaluateAll((els) =>
    els.map((el) => ({
      label: (el.querySelector("span.flex-1") ?? el).textContent.trim(),
      disabled: el.disabled,
    })),
  );
}
const readEntries = (items) => items.map((i) => i.label).filter((l) => l === MENU_READ || l === MENU_UNREAD);

async function shot(name, locator) {
  const file = join(OUT, `${name}.png`);
  await (locator ?? page).screenshot({ path: file });
  info(`screenshot ${file}`);
  return file;
}

function assertNoThreadOpen(when) {
  if (/\/thread\//.test(page.url())) throw new Error(`a thread was opened (${when}); stopping`);
}

async function goTo(view) {
  const label = VIEWS[view];
  if (!label) throw new Error(`unknown --view ${view}; use one of ${Object.keys(VIEWS).join(", ")}`);
  const byText = page.locator("nav button").filter({ has: page.locator("span", { hasText: new RegExp(`^${label}$`) }) });
  const nav = (await byText.count()) > 0 ? byText.first() : page.locator(`nav button[title^="${label}"]`).first();
  await nav.click();
  if (!(await until(() => new RegExp(`#/mail/${view}(\\?.*)?$`).test(page.url())))) throw new Error(`could not open view ${view}`);
  // Let the list load and the row entrance animation finish
  let last = "";
  await until(async () => {
    const key = (await rows()).map((r) => r.id).join();
    const stable = key !== "" && key === last;
    last = key;
    return stable;
  }, 15_000, 700);
}

async function setFilter(value) {
  if ((await filterSelect().inputValue()) !== value) {
    await filterSelect().selectOption(value);
    await sleep(500);
  }
}

/** Escape closes the menu first, then the selection. Neither touches mail. */
async function closeMenu() {
  if ((await menu().count()) === 0) return;
  await page.keyboard.press("Escape");
  if (!(await until(async () => (await menu().count()) === 0, 3000))) throw new Error("context menu did not close");
}
async function clearSelection() {
  await closeMenu();
  // Only press Escape with a selection: without one it leaves the open thread
  if ((await barInfo()) === null) return;
  await page.keyboard.press("Escape");
  if (await until(async () => (await barInfo()) === null, 3000)) return;
  await barButton(BAR_CLEAR).click(); // e.g. focus was in an input
  if (!(await until(async () => (await barInfo()) === null, 3000))) throw new Error("selection did not clear");
}

async function select(ids) {
  await clearSelection();
  for (const [i, id] of ids.entries()) {
    await row(id).click({ modifiers: ["Control"] });
    const ok = await until(async () => (await uiAll([id], { selected: true })) && (await barInfo())?.count === i + 1, 5000);
    assertNoThreadOpen("Ctrl+click");
    if (!ok) throw new Error(`Ctrl+click did not select thread ${id}`);
  }
}

async function openMenuOn(id) {
  await closeMenu();
  await row(id).click({ button: "right" });
  await menu().waitFor({ state: "visible", timeout: 5000 });
  await sleep(300); // position clamp + async quick steps
  assertNoThreadOpen("right-click");
  return menuItems();
}

// The only two functions that change mail state. Both refuse in observe mode
// and refuse anything but the read/unread controls.
async function clickBar(title) {
  if (OBSERVE || ![BAR_READ, BAR_UNREAD].includes(title)) throw new Error(`refusing to click "${title}"`);
  await barButton(title).click();
}
async function clickMenu(label) {
  if (OBSERVE || ![MENU_READ, MENU_UNREAD].includes(label)) throw new Error(`refusing to click "${label}"`);
  await menu().locator('[role="menuitem"]').filter({ has: page.locator("span.flex-1", { hasText: new RegExp(`^${label}$`) }) }).click();
}

// ------------------------------------------------------------- observe mode

async function observe(version) {
  await goTo(args.view);
  await clearSelection();
  const filter = await filterSelect().inputValue();
  // Changing the filter writes an app setting, so observe mode never does it
  must('read filter is "All"', filter === "all", filter);

  const list = await rows();
  must("at least 3 threads are listed", list.length >= 3, `${list.length} rows`);
  const picked = [...list.filter((r) => r.unread), ...list.filter((r) => !r.unread)].slice(0, 3);
  const ids = picked.map((r) => r.id);
  watchedIds = ids;
  const unread = picked.filter((r) => r.unread).length;
  const selectionKind = unread === 3 ? "unread" : unread === 0 ? "read" : "mixed";
  info(`${args.view}: ${list.length} rows, ${list.filter((r) => r.unread).length} unread; selecting ${selectionKind} threads at positions ${picked.map((r) => r.index + 1).join(", ")}`);

  const uiOf = async () => (await uiState(ids)).map((r) => (r.missing ? r : { id: r.id, unread: r.unread }));
  const before = { ui: await uiOf(), db: ids.map(dbThread) };
  must("DOM and DB agree on the read state before", before.db.every((t, i) => !t.error && t.isRead === (picked[i].unread ? 0 : 1)), before.db.map(brief));

  let barSeen, menuSeen;
  const screenshots = [];
  try {
    await select(ids);
    check("Ctrl+click selects without opening or marking a thread", same(await uiOf(), before.ui));
    await sleep(300); // bar slide-down
    barSeen = await barInfo();
    screenshots.push(await shot(`observe-${args.view}-bar`, bar()), await shot(`observe-${args.view}-selection`));
    menuSeen = await openMenuOn(ids[1]);
    check("selection survives the right-click", (await barInfo())?.count === 3);
    screenshots.push(await shot(`observe-${args.view}-menu`, menu()), await shot(`observe-${args.view}-menu-page`));
  } finally {
    await clearSelection();
  }
  await sleep(3000);
  const after = { ui: await uiOf(), db: ids.map(dbThread) };
  check("read state in the DOM is unchanged", same(before.ui, after.ui));
  check("read state, messages and labels in the DB are unchanged", same(before.db, after.db));
  check("nothing was queued for these threads", queueSeen.size === 0, [...queueSeen.values()]);
  check("selection is cleared, menu is closed, no thread is open", (await barInfo()) === null && (await menu().count()) === 0 && !/\/thread\//.test(page.url()));

  const titles = barSeen.buttons.map((b) => b.title).filter(Boolean);
  const enabledTitles = barSeen.buttons.filter((b) => !b.disabled).map((b) => b.title).filter(Boolean);
  const labels = menuSeen.map((i) => i.label);
  const entries = readEntries(menuSeen);
  const expectBar = [...(unread > 0 ? [BAR_READ] : []), ...(unread < 3 ? [BAR_UNREAD] : [])];
  const expectMenu = [...(unread > 0 ? [MENU_READ] : []), ...(unread < 3 ? [MENU_UNREAD] : [])];
  const summary = {
    mode: "observe",
    appVersion: version,
    view: args.view,
    selection: selectionKind,
    barButtonTitles: titles,
    barButtons: barSeen.buttons,
    menuLabels: labels,
    menuDisabled: menuSeen.filter((i) => i.disabled).map((i) => i.label),
    menuReadEntries: entries,
    threads: ids.map((id, i) => ({
      position: picked[i].index + 1,
      id,
      before: { ui: before.ui[i].unread ? "unread" : "read", ...brief(before.db[i]) },
      after: { ui: after.ui[i].unread ? "unread" : "read", ...brief(after.db[i]) },
    })),
    fixedBuildControls: {
      barMarkRead: titles.includes(BAR_READ),
      barMarkUnread: titles.includes(BAR_UNREAD),
      barEnabled: enabledTitles.filter((t) => t === BAR_READ || t === BAR_UNREAD),
      expectedForThisSelection: { barEnabled: expectBar, menu: expectMenu },
      presentForThisSelection:
        titles.includes(BAR_READ) &&
        titles.includes(BAR_UNREAD) &&
        same(enabledTitles.filter((t) => t === BAR_READ || t === BAR_UNREAD), expectBar) &&
        same([...entries].sort(), [...expectMenu].sort()),
    },
    bug1_barHasNoReadUnreadButtons: !titles.includes(BAR_READ) && !titles.includes(BAR_UNREAD),
    // With only read threads selected, a lone "Mark as Unread" is also correct
    bug2_menuNeverOffersMarkAsRead: unread === 0 ? "inconclusive: no unread thread was selected" : !labels.includes(MENU_READ),
    screenshots,
  };
  writeFileSync(join(OUT, `observe-${args.view}.json`), JSON.stringify(summary, null, 2));
  console.log(`\nSUMMARY\n${JSON.stringify(summary, null, 2)}`);
}

// ---------------------------------------------------------------- full mode

/** Wait until UI and DB show the state, then check it still holds after a pause. */
async function expectAll(step, ids, read, { selected } = {}) {
  const want = { unread: !read, ...(selected === undefined ? {} : { selected }) };
  const word = read ? "read" : "unread";
  const uiOk = await until(() => uiAll(ids, want), 20_000);
  must(`${step}: all ${ids.length} show as ${word} in the list${selected ? " and are still selected" : ""}`, uiOk, uiOk ? undefined : await uiState(ids));
  // Threads are written one after another, each waiting for its IMAP call
  const dbOk = await until(async () => dbAll(ids, read), 90_000, 500);
  must(`${step}: DB has is_read=${read ? 1 : 0} for the threads and all their messages`, dbOk, ids.map(dbThread).map(brief));
  // Let the server calls finish, so the next step cannot overtake them
  await sleep(PAUSE_MS);
  must(`${step}: still ${word} ${PAUSE_MS / 1000}s later (not reverted)`, (await uiAll(ids, want)) && dbAll(ids, read));
}

/** Both read buttons are always in the bar; only the applicable ones are enabled. */
async function expectBar(step, { read, unread }) {
  const ok = await until(async () => {
    const all = await barTitles();
    const on = await barEnabledTitles();
    return all.includes(BAR_READ) && all.includes(BAR_UNREAD) && on.includes(BAR_READ) === read && on.includes(BAR_UNREAD) === unread;
  }, 5000);
  const want = [read && `"${BAR_READ}"`, unread && `"${BAR_UNREAD}"`].filter(Boolean).join(" and ");
  must(`${step}: bar has both read buttons and enables ${want}${read && unread ? "" : " only"}`, ok, (await barInfo())?.buttons);
}

async function expectMenu(step, id, { read, unread }) {
  const items = await openMenuOn(id);
  const got = readEntries(items);
  const want = [...(read ? [MENU_READ] : []), ...(unread ? [MENU_UNREAD] : [])];
  must(`${step}: menu read entries are exactly ${JSON.stringify(want)}`, same([...got].sort(), [...want].sort()), got);
}

async function full() {
  const originals = new Map();
  let originalFilter = null;
  let unrestored = [];

  try {
    await goTo("inbox");
    await clearSelection();
    originalFilter = await filterSelect().inputValue();
    await setFilter("all");
    // Records the app's own "did not reach the server" event (passive)
    await page.evaluate(() => {
      window.__veloE2eErrors = [];
      window.addEventListener("velo-action-error", (e) => window.__veloE2eErrors?.push(e.detail?.message ?? "unknown"));
    });

    // Far down the list, but not the last rows of the 50-row page: new mail
    // arriving during the test would push those out of the list.
    const candidates = (await rows())
      .filter((r) => !r.unread && !r.open && r.index < 42)
      .reverse()
      .filter((r) => {
        const t = dbThread(r.id);
        return !t.error && t.isRead === 1 && t.messages > 0 && t.messages <= 5 && t.messagesRead === t.messages && queueRows([r.id]).length === 0;
      })
      .slice(0, 3)
      .reverse();
    must("found 3 fully read threads", candidates.length === 3, candidates.map((r) => `#${r.index + 1} ${r.id}`));
    const ids = candidates.map((r) => r.id);
    for (const id of ids) originals.set(id, dbThread(id));
    watchedIds = ids;
    writeFileSync(join(OUT, "original-state.json"), JSON.stringify([...originals.values()].map(brief), null, 2));
    info(`original state saved to ${join(OUT, "original-state.json")}`);

    // (a) bar: read -> unread
    await select(ids);
    await expectBar("a", { read: false, unread: true });
    await shot("a1-read-selected");
    await clickBar(BAR_UNREAD);
    await expectAll("a", ids, false, { selected: true });
    await expectBar("a (after)", { read: true, unread: false });
    check("a (after): bar still counts 3 selected", (await barInfo())?.count === 3);
    await shot("a2-marked-unread");

    // (b) bar: unread -> read
    await clickBar(BAR_READ);
    await expectAll("b", ids, true, { selected: true });
    await expectBar("b (after)", { read: false, unread: true });
    await shot("b-marked-read");

    // (c) menu: read -> unread
    await expectMenu("c", ids[1], { read: false, unread: true });
    await shot("c1-menu-read-selection");
    await clickMenu(MENU_UNREAD);
    await expectAll("c", ids, false, { selected: true });
    await shot("c2-marked-unread");

    // (d) menu: unread -> read
    await expectMenu("d", ids[1], { read: true, unread: false });
    await shot("d1-menu-unread-selection");
    await clickMenu(MENU_READ);
    await expectAll("d", ids, true, { selected: true });
    await shot("d2-marked-read");

    // (e) mixed selection, set up through the single-thread menu
    await clearSelection();
    await expectMenu("e (single read thread)", ids[0], { read: false, unread: true });
    await clickMenu(MENU_UNREAD);
    await expectAll("e (single)", [ids[0]], false);
    check("e (single): the other two threads stayed read", (await uiAll(ids.slice(1), { unread: false })) && dbAll(ids.slice(1), true));
    await expectMenu("e (single unread thread)", ids[0], { read: true, unread: false });
    await closeMenu();
    await select(ids);
    await expectBar("e (mixed)", { read: true, unread: true });
    await shot("e1-mixed-bar");
    await expectMenu("e (mixed)", ids[1], { read: true, unread: true });
    await shot("e2-mixed-menu");
    await closeMenu();
    check("e (mixed): closing the menu keeps the selection", (await barInfo())?.count === 3);
    await clickBar(BAR_READ);
    await expectAll("e (mixed -> read)", ids, true, { selected: true });
    await shot("e3-marked-read");

    // (g) the other bar buttons are still there (never clicked)
    const titles = await barTitles();
    for (const t of ["Archive selected", "Delete selected", "Report spam", BAR_CLEAR]) check(`g: bar still has "${t}"`, titles.includes(t));

    // (h) a filter that hides the marked threads also clears the selection
    await clearSelection();
    await setFilter("read");
    await select(ids);
    await shot("h1-read-filter-selected");
    await clickBar(BAR_UNREAD);
    must("h: threads leave the list filtered on Read", await until(async () => (await uiState(ids)).every((r) => r.missing), 20_000));
    must("h: the selection is cleared", await until(async () => (await barInfo()) === null, 5000), await barInfo());
    await shot("h2-hidden-by-filter");
    await setFilter("all");
    await expectAll("h", ids, false, { selected: false });
    await select(ids);
    await expectBar("h", { read: true, unread: false });
    await clickBar(BAR_READ);
    await expectAll("h (back to read)", ids, true, { selected: true });
    await shot("h3-marked-read");

    // (i) the same rule through the right-click menu
    await clearSelection();
    await setFilter("read");
    await select(ids);
    await expectMenu("i", ids[1], { read: false, unread: true });
    await clickMenu(MENU_UNREAD);
    must("i: threads leave the list filtered on Read", await until(async () => (await uiState(ids)).every((r) => r.missing), 20_000));
    must("i: the selection is cleared", await until(async () => (await barInfo()) === null, 5000), await barInfo());
    await shot("i1-hidden-by-filter");
    await setFilter("all");
    await expectAll("i", ids, false, { selected: false });
    await select(ids);
    await expectMenu("i (unread selection)", ids[1], { read: true, unread: false });
    await clickMenu(MENU_READ);
    await expectAll("i (back to read)", ids, true, { selected: true });
    await shot("i2-marked-read");
  } catch (err) {
    check("test steps ran to the end", false, err.message.split("\n")[0]);
    await shot("failure").catch(() => {});
  } finally {
    restoring = true;
    unrestored = await restore(originals, originalFilter);
  }

  // (f) Velo does not log successful flag changes, so prove the absence of a
  // failure for longer than all its IMAP timeouts together.
  if (originals.size > 0) {
    info(`f: waiting ${SETTLE_MS / 1000}s for the server leg`);
    await sleep(SETTLE_MS);
    const ids = [...originals.keys()];
    const left = queueRows(ids).map((r) => `${r.operation_type}/${r.status}`);
    check("f: pending_operations has no rows for these threads", left.length === 0, left);
    check("f: no change was queued or retried at any time", queueSeen.size === 0, [...queueSeen.values()]);
    const appErrors = await page.evaluate(() => window.__veloE2eErrors ?? ["listener lost: the page reloaded"]).catch((e) => [e.message]);
    check("f: no velo-action-error was raised", appErrors.length === 0, appErrors);
    const banner = await page.getByText("failed on the server").count().catch(() => -1);
    check("f: no error status is shown", banner === 0);
    check("f: no flag errors in the Velo log", logErrors.length === 0, logErrors);
    // Once more after the wait: a late server refusal reverts the local state
    unrestored = notOriginal(originals);
  }
  if (unrestored.length > 0) {
    console.log(`\n${"!".repeat(72)}\nRESTORE NOT CONFIRMED - fix these threads by hand (they were READ before):`);
    for (const id of unrestored) console.log(JSON.stringify({ original: brief(originals.get(id)), now: brief(dbThread(id)) }));
    console.log("!".repeat(72));
  }
  check("every touched thread has its original read state and labels (DB)", unrestored.length === 0);
  return unrestored.length === 0;
}

const notOriginal = (originals) => [...originals].filter(([id, o]) => !same(dbThread(id), o)).map(([id]) => id);

/** Put threads back through their single-thread menu. Returns ids that failed. */
async function restore(originals, originalFilter) {
  try {
    // A change that was just clicked may still be working through the threads
    if (notOriginal(originals).length > 0) await sleep(PAUSE_MS);
    for (let attempt = 1; attempt <= 3 && notOriginal(originals).length > 0; attempt++) {
      try {
        await closeMenu();
        await goTo("inbox");
        await clearSelection();
        await setFilter("all");
        for (const id of notOriginal(originals)) {
          info(`restoring ${id} (attempt ${attempt})`);
          const [entry] = readEntries(await openMenuOn(id));
          // Only fully read threads are ever touched. "Mark as Unread" here means
          // the thread is read but one of its messages is not: toggle it twice.
          await clickMenu(entry);
          if (entry === MENU_UNREAD) {
            await until(async () => dbAll([id], false), 20_000);
            await sleep(PAUSE_MS);
            await openMenuOn(id);
            await clickMenu(MENU_READ);
          }
          await until(async () => dbAll([id], true), 30_000);
          await sleep(PAUSE_MS);
        }
      } catch (err) {
        info(`restore attempt ${attempt} failed: ${err.message.split("\n")[0]}`);
      }
    }
    await clearSelection();
    if (originalFilter !== null) await setFilter(originalFilter);
  } catch (err) {
    check("UI cleanup", false, err.message.split("\n")[0]);
  }
  return notOriginal(originals);
}

// --------------------------------------------------------------------- main

let browser;
let exitCode = 1;
try {
  if (!OBSERVE && args.view !== "inbox") throw new Error("--view is only for --observe");
  mkdirSync(OUT, { recursive: true });
  const chromium = await loadChromium();
  browser = await chromium.connectOverCDP(args.cdp);
  const isMain = (p) => /^(https?|tauri):\/\/tauri\.localhost\//.test(p.url()) && !/splashscreen|[?&]thread=/.test(p.url());
  await until(() => {
    page = browser.contexts().flatMap((c) => c.pages()).find(isMain);
    return !!page;
  }, 20_000);
  if (!page) throw new Error("no Velo main window among the CDP pages");
  page.setDefaultTimeout(10_000);
  await page.locator("nav button").first().waitFor({ timeout: 30_000 });
  const version = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:app|version"));
  console.log(`Velo ${version}, ${OBSERVE ? "OBSERVE (read-only)" : "FULL"} mode, output in ${OUT}\n`);

  let restored = true;
  if (OBSERVE) await observe(version);
  else restored = await full();
  const failed = results.filter((r) => !r.ok).length;
  exitCode = !restored ? 2 : failed > 0 ? 1 : 0;
} catch (err) {
  check("run", false, err.message.split("\n")[0]);
} finally {
  await browser?.close().catch(() => {}); // disconnects; Velo keeps running
  db.close();
}
console.log(`\nRESULT ${exitCode === 0 ? "PASS" : "FAIL"} (${results.filter((r) => r.ok).length} passed, ${results.filter((r) => !r.ok).length} failed), exit code ${exitCode}`);
process.exit(exitCode);
