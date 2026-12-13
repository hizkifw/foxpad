/**
 * Foxpad end-to-end suite: drives the full stack (wrangler dev: Worker + Durable Object + local KV + built
 * client) in real Chrome via playwright-core.
 *
 *   npm run test:e2e                      # builds, starts wrangler dev on a free port, runs everything
 *   FOXPAD_URL=http://localhost:8787 node tests/e2e/app.e2e.ts   # against an already-running server
 *   node tests/e2e/app.e2e.ts phase1 phase3                     # only some phases
 *
 * Env: CHROME_PATH (default /usr/bin/google-chrome), E2E_SCREENS (dir for screenshots), HEADFUL=1.
 * Every console error / page error in any page is recorded and fails the scenario it happened in.
 * Not picked up by `vitest run` (default include is tests/**\/*.test.ts).
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

const ROOT = resolve(import.meta.dirname, "../..");
const CHROME = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const SCREENS = process.env.E2E_SCREENS ?? join(tmpdir(), "foxpad-e2e-screens");
const PERSIST = join(ROOT, ".wrangler/e2e-state");
const MOD = process.platform === "darwin" ? "Meta" : "Control";
mkdirSync(SCREENS, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "foxpad-e2e-"));

let BASE = process.env.FOXPAD_URL ?? "";
let server: ChildProcess | null = null;
let browser!: Browser;

/* ------------------------------------------------------------------ mini runner */

type Result = { name: string; ok: boolean; ms: number; error?: string };
const results: Result[] = [];
/** Errors collected from every page of every context (console.error + pageerror). */
let pageErrors: string[] = [];
const IGNORED_ERRORS = [
  // Expected while a context is offline / the relay is unreachable.
  /WebSocket connection to .* failed/,
  /net::ERR_INTERNET_DISCONNECTED/,
  // Intentional 404s (unpublished page, missing share) are checked explicitly.
  /Failed to load resource: the server responded with a status of 404/,
];

async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  pageErrors = [];
  const t0 = Date.now();
  try {
    await fn();
    const errs = pageErrors.filter((e) => !IGNORED_ERRORS.some((re) => re.test(e)));
    if (errs.length) throw new Error(`console/page errors:\n  ${errs.join("\n  ")}`);
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ok   ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message.split("\n").slice(0, 8).join("\n") : String(err);
    results.push({ name, ok: false, ms: Date.now() - t0, error: msg });
    for (const [i, pg] of livePages().entries()) await pg.screenshot({ path: join(SCREENS, `FAIL-${results.length}-${i}.png`) }).catch(() => {});
    console.log(`  FAIL ${name}\n       ${msg.replace(/\n/g, "\n       ")}`);
  }
}

function livePages(): Page[] {
  return browser?.contexts().flatMap((c) => c.pages()).filter((pg) => !pg.isClosed()) ?? [];
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq<T>(a: T, b: T, msg: string): void {
  if (a !== b) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
async function until<T>(fn: () => Promise<T> | T, msg: string, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timeout: ${msg}${last ? ` (${last})` : ""}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/* ------------------------------------------------------------------ helpers */

/** Traffic to the sync relay (/api/sync WebSockets), per browser context and per page. */
interface SyncTraffic { sockets: number; framesSent: number; requests: number }
const ctxTraffic = new WeakMap<BrowserContext, SyncTraffic>();
const pageTraffic = new WeakMap<Page, SyncTraffic>();
const zeroTraffic = (): SyncTraffic => ({ sockets: 0, framesSent: 0, requests: 0 });
const traffic = (x: BrowserContext | Page): SyncTraffic =>
  ("newPage" in x ? ctxTraffic.get(x) : pageTraffic.get(x)) ?? zeroTraffic();

async function newContext(opts: Parameters<Browser["newContext"]>[0] = {}): Promise<BrowserContext> {
  const ctx = await browser.newContext({ acceptDownloads: true, ...opts });
  ctxTraffic.set(ctx, zeroTraffic());
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  ctx.on("page", watchPage);
  return ctx;
}
function watchPage(p: Page): void {
  const tag = () => {
    try {
      return new URL(p.url()).pathname;
    } catch {
      return p.url();
    }
  };
  p.on("console", (m) => m.type() === "error" && pageErrors.push(`[${tag()}] console.error: ${m.text()}`));
  p.on("pageerror", (e) => pageErrors.push(`[${tag()}] pageerror: ${e.message}`));
  const pt = zeroTraffic();
  pageTraffic.set(p, pt);
  const counters = () => [pt, ctxTraffic.get(p.context())].filter((t): t is SyncTraffic => !!t);
  p.on("websocket", (ws) => {
    if (!ws.url().includes("/api/sync")) return;
    for (const t of counters()) t.sockets++;
    ws.on("framesent", () => counters().forEach((t) => t.framesSent++));
  });
  p.on("request", (r) => {
    if (r.url().includes("/api/sync")) for (const t of counters()) t.requests++;
  });
}

/** Asserts that nothing in `x` ever contacted the sync relay. */
function assertNoSync(x: BrowserContext | Page, what: string): void {
  const t = traffic(x);
  eq(t.sockets + t.requests, 0, `${what}: sync connections`);
}

async function openApp(ctx: BrowserContext, path = "/"): Promise<Page> {
  const p = ctx.pages()[0] ?? (await ctx.newPage());
  await p.goto(BASE + path);
  await p.waitForSelector("#fp-editor .ProseMirror, #fp-empty:not([hidden])", { timeout: 15_000 });
  return p;
}
const editor = (p: Page) => p.locator("#fp-editor .ProseMirror");
const editorText = (p: Page) => editor(p).innerText();
const titleOf = (p: Page) => p.locator("#fp-title").inputValue();
const sidebarTitles = (p: Page) => p.locator(".fp-sb-list .fp-doc-title").allInnerTexts();
const status = (p: Page) => p.locator("#fp-status").getAttribute("data-state");
/** Exact sync status; "local" = sync is turned off on this device. */
const syncOf = (p: Page) => p.locator("#fp-status").getAttribute("data-sync");

async function openSyncSettings(p: Page): Promise<void> {
  await p.locator(".fp-sb-head [aria-label=Settings]").click();
  await p.waitForSelector(".fp-settings");
}

async function newDoc(p: Page, title?: string, body?: string): Promise<void> {
  const before = await p.locator(".fp-sb-list .fp-doc").count();
  await p.click(".fp-sb-new");
  await until(async () => (await p.locator(".fp-sb-list .fp-doc").count()) === before + 1, "new doc in sidebar");
  await until(async () => (await editorText(p)).trim() === "", "empty editor");
  if (title !== undefined) {
    await p.click("#fp-title");
    await p.keyboard.type(title);
    await p.keyboard.press("Enter"); // commits title + focuses editor
  } else {
    await editor(p).click();
  }
  if (body !== undefined) await p.keyboard.type(body);
}

async function openDocByTitle(p: Page, title: string): Promise<void> {
  await p.locator(".fp-sb-list .fp-doc-open", { hasText: title }).first().click();
  await until(async () => (await titleOf(p)) === title, `open ${title}`);
}

async function exportCurrentMarkdown(p: Page): Promise<{ name: string; text: string }> {
  await p.keyboard.press(`${MOD}+Shift+K`);
  await p.locator(".fp-palette-input").fill("export current");
  const [dl] = await Promise.all([p.waitForEvent("download"), p.keyboard.press("Enter")]);
  const file = join(work, `dl-${Date.now()}-${dl.suggestedFilename()}`);
  await dl.saveAs(file);
  return { name: dl.suggestedFilename(), text: readFileSync(file, "utf8") };
}

async function shot(p: Page, name: string): Promise<void> {
  await p.screenshot({ path: join(SCREENS, `${name}.png`), animations: "disabled" });
}

async function setOffline(ctx: BrowserContext, offline: boolean): Promise<void> {
  await ctx.setOffline(offline);
}

/* ------------------------------------------------------------------ server */

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });
}

