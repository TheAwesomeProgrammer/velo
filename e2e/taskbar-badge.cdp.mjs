#!/usr/bin/env node
/**
 * End-to-end test: the unread badge on Velo's Windows taskbar button.
 *
 * Drives the REAL installed app over the Chrome DevTools Protocol (start it as
 * described in bulk-mark-read.cdp.mjs). Each state is checked three ways: the
 * unread inbox threads in Velo's DB (opened READ-ONLY), the count Velo sends to
 * the tray tooltip, and the red badge pixels on the real taskbar button.
 * Needs an unlocked desktop session with a visible taskbar.
 *
 * Usage:
 *   node taskbar-badge.cdp.mjs                 full test: marks one read inbox thread
 *                                              unread and read again, minimizes Velo,
 *                                              hides it to the tray and brings it back
 *   node taskbar-badge.cdp.mjs --watch=300     changes nothing; reports every change of
 *                                              the count for 300 s, and how long the
 *                                              badge took (send a mail, read it elsewhere)
 *   node taskbar-badge.cdp.mjs --shot          one picture of the taskbar button
 * Options: --cdp=URL  --db=FILE  --out=DIR  --exe=FILE
 *
 * Output holds counts only. Pictures show the Velo taskbar button and nothing else.
 * Exit code: 0 = pass, 1 = failed, 2 = the thread could not be set back to read.
 */
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const { values: args } = parseArgs({
  options: {
    watch: { type: "string" },
    shot: { type: "boolean", default: false },
    cdp: { type: "string", default: env.VELO_CDP_URL ?? "http://127.0.0.1:9223" },
    db: { type: "string", default: env.VELO_DB ?? join(env.APPDATA ?? "", "com.velomail.app", "velo.db") },
    out: { type: "string", default: env.VELO_E2E_OUT ?? join(HERE, "artifacts", new Date().toISOString().replace(/[:.]/g, "-")) },
    exe: { type: "string", default: join(env.LOCALAPPDATA ?? "", "Velo", "velo.exe") },
  },
});
const OUT = resolve(args.out);
mkdirSync(OUT, { recursive: true });

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  [${JSON.stringify(detail)}]`}`);
  return !!ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs, everyMs = 100) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() >= end) return false;
    await sleep(everyMs);
  }
}

// ----------------------------------------------------------- DB (read-only)