async function startServer(): Promise<void> {
  if (BASE) return;
  if (!process.env.E2E_SKIP_BUILD) execFileSync("npx", ["vite", "build"], { cwd: ROOT, stdio: "ignore" });
  rmSync(PERSIST, { recursive: true, force: true });
  const port = await freePort();
  BASE = `http://localhost:${port}`;
  server = spawn("npx", ["wrangler", "dev", "--port", String(port), "--persist-to", PERSIST, "--log-level", "warn"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let log = "";
  server.stdout!.on("data", (d) => (log += d));
  server.stderr!.on("data", (d) => (log += d));
  await until(
    async () => (await fetch(BASE).catch(() => null))?.ok,
    `wrangler dev did not start:\n${log.slice(-2000)}`,
    90_000,
  );
}

function stopServer(): void {
  if (server?.pid) {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

/** Find the DO SQLite files under the wrangler state dir. */
function doSqliteFiles(): string[] {
  const roots = [PERSIST, join(ROOT, ".wrangler/state")].filter(existsSync);
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const f = join(d, n);
      if (statSync(f).isDirectory()) walk(f);
      else if (n.endsWith(".sqlite") && f.includes("VaultSyncDO")) out.push(f);
    }
  };
  roots.forEach(walk);
  return out;
}

/* ================================================================== Phase 1 */

async function phase1(): Promise<void> {
  console.log("\nPhase 1 — single device");
  const ctx = await newContext();
  let p!: Page;

  await scenario("loads without errors; first run creates Welcome doc", async () => {
    p = await openApp(ctx);
    await until(async () => (await titleOf(p)) === "Welcome to Foxpad", "welcome title");
    const text = await editorText(p);
    assert(text.includes("Foxpad is a calm place to write"), "welcome body");
    assert(!/^Welcome to Foxpad/.test(text.trim()), "welcome heading duplicated in body");
    eq(JSON.stringify(await sidebarTitles(p)), JSON.stringify(["Welcome to Foxpad"]), "sidebar");
    await shot(p, "01-welcome-light");
    // Local-only by default: no connection to the sync relay at all.
    eq(await syncOf(p), "local", "sync status");
    eq(await p.locator("#fp-status").innerText(), "Local-only", "status label");
    eq(await p.locator("#fp-status").getAttribute("title"), "Sync is off — link a device in Settings to turn it on", "status tooltip");
    await p.waitForTimeout(1000);
    assertNoSync(ctx, "first launch");
  });

  await scenario("Settings → Sync: off on this device, 'Link a device…' call to action", async () => {
    await openSyncSettings(p);
    const sec = p.locator(".fp-settings-section", { hasText: "Sync & linked devices" });
    assert((await sec.locator(".fp-sync-status").innerText()).includes("Sync: off on this device"), "sync off text");
    assert(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(await sec.locator(".fp-vault-fp .fp-fingerprint").innerText()), "fingerprint shown");
    assert(await sec.locator("button:has-text('Link a device…')").isVisible(), "Link a device CTA");
    eq(await sec.locator("button:has-text('Show link')").isVisible(), false, "Show link hidden behind the CTA");
    eq(await sec.locator("button:has-text('Turn sync back on')").count(), 0, "no 'Turn sync back on' on a never-synced device");
    eq(await sec.locator("button:has-text('Stop syncing')").count(), 0, "no 'Stop syncing' while off");
    await sec.locator("button:has-text('Link a device…')").click();
    assert(await sec.locator(".fp-warning", { hasText: "Keep this link private" }).isVisible(), "warning shown");
    assert(await sec.locator("button:has-text('Show link')").isVisible(), "Show link revealed");
    await p.keyboard.press("Escape");
    assertNoSync(ctx, "Settings without Show link");
  });

  await scenario("typing + markdown input rules", async () => {
    await newDoc(p, "Rules", "");
    await p.keyboard.type("# Heading one\n");
    await p.keyboard.type("- bullet a\nbullet b\n\n");
    await p.keyboard.type("[ ] task one\n\n");
    await p.keyboard.type("> quoted\n\n");
    await p.keyboard.type("```js ");
    await p.keyboard.type("let x = 1;");
    await p.keyboard.press(`${MOD}+Enter`);
    await p.keyboard.type("---");
    await p.keyboard.type("plain **bold** and ~~gone~~ end");
    const ed = editor(p);
    await until(async () => (await ed.locator("h1").innerText()) === "Heading one", "h1");
    eq(await ed.locator("ul:not([data-type]) > li").count(), 2, "bullet items");
    assert((await ed.locator("li.fp-task-item").count()) === 1, "task item");
    eq((await ed.locator("blockquote").innerText()).trim(), "quoted", "blockquote");
    eq((await ed.locator("pre code, pre").first().innerText()).trim(), "let x = 1;", "code block");
    eq(await ed.locator("hr").count(), 1, "hr");
    eq(await ed.locator("strong").innerText(), "bold", "bold");
    eq(await ed.locator("s, del").innerText(), "gone", "strike");
    const md = (await exportCurrentMarkdown(p)).text;
    assert(/^[-*] \[ \] task one$/m.test(md), `task item in md:\n${md}`);
    for (const frag of ["# Heading one", "- bullet a", "- bullet b", "> quoted", "```js\nlet x = 1;\n```", "---", "**bold**", "~~gone~~"])
      assert(md.includes(frag), `exported md lacks ${JSON.stringify(frag)}:\n${md}`);
  });

  await scenario("toolbar: bold, heading select, lists, table + add row/col; Ctrl+B", async () => {
    await newDoc(p, "Toolbar", "alpha beta");
    const ed = editor(p);
    await ed.locator("p", { hasText: "alpha beta" }).click({ clickCount: 3 });
    await until(() => p.evaluate(() => getSelection()?.toString().trim() === "alpha beta"), "selected");
    await p.click('.fp-toolbar [aria-label^="Bold"]');
    await until(async () => (await ed.locator("strong").count()) === 1, "toolbar bold", 3000);
    eq(await ed.locator("strong").innerText(), "alpha beta", "toolbar bold text");
    await p.keyboard.press(`${MOD}+b`);
    eq(await ed.locator("strong").count(), 0, "Ctrl+B unbold");
    await p.keyboard.press(`${MOD}+b`);
    eq(await ed.locator("strong").count(), 1, "Ctrl+B bold");
    await p.selectOption(".fp-tb-select", "h2");
    await until(async () => (await ed.locator("h2").count()) === 1, "h2 via select");
    await p.selectOption(".fp-tb-select", "p");
    await until(async () => (await ed.locator("h2").count()) === 0, "back to paragraph");
    await p.click('.fp-toolbar [aria-label^="Bulleted list"]');
    eq(await ed.locator("ul li").count(), 1, "bullet list");
    await p.click('.fp-toolbar [aria-label^="Numbered list"]');
    eq(await ed.locator("ol li").count(), 1, "ordered list");
    await p.click('.fp-toolbar [aria-label^="Checklist"]');
    eq(await ed.locator("li.fp-task-item").count(), 1, "task list");
    await p.keyboard.press("End");
    await p.keyboard.press("Enter");
    await p.keyboard.press("Enter"); // leave list
    await p.click('.fp-toolbar [aria-label="Insert table"]');
    await until(async () => (await ed.locator("table").count()) === 1, "table inserted");
    const rows = await ed.locator("table tr").count();
    const cols = await ed.locator("table tr").first().locator("th, td").count();
    eq(`${rows}x${cols}`, "3x3", "table size");
    await p.click('.fp-toolbar [aria-label="Insert row below"]');
    await p.click('.fp-toolbar [aria-label="Insert column right"]');
    eq(await ed.locator("table tr").count(), 4, "rows after add");
    eq(await ed.locator("table tr").first().locator("th, td").count(), 4, "cols after add");
    await shot(p, "02-toolbar-table");
  });

  await scenario("task checkbox toggles on click", async () => {
    const ed = editor(p);
    const box = ed.locator("li.fp-task-item input[type=checkbox]").first();
    assert(!(await box.isChecked()), "initially unchecked");
    await box.click();
    await until(async () => (await ed.locator("li.fp-task-item").first().getAttribute("data-checked")) === "true", "checked");
    await until(() => box.isChecked(), "checkbox DOM state matches", 2000);
    await box.click();
    await until(async () => (await ed.locator("li.fp-task-item").first().getAttribute("data-checked")) === "false", "unchecked");
    await until(async () => !(await box.isChecked()), "checkbox DOM unchecked", 2000);
  });

  await scenario("create docs, rename via title + sidebar, trash + restore, search by content", async () => {
    await newDoc(p, "Zebra notes", "the quick zanzibar fox");
    await newDoc(p, "Yak notes", "nothing here");
    await newDoc(p, undefined, "Derived title body");
    await until(async () => (await sidebarTitles(p)).includes("Derived title body"), "auto title");
    // rename via title field
    await p.fill("#fp-title", "Renamed by title");
    await p.locator("#fp-title").press("Enter");
    await until(async () => (await sidebarTitles(p)).includes("Renamed by title"), "renamed via title");
    // rename via sidebar menu
    const item = p.locator(".fp-sb-list .fp-doc", { hasText: "Yak notes" });
    await item.locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Rename")');
    await p.fill(".fp-doc-rename", "Yak renamed");
    await p.keyboard.press("Enter");
    await until(async () => (await sidebarTitles(p)).includes("Yak renamed"), "renamed via sidebar");
    // trash
    await p.locator(".fp-sb-list .fp-doc", { hasText: "Yak renamed" }).locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Move to trash")');
    await until(async () => !(await sidebarTitles(p)).includes("Yak renamed"), "trashed");
    await p.click(".fp-trash summary");
    await p.locator(".fp-trash-list .fp-doc", { hasText: "Yak renamed" }).locator("button").click();
    await until(async () => (await sidebarTitles(p)).includes("Yak renamed"), "restored");
    // search
    await p.fill('.fp-sb-search input', "zanzibar");
    await until(async () => JSON.stringify(await sidebarTitles(p)) === JSON.stringify(["Zebra notes"]), "search hit");
    assert((await p.locator(".fp-doc-snippet").innerText()).includes("zanzibar"), "snippet");
    await p.fill('.fp-sb-search input', "");
    await until(async () => (await sidebarTitles(p)).length >= 6, "search cleared");
  });

  await scenario("Ctrl+\\ toggles sidebar; command palette opens + navigates", async () => {
    await editor(p).click();
    const visible = () => p.locator("#fp-sidebar").evaluate((el) => el.getBoundingClientRect().right > 10 && !(el as HTMLElement).inert);
    assert(await visible(), "sidebar visible");
    await p.keyboard.press(`${MOD}+Backslash`);
    await until(async () => !(await visible()), "sidebar hidden");
    await p.keyboard.press(`${MOD}+Backslash`);
    await until(visible, "sidebar shown");
    await p.keyboard.press(`${MOD}+Shift+K`);
    await p.waitForSelector(".fp-palette-input");
    await p.keyboard.press("Escape");
    await until(async () => (await p.locator(".fp-palette").count()) === 0, "palette closed");
    await p.keyboard.press(`${MOD}+p`);
    await p.locator(".fp-palette-input").fill("zebra");
    await shot(p, "03-palette");
    await p.keyboard.press("Enter");
    await until(async () => (await titleOf(p)) === "Zebra notes", "palette navigated");
  });

  await scenario(".md export downloads a correct file", async () => {
    const { name, text } = await exportCurrentMarkdown(p);
    eq(name, "Zebra notes.md", "filename");
    eq(text.trim(), "the quick zanzibar fox", "content");
  });

  await scenario(".md import via file chooser and drag-drop", async () => {
    const f1 = join(work, "picked.md");
    writeFileSync(f1, "# Picked file\n\nImported **via** chooser.\n");
    const [chooser] = await Promise.all([p.waitForEvent("filechooser"), p.click(".fp-sb-import")]);
    await chooser.setFiles(f1);
    await until(async () => (await titleOf(p)) === "Picked file", "picked doc opened");
    assert((await editorText(p)).includes("Imported via chooser."), "picked content");
    // drag & drop
    const dt = await p.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["# Dropped doc\n\n- [x] done item\n"], "dropped.md", { type: "text/markdown" }));
      return dt;
    });
    await p.dispatchEvent("#fp-editor .ProseMirror", "dragenter", { dataTransfer: dt });
    await p.dispatchEvent("#fp-editor .ProseMirror", "dragover", { dataTransfer: dt });
    assert(await p.evaluate(() => document.body.classList.contains("fp-drop-active")), "drop hint shown");
    await p.dispatchEvent("#fp-editor .ProseMirror", "drop", { dataTransfer: dt });
    await until(async () => (await titleOf(p)) === "Dropped doc", "dropped doc opened");
    eq(await editor(p).locator("li.fp-task-item[data-checked=true]").count(), 1, "dropped task item");
    assert(!(await p.evaluate(() => document.body.classList.contains("fp-drop-active"))), "drop hint cleared");
  });

  let snapshot = "";
  await scenario("reload → all content persists", async () => {
    await openDocByTitle(p, "Zebra notes");
    snapshot = JSON.stringify((await sidebarTitles(p)).sort());
    await p.waitForTimeout(800); // debounced persistence
    await p.reload();
    await p.waitForSelector("#fp-editor .ProseMirror");
    await until(async () => (await titleOf(p)) === "Zebra notes", "active doc remembered");
    eq(JSON.stringify((await sidebarTitles(p)).sort()), snapshot, "doc list");
    eq((await editorText(p)).trim(), "the quick zanzibar fox", "content");
    await openDocByTitle(p, "Rules");
    assert((await editor(p).locator("li.fp-task-item").count()) === 1, "Rules content");
  });

  await scenario("offline reload → shell from service worker, docs present", async () => {
    await until(() => p.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), "SW active");
    await until(() => p.evaluate(() => !!navigator.serviceWorker.controller), "SW controls page", 5000).catch(async () => {
      await p.reload(); // first load isn't controlled until clients.claim/reload
    });
    await setOffline(ctx, true);
    await p.reload();
    await p.waitForSelector("#fp-editor .ProseMirror", { timeout: 10_000 });
    eq(JSON.stringify((await sidebarTitles(p)).sort()), snapshot, "docs offline");
    await until(async () => (await syncOf(p)) === "local", "status local-only offline");
    await editor(p).click();
    await p.keyboard.press(`${MOD}+End`);
    await p.keyboard.type(" offline edit");
    await shot(p, "04-offline");
    await setOffline(ctx, false);
    // Sync is off on this device: coming back online changes nothing.
    await p.waitForTimeout(1500);
    eq(await syncOf(p), "local", "still local-only after reconnecting");
    assertNoSync(ctx, "offline/online round trip");
  });

  await scenario("print stylesheet hides sidebar/toolbar", async () => {
    await p.emulateMedia({ media: "print" });
    for (const sel of ["#fp-sidebar", ".fp-topbar", "#fp-toolbar"])
      eq(await p.locator(sel).isVisible(), false, `${sel} visible in print`);
    assert(await p.locator("#fp-print-title").isVisible(), "print title visible");
    await shot(p, "05-print");
    await p.emulateMedia({ media: "screen" });
  });

  await scenario("screenshots: dark mode, mobile viewport, settings + publish dialogs", async () => {
    await p.keyboard.press(`${MOD}+Shift+K`);
    await p.locator(".fp-palette-input").fill("toggle dark");
    await p.keyboard.press("Enter");
    await until(() => p.evaluate(() => document.documentElement.dataset.theme === "dark"), "dark theme");
    await openDocByTitle(p, "Welcome to Foxpad");
    await shot(p, "06-welcome-dark");
    await p.locator(".fp-sb-head [aria-label=Settings]").click();
    await p.waitForSelector(".fp-settings");
    await shot(p, "07-settings-dark");
    await p.keyboard.press("Escape");
    await p.click('.fp-radio, body', { trial: true }).catch(() => {});
    await p.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await p.locator(".fp-sb-head [aria-label=Settings]").click();
    await p.waitForSelector(".fp-settings");
    await p.click(".fp-settings label:has-text('Light')");
    await shot(p, "08-settings-light");
    await p.keyboard.press("Escape");
    await p.locator(".fp-sb-list .fp-doc", { hasText: "Welcome" }).locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Publish…")');
    await p.waitForSelector(".fp-publish-dialog");
    await shot(p, "09-publish-dialog");
    await p.keyboard.press("Escape");
    const mctx = await newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const m = await openApp(mctx);
    await m.waitForTimeout(300);
    await shot(m, "10-mobile");
    await m.click("#fp-sidebar-toggle");
    await m.waitForTimeout(400);
    await shot(m, "11-mobile-drawer");
    assertNoSync(mctx, "mobile first launch");
    await mctx.close();
  });

  await scenario("phase 1 never contacted the sync relay", async () => {
    assertNoSync(ctx, "phase 1");
  });

  await ctx.close();
}

/* ================================================================== Phase 2 */

/** Settings → Sync → (Link a device… when sync is off) → Show link; returns the device link. Turns sync on. */
async function pairingUrl(p: Page): Promise<string> {
  await openSyncSettings(p);
  fingerprintA = await p.locator(".fp-settings .fp-vault-fp .fp-fingerprint").innerText();
  assert(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(fingerprintA), `fingerprint ${fingerprintA}`);
  const cta = p.locator(".fp-settings button:has-text('Link a device…')");
  if (await cta.isVisible()) await cta.click();
  await p.click(".fp-settings button:has-text('Show link')");
  assert((await p.locator(".fp-settings .fp-pair-hint").innerText()).includes("Anyone who sees this link"), "link hint");
  const svg = p.locator(".fp-qr-box svg.fp-qr");
  await svg.waitFor();
  const box = await svg.boundingBox();
  assert(box && box.width > 100 && box.height > 100, `QR too small: ${JSON.stringify(box)}`);
  assert(((await svg.locator("path").getAttribute("d")) ?? "").length > 500, "QR path");
  const url = await p.locator(".fp-pair-url").inputValue();
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  return url;
}

let fingerprintA = "";

async function waitSynced(...pages: Page[]): Promise<void> {
  for (const p of pages) await until(async () => (await status(p)) === "synced", "status synced", 20_000);
}