const db = new DatabaseSync(args.db, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000");
const unread = () =>
  db.prepare(
    `SELECT COUNT(*) AS n FROM threads t
     JOIN thread_labels tl ON tl.account_id = t.account_id AND tl.thread_id = t.id
     WHERE tl.label_id = 'INBOX' AND t.is_read = 0`,
  ).get().n;

// ------------------------------------------------------------ taskbar button

const PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
Add-Type -Namespace W -Name U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
[DllImport("user32.dll")] public static extern IntPtr FindWindow(string c, string n);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string c, string n);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
'@
[void][W.U]::SetProcessDpiAwarenessContext([IntPtr](-4))
$main = [IntPtr]::Zero
# Not MainWindowHandle: once Velo is minimized that is one of its helper windows
$velo = @(Get-Process velo -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
$h = [IntPtr]::Zero
while (($h = [W.U]::FindWindowEx([IntPtr]::Zero, $h, 'Tauri Window', [NullString]::Value)) -ne [IntPtr]::Zero) {
  $owner = [uint32]0; [void][W.U]::GetWindowThreadProcessId($h, [ref]$owner)
  if ($velo -contains $owner) { $main = $h; break }
}
if ($env:BADGE_DO -eq 'minimize') { [void][W.U]::ShowWindow($main, 6); exit }
if ($env:BADGE_DO -eq 'restore') { [void][W.U]::ShowWindow($main, 9); exit }
$tray = [W.U]::FindWindow('Shell_TrayWnd', $null)
$root = [Windows.Automation.AutomationElement]::FromHandle($tray)
$cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
$btn = $null
foreach ($b in $root.FindAll('Descendants', $cond)) {
  if ($b.Current.AutomationId -like '*velo*' -or $b.Current.Name -match '^Velo( |$)') {
    # The tray icon is also a button; its class says so
    if ($b.Current.ClassName -notlike 'SystemTray*') { $btn = $b; break }
  }
}
if (-not $btn) { '{"found":false}'; exit }
$r = $btn.Current.BoundingRectangle
$bmp = New-Object Drawing.Bitmap([int]$r.Width, [int]$r.Height)
$g = [Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
$red = 0; $hash = 17L
for ($y = 0; $y -lt $bmp.Height; $y++) { for ($x = 0; $x -lt $bmp.Width; $x++) {
  $c = $bmp.GetPixel($x, $y)
  if ([Math]::Abs($c.R - 196) -le 14 -and [Math]::Abs($c.G - 43) -le 14 -and [Math]::Abs($c.B - 28) -le 14) {
    $red++; $hash = ($hash * 31 + $x * 1000 + $y) % 2147483647
  }
} }
$bmp.Save($env:BADGE_OUT, [Drawing.Imaging.ImageFormat]::Png)
@{ found = $true; red = $red; shape = $hash; w = $bmp.Width; h = $bmp.Height; minimized = [W.U]::IsIconic($main) } | ConvertTo-Json -Compress
`;
function powershell(vars) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(PS, "utf16le").toString("base64")],
    { env: { ...env, ...vars }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}
let shots = 0;
/** Picture and badge pixels of Velo's taskbar button. */
function button(name) {
  const file = join(OUT, `${String(++shots).padStart(2, "0")}-${name}.png`);
  const b = JSON.parse(powershell({ BADGE_OUT: file }));
  console.log(`      ${name}: ${b.found ? `${file} (${b.w}x${b.h}, ${b.red} badge pixels)` : "no taskbar button"}`);
  return b;
}
const windowDo = (what) => powershell({ BADGE_DO: what });
/** Badge there exactly when something is unread. */
const fits = (b, count) => b.found && (count > 0 ? b.red >= 20 : b.red === 0);

if (args.shot) {
  const n = unread();
  check("badge matches the number of unread inbox threads", fits(button(`unread-${n}`), n), { unread: n });
  process.exit(failed ? 1 : 0);
}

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
const browser = await (await loadChromium()).connectOverCDP(args.cdp);
const page = browser
  .contexts()
  .flatMap((c) => c.pages())
  .find((p) => !/splashscreen|[?&](thread|compose)=/.test(p.url()));
if (!page) throw new Error("Velo's main window was not found");

/** Counts Velo sent to the tray tooltip, newest last. Seen only from now on. */
// Velo's CSP blocks ipc.localhost, so Tauri talks over webview.postMessage and
// there is no network request to listen to.
await page.evaluate(() => {
  const w = window.chrome.webview;
  window.__toldCounts = [];
  if (w.__badgeTest) return;
  const post = w.postMessage;
  w.postMessage = function (msg, ...rest) {
    try {
      const m = typeof msg === "string" && msg.includes("set_tray_tooltip") ? JSON.parse(msg) : null;
      if (m?.cmd === "set_tray_tooltip") {
        window.__toldCounts.push(Number(/(\d+) unread/.exec(m.payload?.tooltip ?? "")?.[1] ?? 0));
      }
    } catch {
      // never get in the way of the app
    }
    return post.call(this, msg, ...rest);
  };
  w.__badgeTest = true;
});
const lastTold = () => page.evaluate(() => window.__toldCounts.at(-1));

/** Wait until Velo announced the DB's count. */
async function announced(count, timeoutMs = 5000) {
  const start = Date.now();
  const ok = await until(async () => (await lastTold()) === count, timeoutMs, 50);
  await sleep(700); // Windows fades the new overlay in
  return { ok, ms: Date.now() - start - 700 };
}

if (args.watch) {
  let last = unread();
  check("badge at the start", fits(button(`start-${last}`), last), { unread: last });
  let changes = 0;
  const end = Date.now() + Number(args.watch) * 1000;
  while (Date.now() < end) {
    await sleep(200);
    const now = unread();
    if (now === last) continue;
    const { ok, ms } = await announced(now, 10_000);
    const settled = unread() === now;
    if (!settled) continue; // changed again meanwhile: judge the final count
    const b = button(`${now > last ? "rose" : "fell"}-to-${now}`);
    check(`${new Date().toISOString()} count ${last} -> ${now} reached tooltip and badge`, ok && fits(b, now), { ms, minimized: b.minimized });
    last = now;
    changes++;
  }
  console.log(`\n${changes} change(s) seen, ${failed} failure(s)`);
  process.exit(failed ? 1 : 0);
}

const menuItem = (label) => page.locator('[role="menu"] [role="menuitem"]').filter({ hasText: new RegExp(`^${label}`) });
const row = (id) => page.locator(`[data-thread-id=${JSON.stringify(id)}] > button`);
async function choose(id, label) {
  await row(id).click({ button: "right" });
  await menuItem(label).first().click();
}
const isRead = (id) => db.prepare("SELECT MIN(is_read) AS r FROM threads WHERE id = ?").get(id)?.r === 1;

let touched = null;
try {
  const start = unread();
  const first = button(`start-${start}`);
  check("badge matches the count at the start", fits(first, start), { unread: start });

  await page.locator("nav button").filter({ has: page.locator("span", { hasText: /^Inbox$/ }) }).first().click();
  await page.locator("[data-thread-id]").first().waitFor({ timeout: 15_000 });
  await sleep(1500);
  const listed = await page.evaluate(() =>
    [...document.querySelectorAll("[data-thread-id]")]
      .filter((el) => (el.querySelector(":scope > button")?.getAttribute("aria-label") ?? "").startsWith("email from "))
      .map((el) => el.getAttribute("data-thread-id")),
  );
  const target = listed.find(
    (id) =>
      isRead(id) &&
      db.prepare("SELECT COUNT(*) AS n FROM threads t JOIN thread_labels tl ON tl.account_id = t.account_id AND tl.thread_id = t.id WHERE t.id = ? AND tl.label_id = 'INBOX'").get(id).n === 1,
  );
  if (!target) throw new Error("no read thread in the inbox list to test with");

  touched = target;
  await choose(target, "Mark as Unread");
  const rose = await announced(start + 1);
  check("marking a thread unread raises the count at once", rose.ok && unread() === start + 1, { ms: rose.ms, unread: unread() });
  const up = button(`unread-${start + 1}`);
  check("badge shows on the taskbar button", fits(up, start + 1));
  if (start < 99) check("badge picture changed", up.shape !== first.shape);

  windowDo("minimize");
  await sleep(1200);
  const mini = button("minimized");
  check("badge stays while minimized", mini.minimized && fits(mini, start + 1));
  windowDo("restore");
  await sleep(1200);

  // The title bar's close button hides Velo to the tray
  await page.locator('button[title="Close"], button[aria-label="Close"]').last().click();
  await sleep(1500);
  const hidden = button("hidden-to-tray");
  check("no badge is left behind while hidden to the tray", !hidden.found || hidden.red === 0);
  spawn(args.exe, [], { detached: true, stdio: "ignore" }).unref(); // single instance: shows the window
  await sleep(3000);
  check("badge is back with the window", fits(button("back-from-tray"), start + 1));

  await choose(target, "Mark as Read");
  const fell = await announced(start);
  check("marking it read lowers the count at once", fell.ok && unread() === start, { ms: fell.ms, unread: unread() });
  const down = button(`read-again-${start}`);
  check("badge is as at the start", fits(down, start) && (start > 98 || down.shape === first.shape));
} catch (err) {
  check("test ran to the end", false, String(err.message).split("\n")[0]);
} finally {
  if (touched && !isRead(touched)) {
    await choose(touched, "Mark as Read").catch(() => {});
    if (!(await until(() => isRead(touched), 10_000))) {
      console.log(`RESTORE FAILED: thread ${touched} is still unread`);
      process.exit(2);
    }
  }
}
console.log(`\n${failed ? `${failed} check(s) FAILED` : "all checks passed"}`);
process.exit(failed ? 1 : 0);