async function docSet(p: Page): Promise<string> {
  return JSON.stringify((await sidebarTitles(p)).sort());
}

async function phase2(): Promise<void> {
  console.log("\nPhase 2 — two devices, sync");
  const A = await newContext();
  const B = await newContext();
  const C = await newContext();
  let a!: Page, b!: Page, c!: Page;
  let url = "";

  await scenario("device A writes docs; pairing link + QR", async () => {
    a = await openApp(A);
    await newDoc(a, "Shared alpha", "SECRET-MARKER-ALPHA first body");
    await newDoc(a, "Shared beta", "SECRET-MARKER-BETA second body");
    await a.waitForTimeout(1000);
    eq(await syncOf(a), "local", "A is local-only before Show link");
    assertNoSync(A, "device A before Show link");
    url = await pairingUrl(a);
    assert(/^http:\/\/localhost:\d+\/#pair=[\w-]{43}$/.test(url), `pairing url ${url}`);
    // Show link turned sync on: A uploads its vault.
    await waitSynced(a);
    assert(traffic(A).sockets > 0, "A opened a sync connection after Show link");
  });

  await scenario("fresh device B opens link → confirm prompt (Cancel focused, fingerprint matches A), hash stripped, gets A's docs", async () => {
    b = await B.newPage();
    await b.goto(url);
    const dlg = b.locator(".fp-pair-dialog");
    await dlg.waitFor({ timeout: 10_000 });
    eq(new URL(b.url()).hash, "", "hash stripped before prompt");
    assert((await dlg.innerText()).includes("Only continue if you created this link yourself"), "warning text");
    eq(await dlg.locator(".fp-fingerprint").innerText(), fingerprintA, "fingerprint matches device A");
    eq(await b.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused by default");
    eq(await dlg.locator(".fp-btn-primary").count(), 0, "no primary (pre-selected) action");
    eq(await dlg.locator("button:has-text('Merge')").count(), 0, "no merge choice on an empty device");
    await shot(b, "12a-pair-prompt-empty");
    assertNoSync(B, "device B before confirming the link");
    await dlg.locator("button:has-text('Link this device')").click();
    await b.waitForSelector("#fp-editor .ProseMirror, #fp-empty:not([hidden])", { timeout: 15_000 });
    await until(() => traffic(B).sockets > 0, "B connects to the relay after confirming");
    await until(async () => (await docSet(b)) === (await docSet(a)), "B has A's docs", 20_000);
    await waitSynced(a, b);
    await b.locator(".fp-sb-head [aria-label=Settings]").click();
    eq(await b.locator(".fp-settings .fp-vault-fp .fp-fingerprint").innerText(), fingerprintA, "B's Settings fingerprint");
    await b.keyboard.press("Escape");
    const hist = await b.evaluate(() => history.length);
    assert(hist <= 2, "history");
  });

  await scenario("device C with local docs → merge prompt → Merge", async () => {
    c = await openApp(C);
    await newDoc(c, "Local to C", "C-ONLY-MARKER");
    await c.waitForTimeout(800);
    await c.goto(url);
    await c.waitForSelector(".fp-pair-dialog", { timeout: 10_000 });
    eq(new URL(c.url()).hash, "", "hash stripped before prompt");
    eq(await c.evaluate(() => sessionStorage.length), 0, "no pairing key left in sessionStorage");
    eq(await c.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused by default");
    eq(await c.locator(".fp-pair-dialog .fp-fingerprint").innerText(), fingerprintA, "fingerprint");
    await shot(c, "12-merge-prompt");
    await c.click(".fp-pair-dialog button:has-text('Merge')");
    await c.waitForSelector("#fp-editor .ProseMirror");
    await until(async () => {
      const s = await docSet(c);
      return s.includes("Local to C") && s.includes("Shared alpha") && s.includes("Welcome to Foxpad");
    }, "C merged", 20_000);
    await until(async () => (await docSet(a)).includes("Local to C"), "A got C's doc", 20_000);
    await until(async () => (await docSet(b)) === (await docSet(a)) && (await docSet(c)) === (await docSet(a)), "all three agree", 20_000);
    await waitSynced(a, b, c);
    // C's untouched Welcome doc was dropped instead of merged: no duplicate.
    eq((await sidebarTitles(a)).filter((t) => t === "Welcome to Foxpad").length, 1, "one Welcome doc on A");
    eq((await sidebarTitles(c)).filter((t) => t === "Welcome to Foxpad").length, 1, "one Welcome doc on C");
    // C's previous vault was local-only (never uploaded): nothing to switch back to.
    await openSyncSettings(c);
    await c.waitForTimeout(300);
    eq(await c.locator(".fp-settings button:has-text('Switch back to previous vault')").count(), 0, "no switch-back to a never-synced vault");
    assert(await c.locator(".fp-settings button:has-text('Stop syncing on this device')").isVisible(), "C syncs after Merge");
    await c.keyboard.press("Escape");
  });

  await scenario("live edit on A appears on B", async () => {
    await openDocByTitle(a, "Shared alpha");
    await openDocByTitle(b, "Shared alpha");
    await editor(a).click();
    await a.keyboard.press(`${MOD}+End`);
    await a.keyboard.type(" LIVE-EDIT");
    await until(async () => (await editorText(b)).includes("LIVE-EDIT"), "live edit on B", 10_000);
    // rename propagates too
    await a.fill("#fp-title", "Shared alpha v2");
    await a.locator("#fp-title").press("Enter");
    await until(async () => (await titleOf(b)) === "Shared alpha v2", "title on B", 10_000);
  });

  await scenario("offline concurrent edits + new docs on both → converge", async () => {
    await C.close();
    await setOffline(A, true);
    await setOffline(B, true);
    await until(async () => (await status(a)) === "local" && (await status(b)) === "local", "both offline");
    await editor(a).click();
    await a.keyboard.press(`${MOD}+Home`);
    await a.keyboard.type("A-OFFLINE-START ");
    await editor(b).click();
    await b.keyboard.press(`${MOD}+End`);
    await b.keyboard.type(" B-OFFLINE-END");
    await newDoc(a, "Offline from A", "made by A");
    await newDoc(b, "Offline from B", "made by B");
    await a.waitForTimeout(800);
    await setOffline(A, false);
    await setOffline(B, false);
    await waitSynced(a, b);
    await until(async () => (await docSet(a)) === (await docSet(b)), "doc lists converge", 20_000);
    const set = await docSet(a);
    assert(set.includes("Offline from A") && set.includes("Offline from B"), "both new docs");
    await openDocByTitle(a, "Shared alpha v2");
    await openDocByTitle(b, "Shared alpha v2");
    await until(async () => (await editorText(a)) === (await editorText(b)), "same text", 15_000);
    const t = await editorText(a);
    assert(t.includes("A-OFFLINE-START") && t.includes("B-OFFLINE-END") && t.includes("LIVE-EDIT"), `merged text: ${t}`);
    await openDocByTitle(b, "Offline from A");
    eq((await editorText(b)).trim(), "made by A", "A's offline doc on B");
  });

  await scenario("Stop syncing on B: no traffic, A's edits don't arrive (also after reload); Turn sync back on catches up", async () => {
    await waitSynced(a, b);
    await openSyncSettings(b);
    await b.click(".fp-settings button:has-text('Stop syncing on this device')");
    const confirm = b.locator(".fp-dialog:not(.fp-settings)", { hasText: "Stop syncing on this device?" });
    await confirm.waitFor();
    assert((await confirm.innerText()).includes("will no longer reach your other devices"), "confirm explains the consequence");
    await confirm.locator("button:has-text('Stop syncing')").click();
    await until(async () => (await syncOf(b)) === "local", "B local-only");
    const sec = b.locator(".fp-settings-section", { hasText: "Sync & linked devices" });
    await sec.locator("button:has-text('Turn sync back on')").waitFor();
    assert((await sec.innerText()).includes("Sync: off on this device"), "settings shows sync off");
    await b.keyboard.press("Escape");
    const before = { ...traffic(B) };

    await openDocByTitle(a, "Shared alpha v2");
    await openDocByTitle(b, "Shared alpha v2");
    await editor(a).click();
    await a.keyboard.press(`${MOD}+End`);
    await a.keyboard.type(" AFTER-STOP-A");
    await editor(b).click();
    await b.keyboard.press(`${MOD}+End`);
    await b.keyboard.type(" AFTER-STOP-B");
    await waitSynced(a);
    await b.waitForTimeout(1500);
    assert(!(await editorText(b)).includes("AFTER-STOP-A"), "A's edit reached B while stopped");
    assert(!(await editorText(a)).includes("AFTER-STOP-B"), "B's edit reached A while stopped");
    eq(traffic(B).framesSent, before.framesSent, "frames sent by B while stopped");
    eq(traffic(B).sockets, before.sockets, "sockets opened by B while stopped");

    // The switch is persisted: a reload stays local-only.
    await b.waitForTimeout(500);
    await b.reload();
    await b.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    await b.waitForTimeout(1000);
    eq(await syncOf(b), "local", "B still local-only after reload");
    eq(traffic(B).sockets, before.sockets, "no socket after reload");
    assert((await editorText(b)).includes("AFTER-STOP-B"), "B's local edit kept");

    await openSyncSettings(b);
    await b.click(".fp-settings button:has-text('Turn sync back on')");
    await b.locator(".fp-settings button:has-text('Stop syncing on this device')").waitFor();
    await b.keyboard.press("Escape");
    await waitSynced(a, b);
    await openDocByTitle(b, "Shared alpha v2");
    await until(async () => (await editorText(b)).includes("AFTER-STOP-A"), "B caught up with A", 15_000);
    await until(async () => (await editorText(a)).includes("AFTER-STOP-B"), "A got B's edit", 15_000);
    await until(async () => (await editorText(a)) === (await editorText(b)), "same text", 15_000);
  });

  await scenario("DO SQLite holds no plaintext", async () => {
    const files = doSqliteFiles();
    assert(files.length > 0, "no VaultSyncDO sqlite file found (run via npm run test:e2e or set --persist-to)");
    const markers = ["SECRET-MARKER-ALPHA", "SECRET-MARKER-BETA", "C-ONLY-MARKER", "LIVE-EDIT", "Shared alpha", "Offline from"];
    let rows = 0;
    for (const f of files) {
      const raw = readFileSync(f);
      for (const m of markers) assert(!raw.includes(Buffer.from(m)), `plaintext ${m} in ${f}`);
      const db = new DatabaseSync(f, { readOnly: true });
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
      for (const { name } of tables) {
        if (name.startsWith("_cf") || name.startsWith("sqlite")) continue;
        rows += (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n;
      }
      db.close();
      for (const ext of ["-wal", "-shm"]) {
        if (!existsSync(f + ext)) continue;
        const w = readFileSync(f + ext);
        for (const m of markers) assert(!w.includes(Buffer.from(m)), `plaintext ${m} in ${f + ext}`);
      }
    }
    assert(rows > 0, "DO tables are empty");
  });

  await A.close();
  await B.close();
}

/* ================================================================== Phase 3 */

async function phase3(): Promise<void> {
  console.log("\nPhase 3 — publishing, backup");
  const ctx = await newContext();
  const p = await openApp(ctx);
  await newDoc(p, "Pub doc", "Published **body** PUB-MARKER");
  await p.waitForTimeout(600);

  async function publish(kind: "public" | "private"): Promise<string> {
    await p.locator(".fp-sb-list .fp-doc", { hasText: "Pub doc" }).locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Publish…")');
    await p.waitForSelector(".fp-publish-dialog");
    await p.check(`.fp-publish-dialog input[value=${kind}]`);
    await p.click(`.fp-publish-dialog button:has-text("${kind === "public" ? "Publish public page" : "Create private link"}")`);
    const input = p.locator(".fp-publish-dialog .fp-pair-url");
    await input.waitFor({ timeout: 10_000 });
    const url = await input.inputValue();
    await shot(p, `13-publish-${kind}`);
    return url;
  }
  async function unpublish(): Promise<void> {
    await p.click('.fp-publish-dialog button:has-text("Unpublish")');
    await p.click('.fp-dialog:not(.fp-publish-dialog) button:has-text("Unpublish")');
    await until(async () => (await p.locator(".fp-publish-dialog .fp-pair-url").count()) === 0, "unpublished");
    await p.keyboard.press("Escape");
  }

  await scenario("public publish → /p/:slug renders with strict CSP; unpublish → 404", async () => {
    const url = await publish("public");
    assert(/\/p\/[\w-]+$/.test(url), `public url ${url}`);
    const viewer = await newContext();
    const v = await viewer.newPage();
    const res = await v.goto(url);
    eq(res?.status(), 200, "status");
    const csp = res?.headers()["content-security-policy"] ?? "";
    for (const d of ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"])
      assert(csp.includes(d), `CSP lacks ${d}: ${csp}`);
    assert(!/script-src/.test(csp), "CSP allows scripts");
    const body = await v.locator("body").innerText();
    assert(body.includes("PUB-MARKER") && body.includes("Pub doc"), `public page body: ${body}`);
    eq(await v.locator("strong").first().innerText(), "body", "rendered markdown");
    eq(await v.locator("h1").first().innerText(), "Pub doc", "title heading");
    await shot(v, "14-public-page");
    await unpublish();
    // (Browsers may keep serving the page from their HTTP cache for up to max-age=60; check the origin.)
    eq((await fetch(url, { cache: "no-store" })).status, 404, "after unpublish");
    const fresh = await (await newContext()).newPage();
    eq((await fresh.goto(url))?.status(), 404, "after unpublish (fresh browser)");
    await fresh.context().close();
    await viewer.close();
  });

  await scenario("private link → /s/:slug#key decrypts; without key shows message; unpublish → gone", async () => {
    const url = await publish("private");
    assert(/\/s\/[\w-]+#.+/.test(url), `private url ${url}`);
    const viewer = await newContext();
    const v = await viewer.newPage();
    await v.goto(url);
    await until(async () => (await v.locator("body").innerText()).includes("PUB-MARKER"), "decrypted content");
    eq(await v.locator("h1").first().innerText(), "Pub doc", "title heading");
    await shot(v, "15-private-page");
    const res = await fetch(url.replace(/#.*/, ""));
    assert(!(await res.text()).includes("PUB-MARKER"), "plaintext served for private link");
    await v.goto("about:blank");
    await v.goto(url.replace(/#.*/, ""));
    await until(async () => /key/i.test(await v.locator("body").innerText()), "missing-key message");
    assert(!(await v.locator("body").innerText()).includes("PUB-MARKER"), "no content without key");
    await shot(v, "16-private-nokey");
    await unpublish();
    const api = await fetch(BASE + "/api/share/" + new URL(url).pathname.split("/").pop());
    eq(api.status, 404, "share api after unpublish");
    await v.goto("about:blank");
    await v.goto(url);
    await until(async () => !(await v.locator("body").innerText()).includes("PUB-MARKER") && (await v.locator("body").innerText()).length > 0, "unpublished private link");
    await viewer.close();
  });

  await scenario("trashing a published doc asks to unpublish it too (Yes → link gone)", async () => {
    await newDoc(p, "Trash pub", "TRASH-PUB-MARKER");
    await p.waitForTimeout(600);
    await p.locator(".fp-sb-list .fp-doc", { hasText: "Trash pub" }).locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Publish…")');
    await p.waitForSelector(".fp-publish-dialog");
    await p.check(".fp-publish-dialog input[value=public]");
    await p.click('.fp-publish-dialog button:has-text("Publish public page")');
    const input = p.locator(".fp-publish-dialog .fp-pair-url");
    await input.waitFor({ timeout: 10_000 });
    const url = await input.inputValue();
    await p.keyboard.press("Escape");
    eq((await fetch(url, { cache: "no-store" })).status, 200, "published");
    await p.locator(".fp-sb-list .fp-doc", { hasText: "Trash pub" }).locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Move to trash")');
    const dlg = p.locator(".fp-dialog", { hasText: "Unpublish it too?" });
    await dlg.waitFor();
    eq(await p.evaluate(() => document.activeElement?.textContent), "Unpublish", "Unpublish focused by default");
    await dlg.locator("button:has-text('Unpublish')").click();
    await until(async () => !(await sidebarTitles(p)).includes("Trash pub"), "trashed");
    await until(async () => (await fetch(url, { cache: "no-store" })).status === 404, "unpublished after trash", 10_000);
  });

  await scenario("Settings → Export all (.zip) downloads a valid zip", async () => {
    await p.locator(".fp-sb-head [aria-label=Settings]").click();
    const [dl] = await Promise.all([p.waitForEvent("download"), p.click(".fp-settings button:has-text('Export all as .zip')")]);
    const file = join(work, dl.suggestedFilename());
    await dl.saveAs(file);
    assert(/^foxpad-backup-\d{4}-\d\d-\d\d\.zip$/.test(dl.suggestedFilename()), dl.suggestedFilename());
    const list = execFileSync("unzip", ["-l", file], { encoding: "utf8" });
    assert(list.includes("Pub doc.md") && list.includes("Welcome to Foxpad.md") && list.includes("trash/Trash pub.md"), list);
    const md = execFileSync("unzip", ["-p", file, "Pub doc.md"], { encoding: "utf8" });
    eq(md.trim(), "Published **body** PUB-MARKER", "zip content");
    execFileSync("unzip", ["-t", file]);
    await p.keyboard.press("Escape");
  });

  await scenario("publishing works with sync off (plain HTTP, no sync connection)", async () => {
    eq(await syncOf(p), "local", "sync off");
    assertNoSync(ctx, "phase 3");
  });

  await ctx.close();
}

/* ================================================================== Phase 4 */

async function phase4(): Promise<void> {
  console.log("\nPhase 4 — multiple tabs");
  const ctx = await newContext();
  const role = (p: Page) => p.evaluate(() => document.documentElement.dataset.tabRole);
  const noNotice = async (...pages: Page[]) => {
    for (const p of pages) {
      eq(await p.locator("#fp-tab-notice, .fp-tab-notice").count(), 0, "tab notice element");
      assert(!(await p.locator("body").innerText()).includes("open in another tab"), "'another tab' text shown");
    }
  };
  let t1!: Page, t2!: Page;

  await scenario("two tabs in one browser are both editable; edits relay live both ways", async () => {
    t1 = await openApp(ctx);
    await newDoc(t1, "Tab doc", "typed in tab one");
    t2 = await ctx.newPage();
    await t2.goto(BASE + "/");
    await t2.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    eq(await role(t1), "leader", "first tab leads");
    eq(await role(t2), "follower", "second tab follows");
    await noNotice(t1, t2);
    await openDocByTitle(t2, "Tab doc");
    eq((await editorText(t2)).trim(), "typed in tab one", "tab two reads tab one's doc");
    await editor(t2).click();
    await t2.keyboard.press(`${MOD}+End`);
    await t2.keyboard.type(" and tab two");
    await until(async () => (await editorText(t1)).trim() === "typed in tab one and tab two", "tab two → tab one");
    await editor(t1).click();
    await t1.keyboard.press(`${MOD}+End`);
    await t1.keyboard.type(" plus one");
    await until(async () => (await editorText(t2)).trim() === "typed in tab one and tab two plus one", "tab one → tab two");
    await newDoc(t2, "Made in tab two", "body from tab two");
    await until(async () => (await sidebarTitles(t1)).includes("Made in tab two"), "new doc from tab two in tab one");
    eq(await syncOf(t1), "local", "leader local-only");
    eq(await syncOf(t2), "local", "follower local-only");
    assertNoSync(ctx, "two tabs before Show link");
    await shot(t2, "17-two-tabs");
  });

  await scenario("Show link in the follower tab turns sync on in the leader (no reload)", async () => {
    await pairingUrl(t2);
    await until(async () => (await status(t1)) === "synced", "leader synced", 20_000);
    await until(async () => (await status(t2)) === "synced", "follower shows the leader's sync status", 20_000);
    assert(traffic(t1).sockets > 0, "leader tab opened the sync connection");
    eq(traffic(t2).sockets, 0, "follower tab opened no sync connection");
    eq(await role(t1), "leader", "t1 still leads");
    // The follower's Settings reflect it too.
    await openSyncSettings(t2);
    await t2.locator(".fp-settings button:has-text('Stop syncing on this device')").waitFor();
    await t2.keyboard.press("Escape");
  });

  await scenario("reload both tabs → tab two's edits persisted", async () => {
    await t2.waitForTimeout(800);
    for (const p of [t1, t2]) {
      await p.reload();
      await p.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    }
    await noNotice(t1, t2);
    for (const p of [t1, t2]) {
      await openDocByTitle(p, "Tab doc");
      eq((await editorText(p)).trim(), "typed in tab one and tab two plus one", "Tab doc after reload");
      await openDocByTitle(p, "Made in tab two");
      eq((await editorText(p)).trim(), "body from tab two", "tab two's doc after reload");
    }
    const roles = [await role(t1), await role(t2)].sort();
    eq(JSON.stringify(roles), JSON.stringify(["follower", "leader"]), "exactly one leader");
  });

  await scenario("close the leader tab: the other tab takes over, keeps editing, syncs to another device and persists", async () => {
    const leader = (await role(t1)) === "leader" ? t1 : t2;
    const other = leader === t1 ? t2 : t1;
    await leader.close();
    await until(async () => (await role(other)) === "leader", "remaining tab promoted");
    await newDoc(other, "After leader closed", "still syncing");
    await until(async () => (await status(other)) === "synced", "synced after promotion", 20_000);
    const url = await pairingUrl(other);
    const D = await newContext();
    const d = await D.newPage();
    await d.goto(url);
    await d.locator(".fp-pair-dialog button:has-text('Link this device')").click();
    await d.waitForSelector("#fp-editor .ProseMirror, #fp-empty:not([hidden])", { timeout: 15_000 });
    await until(async () => (await sidebarTitles(d)).includes("After leader closed"), "other device got the doc", 20_000);
    await openDocByTitle(d, "After leader closed");
    eq((await editorText(d)).trim(), "still syncing", "content on other device");
    await D.close();
    await other.reload();
    await other.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    await openDocByTitle(other, "After leader closed");
    eq((await editorText(other)).trim(), "still syncing", "persisted after reload");
    t1 = other;
  });

  await scenario("device link opened in an open tab: hash stripped, prompt, Cancel keeps the vault", async () => {
    const p = t1;
    const before = await docSet(p);
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await p.goto(`${BASE}/#pair=${key}`);
    await p.waitForSelector(".fp-pair-dialog", { timeout: 10_000 });
    eq(new URL(p.url()).hash, "", "hash stripped");
    eq(await p.evaluate(() => sessionStorage.getItem("foxpad:pair")), null, "stash consumed");
    await p.keyboard.press("Enter"); // Cancel is focused
    await p.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    eq(await docSet(p), before, "docs unchanged");
  });

  await ctx.close();
}

/* ------------------------------------------------------------------ main */

const phases: Record<string, () => Promise<void>> = { phase1, phase2, phase3, phase4 };
const wanted = process.argv.slice(2).filter((a) => a in phases);

try {
  await startServer();
  console.log(`Foxpad E2E against ${BASE}; screenshots → ${SCREENS}`);
  browser = await chromium.launch({ executablePath: CHROME, headless: !process.env.HEADFUL });
  for (const name of wanted.length ? wanted : Object.keys(phases)) await phases[name]();
} catch (err) {
  console.error(err);
  results.push({ name: "harness", ok: false, ms: 0, error: String(err) });
} finally {
  await browser?.close().catch(() => {});
  stopServer();
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} scenarios passed`);
for (const f of failed) console.log(`  FAIL ${f.name}`);
process.exit(failed.length ? 1 : 0);
