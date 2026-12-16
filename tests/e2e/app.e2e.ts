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
/**
 * Exact sync status, mirrored on <html data-sync> (there is no visible status pill): "local" = sync is turned off
 * on this device; otherwise "connecting" | "syncing" | "synced" | "offline" | "error".
 */
const syncOf = (p: Page) => p.evaluate(() => document.documentElement.dataset.sync ?? null);
/** The persistent "sync is failing" toast (only ever shown while sync is on). */
const syncErrorToast = (p: Page) => p.locator('#fp-toasts [data-toast-id="sync-error"]');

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

/** Moves a doc to the trash via its sidebar menu. */
async function trashDoc(p: Page, title: string): Promise<void> {
  await p.locator(".fp-sb-list .fp-doc", { hasText: title }).locator(".fp-doc-more").click();
  await p.click('.fp-menu-item:text("Move to trash")');
  await until(async () => !(await sidebarTitles(p)).includes(title), `${title} trashed`);
}

// textContent: the <details> may be closed (innerText is empty then).
const trashTitles = (p: Page) => p.locator(".fp-trash-list .fp-doc-title").allTextContents();

async function openTrash(p: Page): Promise<void> {
  const open = await p.locator(".fp-trash").evaluate((el) => (el as HTMLDetailsElement).open);
  if (!open) await p.click(".fp-trash summary");
}

/** "Delete forever" on a trashed doc, confirmed in the dialog. */
async function deleteForever(p: Page, title: string): Promise<void> {
  await openTrash(p);
  await p.locator(".fp-trash-list .fp-doc", { hasText: title }).locator(".fp-doc-forever").click();
  const dlg = p.locator(".fp-dialog", { hasText: "Delete forever?" });
  await dlg.waitFor();
  await dlg.locator("button:has-text('Delete forever')").click();
  await until(async () => !(await trashTitles(p)).includes(title), `${title} deleted forever`);
}

/** Every stored Yjs state + outbox record in this origin's IndexedDB, as latin1 text (for marker searches). */
async function idbDump(p: Page): Promise<string> {
  return p.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("foxpad-v1");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const all = (store: string) =>
      new Promise<{ state?: Uint8Array; update?: Uint8Array }[]>((res, rej) => {
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    const recs = [...(await all("docs")), ...(await all("outbox"))];
    db.close();
    return recs.map((r) => new TextDecoder().decode(r.state ?? r.update)).join("\n");
  });
}

/** Rows stored in the relay's DO SQLite for one doc id (all vaults). */
function relayRows(docId: string): number {
  let n = 0;
  for (const f of doSqliteFiles()) {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='updates'").get();
      if (has) n += (db.prepare("SELECT count(*) AS n FROM updates WHERE doc_id = ?").get(docId) as { n: number }).n;
    } finally {
      db.close();
    }
  }
  return n;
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
    assert(text.includes("Write in Markdown without the clutter"), "welcome body");
    assert(!/^Welcome to Foxpad/.test(text.trim()), "welcome heading duplicated in body");
    eq(JSON.stringify(await sidebarTitles(p)), JSON.stringify(["Welcome to Foxpad"]), "sidebar");
    await shot(p, "01-welcome-light");
    // Local-only by default: no connection to the sync relay at all.
    eq(await syncOf(p), "local", "sync status");
    // No top-right sync indicator; the top bar has a Share button for the open doc instead.
    eq(await p.locator("#fp-status").count(), 0, "no top-right sync indicator");
    assert(await p.locator("#fp-share-btn").isVisible(), "top-right Share button visible while a doc is open");
    eq(await p.locator("#fp-share-btn").getAttribute("data-published"), null, "Share button not marked published");
    // Import is an icon-only button tucked beside New document; no sidebar footer.
    eq(await p.locator(".fp-sb-foot").count(), 0, "no sidebar footer");
    const importBtn = p.locator(".fp-sb-new-row .fp-sb-import");
    assert(await importBtn.isVisible(), "import button beside New document");
    eq((await importBtn.innerText()).trim(), "", "import button is icon-only");
    eq(await importBtn.getAttribute("aria-label"), "Import Markdown (.md)", "import button accessible name");
    await p.waitForTimeout(1000);
    assertNoSync(ctx, "first launch");
  });

  await scenario("Settings → Sync: off on this device, tidy single 'Link a device…' CTA opens unified dialog", async () => {
    await openSyncSettings(p);
    const sec = p.locator(".fp-settings-section", { hasText: "Sync & devices" });
    assert((await sec.locator(".fp-sync-status").innerText()).includes("Off — documents stay on this device"), "sync off text");
    assert(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(await sec.locator(".fp-vault-fp .fp-fingerprint").innerText()), "fingerprint shown");
    assert(await sec.locator("button:has-text('Link a device…')").isVisible(), "Link a device CTA");
    eq(await sec.locator("button:has-text('Show link')").count(), 0, "no inline Show link clutter in Settings");
    eq(await sec.locator("button:has-text('Scan QR code')").count(), 0, "no inline Scan QR clutter in Settings");
    eq(await sec.locator("button:has-text('Paste link')").count(), 0, "no inline Paste link clutter in Settings");
    eq(await sec.locator("button:has-text('Turn sync on')").count(), 0, "no 'Turn sync on' on a never-synced device");
    eq(await sec.locator("button:has-text('Stop syncing')").count(), 0, "no 'Stop syncing' while off");
    await sec.locator("button:has-text('Link a device…')").click();
    const dlg = p.locator(".fp-linkdev-dialog");
    await dlg.waitFor();
    assert(await dlg.locator("[role=tab]", { hasText: "Show QR & link" }).isVisible(), "Share tab visible");
    assert(await dlg.locator("[role=tab]", { hasText: "Scan or paste" }).isVisible(), "Join tab visible");
    assert(await dlg.locator(".fp-warning", { hasText: "Keep this link private" }).isVisible(), "warning shown");
    assert(await dlg.locator("button:has-text('Show link')").isVisible(), "Show link revealed in unified dialog");
    await p.keyboard.press("Escape");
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
    await p.click(".fp-tb-select");
    await p.click('.fp-block-option[data-value="h2"]');
    await until(async () => (await ed.locator("h2").count()) === 1, "h2 via select");
    await p.click(".fp-tb-select");
    await p.click('.fp-block-option[data-value="p"]');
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

  await scenario("wide tables break out and scroll to the right prose edge with edge fades", async () => {
    await newDoc(p, "Wide table", "");
    const md = [
      "| Name | Description | Owner | Status | Priority | Created | Updated | Notes |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| Some project name | This is a fairly long description that should wrap onto multiple lines rather than making the column gigantic | Alice | In progress | High | 2026-01-01 | 2026-12-16 | Extra notes here |",
    ].join("\n");
    await p.evaluate((text) => navigator.clipboard.writeText(text), md);
    await p.keyboard.press(`${MOD}+v`);
    const ed = editor(p);
    await until(async () => (await ed.locator("table").count()) === 1, "wide table pasted");
    const layout = () =>
      p.evaluate(() => {
        const wrap = document.querySelector<HTMLElement>("#fp-editor .tableWrapper")!;
        const table = wrap.querySelector("table")!;
        const content = document.querySelector<HTMLElement>("#fp-editor .ProseMirror")!;
        const wr = wrap.getBoundingClientRect();
        const tr = table.getBoundingClientRect();
        const cr = content.getBoundingClientRect();
        return {
          proseLeft: cr.left,
          proseRight: cr.right,
          wrapLeft: wr.left,
          wrapRight: wr.right,
          tableLeft: tr.left,
          tableRight: tr.right,
          scrollLeft: wrap.scrollLeft,
          maxScroll: wrap.scrollWidth - wrap.clientWidth,
          classes: wrap.className,
        };
      });
    await until(async () => (await layout()).classes.includes("fp-table-overflow"), "table marked overflowing");
    const pageScroll = await p.evaluate(() => {
      const sc = document.querySelector<HTMLElement>(".fp-scroll")!;
      const wrap = document.querySelector<HTMLElement>("#fp-editor .tableWrapper")!;
      return {
        overflowX: getComputedStyle(sc).overflowX,
        scrollbarWidth: getComputedStyle(sc).scrollbarWidth,
        scrollWidth: sc.scrollWidth,
        clientWidth: sc.clientWidth,
        wrapWidth: wrap.getBoundingClientRect().width,
      };
    });
    eq(pageScroll.overflowX, "hidden", "page scroll area cannot scroll horizontally");
    eq(pageScroll.scrollbarWidth, "none", "native page scrollbar hidden in favor of overlay");
    assert(pageScroll.scrollWidth <= pageScroll.clientWidth, `no page horizontal overflow (${pageScroll.scrollWidth} <= ${pageScroll.clientWidth})`);
    assert(Math.abs(pageScroll.wrapWidth - pageScroll.clientWidth) <= 1, "table wrapper matches viewport width");
    await p.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>("#fp-editor .tableWrapper")!;
      wrap.scrollLeft = 0;
    });
    await until(async () => {
      const l = await layout();
      return l.classes.includes("fp-table-fade-right") && !l.classes.includes("fp-table-fade-left");
    }, "starts aligned left with a right fade");
    const start = await layout();
    assert(Math.abs(start.tableLeft - start.proseLeft) <= 1, `table left edge aligned to prose left (${start.tableLeft} vs ${start.proseLeft})`);
    assert(start.tableRight > start.wrapRight, "table breaks out past the viewport right edge");
    assert(start.maxScroll > 0, "table has horizontal scroll range");

    await p.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>("#fp-editor .tableWrapper")!;
      wrap.scrollLeft = wrap.scrollWidth;
    });
    await until(async () => {
      const l = await layout();
      return l.classes.includes("fp-table-fade-left") && !l.classes.includes("fp-table-fade-right");
    }, "scrolled to the end with a left fade");
    const end = await layout();
    assert(Math.abs(end.scrollLeft - end.maxScroll) <= 1, "scrolled to the end of the range");
    assert(Math.abs(end.tableRight - end.proseRight) <= 1, `table right edge aligned to prose right (${end.tableRight} vs ${end.proseRight})`);
    assert(end.tableLeft < end.wrapLeft, "scrolled table clips past the viewport left edge");
    await until(async () => (await p.locator(".fp-overlay-thumb-horizontal.is-visible").count()) === 1, "table overlay scrollbar shows on scroll");
    await shot(p, "02b-wide-table-scrolled");
    await until(
      async () => (await p.locator(".fp-overlay-thumb-horizontal.is-visible").count()) === 0,
      "table overlay scrollbar fades out when idle",
      4000,
    );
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
    await p.locator(".fp-trash-list .fp-doc", { hasText: "Yak renamed" }).locator("button:has-text('Restore')").click();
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
    // Sync is off: going offline is not a sync failure, so the persistent toast never shows (grace period is 3 s).
    await p.waitForTimeout(3500);
    eq(await syncOf(p), "local", "still local-only while offline");
    eq(await syncErrorToast(p).count(), 0, "no sync-error toast while sync is off");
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

  await scenario("trash: count, Delete forever (confirm, Cancel focused), Empty trash (confirm); gone after reload", async () => {
    await newDoc(p, "Purge one", "PURGE-ONE-MARKER");
    await newDoc(p, "Purge two", "PURGE-TWO-MARKER");
    await newDoc(p, "Purge three", "PURGE-THREE-MARKER");
    await p.waitForTimeout(700); // persisted, so the purge really has something to delete
    assert((await idbDump(p)).includes("PURGE-ONE-MARKER"), "marker stored before purge");
    for (const t of ["Purge one", "Purge two", "Purge three"]) await trashDoc(p, t);
    const summary = p.locator(".fp-trash summary");
    await until(async () => (await summary.innerText()) === "Trash (3)", "trash count 3");
    await openTrash(p);
    eq(JSON.stringify((await trashTitles(p)).sort()), JSON.stringify(["Purge one", "Purge three", "Purge two"]), "trash list");

    // Delete forever: Cancel is focused (Enter cancels), then confirm.
    const item = p.locator(".fp-trash-list .fp-doc", { hasText: "Purge one" });
    eq(await item.locator(".fp-doc-forever").getAttribute("aria-label"), "Delete Purge one forever", "accessible name");
    await item.locator(".fp-doc-forever").focus();
    await p.keyboard.press("Enter");
    const dlg = p.locator(".fp-dialog", { hasText: "Delete forever?" });
    await dlg.waitFor();
    assert((await dlg.innerText()).includes("Permanently delete “Purge one”? This can't be undone and removes it from all linked devices."), `dialog text: ${await dlg.innerText()}`);
    eq(await p.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused");
    await shot(p, "18-delete-forever-confirm");
    await p.keyboard.press("Enter");
    await until(async () => (await dlg.count()) === 0, "dialog closed");
    eq(await summary.innerText(), "Trash (3)", "cancel keeps the doc");
    await item.locator(".fp-doc-forever").click();
    await dlg.locator("button:has-text('Delete forever')").click();
    await until(async () => (await summary.innerText()) === "Trash (2)", "trash count 2");
    assert(!(await trashTitles(p)).includes("Purge one"), "purged doc left the trash");
    eq(await p.evaluate(() => document.activeElement?.classList.contains("fp-doc-forever")), true, "focus stays in the trash list");

    // Empty trash.
    await p.click(".fp-trash-empty");
    const dlg2 = p.locator(".fp-dialog", { hasText: "Empty trash?" });
    await dlg2.waitFor();
    assert((await dlg2.innerText()).includes("Permanently delete 2 documents? This can't be undone and removes them from all linked devices."), `dialog text: ${await dlg2.innerText()}`);
    eq(await p.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused");
    await shot(p, "19-empty-trash-confirm");
    await dlg2.locator("button:has-text('Empty trash')").click();
    await until(() => p.locator(".fp-trash").evaluate((el) => (el as HTMLElement).hidden), "trash section gone");
    for (const t of ["Purge one", "Purge two", "Purge three"]) assert(!(await sidebarTitles(p)).includes(t), `${t} in doc list`);
    await until(async () => !/PURGE-(ONE|TWO|THREE)-MARKER/.test(await idbDump(p)), "local state deleted");

    await p.reload();
    await p.waitForSelector("#fp-editor .ProseMirror");
    await p.waitForTimeout(300);
    eq(await p.locator(".fp-trash").evaluate((el) => (el as HTMLElement).hidden), true, "trash still empty after reload");
    for (const t of ["Purge one", "Purge two", "Purge three"]) assert(!(await sidebarTitles(p)).includes(t), `${t} back after reload`);
    assert(!/PURGE-(ONE|TWO|THREE)-MARKER/.test(await idbDump(p)), "local state back after reload");
    // The palette only offers "Empty trash" while there is something in it.
    await p.keyboard.press(`${MOD}+Shift+K`);
    await p.locator(".fp-palette-input").fill("empty trash");
    eq(await p.locator(".fp-palette-item").filter({ hasText: "Empty trash" }).count(), 0, "no Empty trash command");
    await p.keyboard.press("Escape");
  });

  await scenario("nested notes: sub-notes, breadcrumbs, collapse/expand, Move to…, drag-and-drop, trash keeps sub-notes + Undo, reload", async () => {
    const exact = (t: string) => new RegExp(`^${t}$`); // titles here have no regex metacharacters
    /** The sidebar row (.fp-doc) of the doc titled `t`. */
    const row = (t: string) => p.locator(".fp-sb-list .fp-doc").filter({ has: p.locator(".fp-doc-title", { hasText: exact(t) }) });
    const idOf = async (t: string) => {
      const id = await row(t).getAttribute("data-id");
      assert(id, `id of ${t}`);
      return id;
    };
    const item = (id: string) => p.locator(`.fp-sb-list .fp-tree-item[data-tree-id="${id}"]`);
    const levelOf = (id: string) => item(id).getAttribute("aria-level");
    /** Title of the tree parent of doc `id` (null at top level). */
    const parentTitleOf = (id: string) =>
      item(id).evaluate(
        (li) => li.parentElement?.closest(".fp-tree-item")?.querySelector(":scope > .fp-doc .fp-doc-title")?.textContent ?? null,
      );
    /** Child `childId` sits directly in `parentId`'s .fp-tree-children group, at `level`. */
    const nestedIn = (parentId: string, childId: string, level: number) =>
      p
        .locator(`.fp-sb-list .fp-tree-item[data-tree-id="${parentId}"] > .fp-tree-children > .fp-tree-item[data-tree-id="${childId}"][aria-level="${level}"]`)
        .count()
        .then((n) => n === 1);
    async function newSubNote(parent: string, title: string, body: string): Promise<void> {
      const before = await p.locator(".fp-sb-list .fp-doc").count();
      await row(parent).hover();
      await row(parent).locator(".fp-doc-add").click();
      await until(async () => (await p.locator(".fp-sb-list .fp-doc").count()) === before + 1, `sub-note in ${parent}`);
      await until(async () => (await titleOf(p)) === "" && (await editorText(p)).trim() === "", "new sub-note opened");
      await p.click("#fp-title");
      await p.keyboard.type(title);
      await p.keyboard.press("Enter");
      await p.keyboard.type(body);
      await until(async () => (await row(title).count()) === 1, `${title} in sidebar`);
    }

    // Parent + child via the row's "+" button.
    await newDoc(p, "Projects", "projects body");
    const projectsId = await idOf("Projects");
    eq(await row("Projects").locator(".fp-doc-add").getAttribute("aria-label"), "New sub-note in Projects", "+ button label");
    await newSubNote("Projects", "Alpha", "alpha body");
    const alphaId = await idOf("Alpha");
    eq(await levelOf(projectsId), "1", "Projects at top level");
    await until(() => nestedIn(projectsId, alphaId, 2), "Alpha inside Projects' .fp-tree-children at aria-level 2");
    eq(await item(projectsId).getAttribute("aria-expanded"), "true", "Projects expanded");
    eq(await item(alphaId).getAttribute("aria-expanded"), null, "leaf has no aria-expanded");
    eq(await p.locator(".fp-sb-list ul[role=tree]").count(), 1, "one tree");
    eq(await item(projectsId).locator(":scope > .fp-tree-children").getAttribute("role"), "group", "children group role");

    // Breadcrumbs above a nested doc's title; clicking one opens that ancestor.
    const crumbs = p.locator("#fp-breadcrumbs");
    eq(await titleOf(p), "Alpha", "Alpha open");
    assert(await crumbs.isVisible(), "breadcrumbs visible for a nested doc");
    eq((await crumbs.locator(".fp-breadcrumb-btn").allInnerTexts()).join(" / "), "Projects", "breadcrumb path");
    await shot(p, "21-nested-breadcrumbs");
    await crumbs.locator(".fp-breadcrumb-btn", { hasText: "Projects" }).click();
    await until(async () => (await titleOf(p)) === "Projects", "breadcrumb opened Projects");
    await until(async () => !(await crumbs.isVisible()), "no breadcrumbs on a top-level doc");
    eq(await row("Projects").getAttribute("class").then((c) => c?.includes("fp-doc-active")), true, "Projects row active");

    // Collapse / expand.
    const toggle = row("Projects").locator(".fp-doc-toggle");
    eq(await toggle.getAttribute("aria-label"), "Collapse Projects", "toggle label (expanded)");
    await toggle.click();
    await until(async () => (await item(projectsId).getAttribute("aria-expanded")) === "false", "Projects collapsed");
    eq(await row("Alpha").count(), 0, "Alpha hidden while collapsed");
    eq(await item(projectsId).locator(".fp-tree-children").count(), 0, "no children group while collapsed");
    eq(await row("Projects").locator(".fp-doc-toggle").getAttribute("aria-label"), "Expand Projects", "toggle label (collapsed)");
    await row("Projects").locator(".fp-doc-toggle").click();
    await until(async () => (await item(projectsId).getAttribute("aria-expanded")) === "true", "Projects expanded again");
    await until(() => nestedIn(projectsId, alphaId, 2), "Alpha back inside Projects");

    // Move to… dialog: the doc itself is not a destination; Top level moves it out.
    await row("Alpha").locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Move to…")');
    const mv = p.locator(".fp-move-dialog");
    await mv.waitFor();
    eq(await p.evaluate(() => document.activeElement?.classList.contains("fp-move-search")), true, "filter field focused");
    const dests = await mv.locator(".fp-move-item .fp-move-title").allInnerTexts();
    eq(dests[0], "Top level", "Top level listed first");
    assert(dests.includes("Projects"), `Projects is a destination: ${JSON.stringify(dests)}`);
    assert(!dests.includes("Alpha"), `Alpha listed as its own destination: ${JSON.stringify(dests)}`);
    eq(await mv.locator(".fp-move-item-current .fp-move-title").innerText(), "Projects", "current parent marked");
    await shot(p, "22-move-dialog");
    await mv.locator(".fp-move-item", { has: p.locator(".fp-move-title", { hasText: exact("Top level") }) }).click();
    await until(async () => (await mv.count()) === 0, "move dialog closed");
    await until(async () => (await levelOf(alphaId)) === "1", "Alpha moved to aria-level 1");
    eq(await parentTitleOf(alphaId), null, "Alpha at top level");
    eq(await item(projectsId).getAttribute("aria-expanded"), null, "Projects is a leaf now");
    await until(async () => (await p.locator(".fp-toast", { hasText: "Moved “Alpha” to top level." }).count()) === 1, "move toast");

    // Drag Alpha back onto Projects.
    await row("Alpha").dragTo(row("Projects"));
    await until(() => nestedIn(projectsId, alphaId, 2), "Alpha dragged back inside Projects at aria-level 2");
    await until(async () => (await p.locator(".fp-toast", { hasText: "Moved “Alpha” into “Projects”." }).count()) === 1, "drop toast");
    eq(await p.locator(".fp-doc-dragging, .fp-doc-drop-target").count(), 0, "drag state cleared");

    // Grandchild.
    await newSubNote("Alpha", "Subtask", "subtask body");
    const subId = await idOf("Subtask");
    await until(() => nestedIn(alphaId, subId, 3), "Subtask inside Alpha at aria-level 3");
    eq((await crumbs.locator(".fp-breadcrumb-btn").allInnerTexts()).join(" / "), "Projects / Alpha", "grandchild breadcrumb path");

    // Trashing the parent keeps its sub-notes (promoted); Undo restores the nesting.
    await row("Projects").locator(".fp-doc-more").click();
    await p.click('.fp-menu-item:text("Move to trash")');
    const trashToast = p.locator(".fp-toast", { hasText: "Moved “Projects” to trash. Its sub-notes were kept." });
    await trashToast.waitFor();
    await until(async () => (await row("Projects").count()) === 0, "Projects left the list");
    await until(async () => (await levelOf(alphaId)) === "1", "Alpha promoted to aria-level 1");
    eq(await parentTitleOf(alphaId), null, "Alpha at top level");
    await until(() => nestedIn(alphaId, subId, 2), "Subtask still under Alpha at aria-level 2");
    assert(await row("Alpha").isVisible(), "Alpha visible");
    assert(await row("Subtask").isVisible(), "Subtask visible");
    await openTrash(p);
    eq(JSON.stringify(await trashTitles(p)), JSON.stringify(["Projects"]), "only Projects in the trash");
    await shot(p, "23-trash-keeps-subnotes");
    await trashToast.locator(".fp-toast-action", { hasText: "Undo" }).click();
    await until(async () => (await row("Projects").count()) === 1, "Projects restored");
    await until(async () => (await titleOf(p)) === "Projects", "Undo opens Projects");
    await until(() => nestedIn(projectsId, alphaId, 2), "Alpha nested under Projects again");
    await until(() => nestedIn(alphaId, subId, 3), "Subtask nested under Alpha again");
    eq(await levelOf(projectsId), "1", "Projects at top level");
    await until(() => p.locator(".fp-trash").evaluate((el) => (el as HTMLElement).hidden), "trash empty again");

    // Collapse Alpha (device-local state), then reload: hierarchy and collapse state persist.
    await row("Alpha").locator(".fp-doc-toggle").click();
    await until(async () => (await item(alphaId).getAttribute("aria-expanded")) === "false", "Alpha collapsed");
    await p.waitForTimeout(800); // debounced persistence
    await p.reload();
    await p.waitForSelector("#fp-editor .ProseMirror");
    await until(async () => (await titleOf(p)) === "Projects", "Projects still active after reload");
    await until(() => nestedIn(projectsId, alphaId, 2), "Alpha under Projects after reload");
    eq(await levelOf(projectsId), "1", "Projects at top level after reload");
    eq(await item(alphaId).getAttribute("aria-expanded"), "false", "Alpha still collapsed after reload");
    eq(await row("Subtask").count(), 0, "Subtask hidden under collapsed Alpha");
    await row("Alpha").locator(".fp-doc-toggle").click();
    await until(() => nestedIn(alphaId, subId, 3), "Subtask under Alpha after reload");
    // Opening a doc inside a collapsed branch expands its ancestors.
    await row("Projects").locator(".fp-doc-toggle").click();
    await until(async () => (await row("Subtask").count()) === 0, "Projects collapsed");
    await p.keyboard.press(`${MOD}+p`);
    await p.locator(".fp-palette-input").fill("Subtask");
    await p.keyboard.press("Enter");
    await until(async () => (await titleOf(p)) === "Subtask", "palette opened Subtask");
    await until(() => nestedIn(alphaId, subId, 3), "ancestors expanded for the open doc");
    eq((await editorText(p)).trim(), "subtask body", "Subtask content after reload");
  });

  await scenario("auto punctuation: off by default, Settings toggle, skips code blocks, persists across reload", async () => {
    const RAW = `"hello" it's a--b a---b ... ->`;
    const toggle = p.locator("#fp-auto-punctuation");
    const ed = editor(p);
    await newDoc(p, "Punct", RAW);
    await until(async () => (await editorText(p)).trim() === RAW, "raw ASCII while auto punctuation is off");

    await openSyncSettings(p);
    eq(await toggle.isChecked(), false, "auto punctuation unchecked by default");
    await toggle.check();
    await p.keyboard.press("Escape");
    await until(async () => (await p.locator(".fp-settings").count()) === 0, "Settings closed");

    await ed.locator("p").last().click();
    await p.keyboard.press("End");
    await p.keyboard.press("Enter");
    await p.keyboard.type(`"hello" it's 10--20 wait---really wait... a->b (c)`);
    await until(async () => (await editorText(p)).includes("©"), "typed line converted");
    const text = await editorText(p);
    for (const frag of ["“hello”", "it’s", "10–20", "wait—really", "wait…", "a→b", "©"])
      assert(text.includes(frag), `editor lacks ${JSON.stringify(frag)}:\n${text}`);
    assert(text.includes(RAW), `earlier raw line rewritten:\n${text}`);

    await p.keyboard.press("Enter");
    await p.keyboard.type("```js ");
    await until(async () => (await ed.locator("pre.fp-code-block").count()) === 1, "code block created");
    const CODE = `"raw" a--b a---b -> !=`;
    await p.keyboard.type(CODE);
    await until(async () => (await ed.locator("pre.fp-code-block").innerText()).trim() === CODE, "code block stays raw ASCII");

    await p.waitForTimeout(800); // debounced persistence
    await p.reload();
    await p.waitForSelector("#fp-editor .ProseMirror");
    await openSyncSettings(p);
    await until(() => toggle.isChecked(), "auto punctuation still on after reload");
    await toggle.uncheck();
    await until(async () => !(await toggle.isChecked()), "auto punctuation turned off");
    await p.keyboard.press("Escape");
    await until(async () => (await p.locator(".fp-settings").count()) === 0, "Settings closed");
  });

  await scenario("phase 1 never contacted the sync relay", async () => {
    assertNoSync(ctx, "phase 1");
  });

  await ctx.close();
}

/* ================================================================== Phase 2 */

/** Settings → Sync → Link a device… → Show link; returns the device link. Turns sync on. */
async function pairingUrl(p: Page): Promise<string> {
  await openSyncSettings(p);
  fingerprintA = await p.locator(".fp-settings .fp-vault-fp .fp-fingerprint").innerText();
  assert(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(fingerprintA), `fingerprint ${fingerprintA}`);
  await p.click(".fp-settings button:has-text('Link a device…')");
  const dlg = p.locator(".fp-linkdev-dialog");
  await dlg.waitFor();
  await dlg.locator("button:has-text('Show link')").click();
  assert((await dlg.locator(".fp-warning").innerText()).includes("Keep this link private"), "link warning");
  const svg = dlg.locator(".fp-qr-box svg.fp-qr");
  await svg.waitFor();
  const box = await svg.boundingBox();
  assert(box && box.width > 100 && box.height > 100, `QR too small: ${JSON.stringify(box)}`);
  assert(((await svg.locator("path").getAttribute("d")) ?? "").length > 500, "QR path");
  const url = await dlg.locator(".fp-pair-url[readonly]").inputValue();
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  return url;
}

let fingerprintA = "";

async function waitSynced(...pages: Page[]): Promise<void> {
  for (const p of pages) await until(async () => (await syncOf(p)) === "synced", "status synced", 20_000);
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
    assert((await dlg.innerText()).includes("Only continue if you created this link."), "warning text");
    eq(await dlg.locator(".fp-fingerprint").innerText(), fingerprintA, "fingerprint matches device A");
    eq(await b.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused by default");
    eq(await dlg.locator(".fp-btn-primary").count(), 0, "no primary (pre-selected) action");
    eq(await dlg.locator("button:has-text('Merge')").count(), 0, "no merge choice on an empty device");
    await shot(b, "12a-pair-prompt-empty");
    assertNoSync(B, "device B before confirming the link");
    await dlg.locator("button:has-text('Link device')").click();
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
    eq(await c.locator(".fp-settings button:has-text('Switch back')").count(), 0, "no switch-back to a never-synced vault");
    assert(await c.locator(".fp-settings button:has-text('Stop syncing')").isVisible(), "C syncs after Merge");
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
    await until(async () => (await syncOf(a)) === "offline" && (await syncOf(b)) === "offline", "both offline");
    eq(await syncErrorToast(a).count(), 0, "no sync-error toast during the offline grace period");
    await editor(a).click();
    await a.keyboard.press(`${MOD}+Home`);
    await a.keyboard.type("A-OFFLINE-START ");
    await editor(b).click();
    await b.keyboard.press(`${MOD}+End`);
    await b.keyboard.type(" B-OFFLINE-END");
    await newDoc(a, "Offline from A", "made by A");
    await newDoc(b, "Offline from B", "made by B");
    await a.waitForTimeout(800);
    // Sync is on and failing: after the 3 s grace period a persistent warning with a Settings action appears.
    for (const [pg, name] of [[a, "A"], [b, "B"]] as const) {
      const t = pg.locator('#fp-toasts [data-toast-id="sync-error"][data-persistent="true"]');
      await until(() => t.isVisible(), `persistent sync-error toast on ${name}`, 10_000);
      assert((await t.innerText()).includes("changes are saved locally"), `toast text on ${name}: ${await t.innerText()}`);
      eq(await t.locator(".fp-toast-action").innerText(), "Settings", `Settings action on ${name}`);
      eq(await t.getAttribute("role"), "alert", `toast role on ${name}`);
    }
    await shot(a, "20-sync-error-toast");
    // Still there well past the normal auto-dismiss time of a transient toast.
    await a.waitForTimeout(4500);
    eq(await syncErrorToast(a).count(), 1, "persistent toast stays");
    await setOffline(A, false);
    await setOffline(B, false);
    await waitSynced(a, b);
    // Recovering dismisses it automatically.
    for (const pg of [a, b]) await until(async () => (await syncErrorToast(pg).count()) === 0, "sync-error toast dismissed after recovery");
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

  await scenario("Stop syncing on B: no traffic, A's edits don't arrive (also after reload); Turn sync on catches up", async () => {
    await waitSynced(a, b);
    await openSyncSettings(b);
    await b.click(".fp-settings button:has-text('Stop syncing')");
    const confirm = b.locator(".fp-dialog:not(.fp-settings)", { hasText: "Stop syncing?" });
    await confirm.waitFor();
    assert((await confirm.innerText()).includes("won't sync with your other devices"), "confirm explains the consequence");
    await confirm.locator("button:has-text('Stop syncing')").click();
    await until(async () => (await syncOf(b)) === "local", "B local-only");
    const sec = b.locator(".fp-settings-section", { hasText: "Sync & devices" });
    await sec.locator("button:has-text('Turn sync on')").waitFor();
    assert((await sec.innerText()).includes("Off — documents stay on this device"), "settings shows sync off");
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
    await b.click(".fp-settings button:has-text('Turn sync on')");
    await b.locator(".fp-settings button:has-text('Stop syncing')").waitFor();
    await b.keyboard.press("Escape");
    await waitSynced(a, b);
    await openDocByTitle(b, "Shared alpha v2");
    await until(async () => (await editorText(b)).includes("AFTER-STOP-A"), "B caught up with A", 15_000);
    await until(async () => (await editorText(a)).includes("AFTER-STOP-B"), "A got B's edit", 15_000);
    await until(async () => (await editorText(a)) === (await editorText(b)), "same text", 15_000);
  });

  await scenario("Delete forever on A removes the doc from B (trash + list) and its rows from the relay", async () => {
    await waitSynced(a, b);
    await newDoc(a, "Doomed shared", "DOOMED-MARKER");
    const docId = await a.locator(".fp-sb-list .fp-doc", { hasText: "Doomed shared" }).getAttribute("data-id");
    assert(docId, "doc id");
    await until(async () => (await sidebarTitles(b)).includes("Doomed shared"), "B got the doc", 15_000);
    await waitSynced(a, b);
    await until(() => relayRows(docId) > 0, "relay stores the doc's rows");
    await trashDoc(a, "Doomed shared");
    await until(async () => (await trashTitles(b)).includes("Doomed shared"), "in B's trash", 15_000);
    await deleteForever(a, "Doomed shared");
    await until(async () => !(await trashTitles(b)).includes("Doomed shared") && !(await sidebarTitles(b)).includes("Doomed shared"), "gone from B", 15_000);
    await waitSynced(a, b);
    await until(() => relayRows(docId) === 0, "relay rows deleted", 15_000);
    await until(async () => !(await idbDump(b)).includes("DOOMED-MARKER"), "B's local state deleted");
    assert(!(await idbDump(a)).includes("DOOMED-MARKER"), "A's local state deleted");
    await b.reload();
    await b.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    await waitSynced(b);
    assert(!(await trashTitles(b)).includes("Doomed shared") && !(await sidebarTitles(b)).includes("Doomed shared"), "back on B after reload");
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

  const shareBtn = p.locator("#fp-share-btn");
  const published = () => shareBtn.getAttribute("data-published");

  /** Opens the Publish dialog for "Pub doc" through the top-right Share button. */
  async function openShare(): Promise<void> {
    await openDocByTitle(p, "Pub doc");
    await shareBtn.click();
    await p.waitForSelector(".fp-publish-dialog");
    eq(await p.locator(".fp-publish-dialog .fp-publish-doc strong").innerText(), "Pub doc", "publish dialog is for the active doc");
  }
  async function publish(kind: "public" | "private"): Promise<string> {
    await openShare();
    await p.check(`.fp-publish-dialog input[value=${kind}]`);
    await p.click(`.fp-publish-dialog button:has-text("${kind === "public" ? "Publish public page" : "Create private link"}")`);
    const input = p.locator(".fp-publish-dialog .fp-pair-url");
    await input.waitFor({ timeout: 10_000 });
    const url = await input.inputValue();
    await shot(p, `13-publish-${kind}`);
    // The Share button marks the published doc (public page vs private link).
    await until(async () => (await published()) === kind, `Share button data-published=${kind}`);
    eq(
      await shareBtn.getAttribute("aria-label"),
      kind === "public" ? "Shared as public page — manage sharing" : "Shared via private link — manage sharing",
      "Share button label",
    );
    return url;
  }
  async function unpublish(): Promise<void> {
    await p.click('.fp-publish-dialog button:has-text("Unpublish")');
    await p.click('.fp-dialog:not(.fp-publish-dialog) button:has-text("Unpublish")');
    await until(async () => (await p.locator(".fp-publish-dialog .fp-pair-url").count()) === 0, "unpublished");
    await p.keyboard.press("Escape");
    await until(async () => (await published()) === null, "Share button data-published removed");
    eq(await shareBtn.getAttribute("aria-label"), "Share document", "Share button label after unpublish");
  }

  await scenario("top-right Share button opens Publish for the active doc; unpublished docs aren't marked", async () => {
    assert(await shareBtn.isVisible(), "Share button visible");
    eq(await published(), null, "not published yet");
    // Opens the dialog for whichever doc is active, not a fixed one.
    await openDocByTitle(p, "Welcome to Foxpad");
    await shareBtn.click();
    const dlg = p.locator(".fp-publish-dialog");
    await dlg.waitFor();
    eq(await dlg.locator(".fp-publish-doc strong").innerText(), "Welcome to Foxpad", "dialog for Welcome");
    await p.keyboard.press("Escape");
    await until(async () => (await dlg.count()) === 0, "dialog closed");
    await openShare();
    eq(await p.locator(".fp-publish-dialog .fp-pair-url").count(), 0, "no link before publishing");
    await p.keyboard.press("Escape");
    await until(async () => (await dlg.count()) === 0, "dialog closed");
  });

  await scenario("public publish (via Share button) → /p/:slug renders with strict CSP; Share marked public; unpublish → 404", async () => {
    const url = await publish("public");
    // The mark follows the active doc: another (unpublished) doc clears it, coming back restores it.
    await p.keyboard.press("Escape");
    await openDocByTitle(p, "Welcome to Foxpad");
    eq(await published(), null, "unpublished doc not marked");
    await openShare();
    eq(await published(), "public", "marked again on the published doc");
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

  await scenario("private link (via Share button) → /s/:slug#key decrypts; Share marked private; without key shows message; unpublish → gone", async () => {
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
    const dlg = p.locator(".fp-dialog", { hasText: "Unpublish document?" });
    await dlg.waitFor();
    eq(await p.evaluate(() => document.activeElement?.textContent), "Unpublish", "Unpublish focused by default");
    await dlg.locator("button:has-text('Unpublish')").click();
    await until(async () => !(await sidebarTitles(p)).includes("Trash pub"), "trashed");
    await until(async () => (await fetch(url, { cache: "no-store" })).status === 404, "unpublished after trash", 10_000);
  });

  await scenario("Settings → Export all (.zip) downloads a valid zip", async () => {
    await p.locator(".fp-sb-head [aria-label=Settings]").click();
    const [dl] = await Promise.all([p.waitForEvent("download"), p.click(".fp-settings button:has-text('Export all (.zip)')")]);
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
    await until(async () => (await syncOf(t1)) === "synced", "leader synced", 20_000);
    await until(async () => (await syncOf(t2)) === "synced", "follower shows the leader's sync status", 20_000);
    assert(traffic(t1).sockets > 0, "leader tab opened the sync connection");
    eq(traffic(t2).sockets, 0, "follower tab opened no sync connection");
    eq(await role(t1), "leader", "t1 still leads");
    // The follower's Settings reflect it too.
    await openSyncSettings(t2);
    await t2.locator(".fp-settings button:has-text('Stop syncing')").waitFor();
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

  await scenario("Delete forever in the follower tab: the leader persists it, both tabs drop it, gone after reload", async () => {
    const leader = (await role(t1)) === "leader" ? t1 : t2;
    const follower = leader === t1 ? t2 : t1;
    await newDoc(leader, "Tab purge", "TAB-PURGE-MARKER");
    await until(async () => (await sidebarTitles(follower)).includes("Tab purge"), "follower sees the doc");
    await trashDoc(leader, "Tab purge");
    await until(async () => (await trashTitles(follower)).includes("Tab purge"), "follower sees it in the trash");
    await deleteForever(follower, "Tab purge");
    await until(async () => !(await trashTitles(leader)).includes("Tab purge"), "leader dropped it");
    await until(async () => !(await idbDump(leader)).includes("TAB-PURGE-MARKER"), "leader deleted the stored state");
    await until(async () => (await syncOf(leader)) === "synced", "relay purge done", 20_000);
    await follower.reload();
    await follower.waitForSelector("#fp-editor .ProseMirror", { timeout: 15_000 });
    assert(!(await trashTitles(follower)).includes("Tab purge") && !(await sidebarTitles(follower)).includes("Tab purge"), "back after reload");
  });

  await scenario("close the leader tab: the other tab takes over, keeps editing, syncs to another device and persists", async () => {
    const leader = (await role(t1)) === "leader" ? t1 : t2;
    const other = leader === t1 ? t2 : t1;
    await leader.close();
    await until(async () => (await role(other)) === "leader", "remaining tab promoted");
    await newDoc(other, "After leader closed", "still syncing");
    await until(async () => (await syncOf(other)) === "synced", "synced after promotion", 20_000);
    const url = await pairingUrl(other);
    const D = await newContext();
    const d = await D.newPage();
    await d.goto(url);
    await d.locator(".fp-pair-dialog button:has-text('Link device')").click();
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

/* ================================================================== Link from inside the app */
// Pairing started on the new device (an installed iPhone app can't open device links): Paste link, Scan QR code
// with Chrome's fake camera fed a .y4m of device A's QR code, and the camera-denied fallback.

/** Writes a one-frame 640x480 I420 .y4m with `text` as a QR code (Chrome loops it as a fake camera). */
async function qrY4m(text: string, file: string): Promise<void> {
  const { encode } = await import("uqr");
  const qr = encode(text, { ecc: "M", border: 4 });
  const W = 640, H = 480;
  const scale = Math.floor(400 / qr.size);
  const ox = Math.floor((W - qr.size * scale) / 2), oy = Math.floor((H - qr.size * scale) / 2);
  const y = Buffer.alloc(W * H, 120); // grey "desk" around the code
  for (let r = 0; r < qr.size * scale; r++)
    for (let c = 0; c < qr.size * scale; c++)
      y[(oy + r) * W + ox + c] = qr.data[Math.floor(r / scale)][Math.floor(c / scale)] ? 16 : 235;
  const chroma = Buffer.alloc((W / 2) * (H / 2) * 2, 128);
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F15:1 Ip A1:1 C420jpeg\nFRAME\n`), y, chroma]));
}

async function runPalette(p: Page, query: string): Promise<void> {
  await p.keyboard.press(`${MOD}+Shift+K`);
  await p.locator(".fp-palette-input").fill(query);
  await p.keyboard.press("Enter");
}

const linkHint = (p: Page) => p.locator("#fp-link-hint");

async function phaseLink(): Promise<void> {
  console.log("\nPhase 5 — link a device from inside the app (paste link, scan QR code)");
  const A = await newContext();
  const B = await newContext();
  let a!: Page;
  let url = "";
  let camBrowser: Browser | null = null;

  await scenario("device A: docs + device link; Settings stays tidy and unified Link dialog shows iPhone note", async () => {
    a = await openApp(A);
    await until(() => linkHint(a).isVisible(), "first-run 'Link it' hint on a fresh device");
    await newDoc(a, "Linked alpha", "LINK-MARKER-ALPHA");
    await newDoc(a, "Linked beta", "LINK-MARKER-BETA");
    await until(async () => !(await linkHint(a).isVisible()), "hint hidden once the device has its own docs");
    url = await pairingUrl(a);
    await waitSynced(a);
    // Settings Sync & devices has only Link a device… and Stop syncing; Show link lives in the unified dialog.
    await openSyncSettings(a);
    const sec = a.locator(".fp-settings-section", { hasText: "Sync & devices" });
    assert(await sec.locator("button:has-text('Link a device…')").isVisible(), "Link a device button");
    assert(await sec.locator("button:has-text('Stop syncing')").isVisible(), "Stop syncing button");
    eq(await sec.locator("button:has-text('Show link')").count(), 0, "no inline Show link in Settings");
    await sec.locator("button:has-text('Link a device…')").click();
    const dlg = a.locator(".fp-linkdev-dialog");
    await dlg.waitFor();
    await dlg.locator("button:has-text('Show link')").click();
    assert((await dlg.locator(".fp-ios-note").innerText()).includes("iPhone Home Screen app"), "iPhone note");
    await shot(a, "49-link-dialog-share");
    await a.keyboard.press("Escape");
    await a.keyboard.press("Escape");
  });

  await scenario("Paste link with the current vault's own link: 'already linked', nothing changes", async () => {
    await runPalette(a, "link this device");
    const dlg = a.locator(".fp-linkdev-dialog");
    await dlg.waitFor();
    await dlg.locator(".fp-paste-input").fill(url);
    await dlg.locator("button:has-text('Continue')").click();
    await until(async () => (await dlg.locator("[role=alert]").innerText()).includes("Already linked to this vault"), "already-linked message");
    await a.keyboard.press("Escape");
    eq(await a.locator(".fp-pair-dialog").count(), 0, "no pairing prompt");
  });

  await scenario("device B: Settings → Link a device… → Scan or paste (garbage → inline error; Paste button) → confirm → B converges", async () => {
    const b = await openApp(B);
    await until(() => linkHint(b).isVisible(), "first-run hint on B");
    await openSyncSettings(b);
    const sec = b.locator(".fp-settings-section", { hasText: "Sync & devices" });
    await sec.locator("button:has-text('Link a device…')").click();
    const dlg = b.locator(".fp-linkdev-dialog");
    await dlg.waitFor();
    await dlg.locator("[role=tab]", { hasText: "Scan or paste" }).click();
    await b.locator(".fp-paste-input").fill("definitely not a link");
    await b.keyboard.press("Enter");
    await until(async () => (await dlg.locator("[role=alert]").innerText()).includes("Not a Foxpad device link"), "garbage rejected");
    eq(await b.locator(".fp-paste-input").getAttribute("aria-invalid"), "true", "aria-invalid");
    await b.locator(".fp-paste-input").fill(url.replace(/.{6}$/, ""));
    await b.keyboard.press("Enter");
    await until(async () => (await dlg.locator("[role=alert]").innerText()).includes("incomplete or damaged"), "truncated key rejected");
    // The Paste button reads the clipboard.
    await b.evaluate((u) => navigator.clipboard.writeText(`  ${u}\n`), url);
    await dlg.locator(".fp-paste-form button:has-text('Paste')").click();
    await until(async () => (await b.locator(".fp-paste-input").inputValue()) === url, "pasted from clipboard");
    assertNoSync(B, "device B before confirming");
    await dlg.locator("button:has-text('Continue')").click();
    const pair = b.locator(".fp-pair-dialog");
    await pair.waitFor({ timeout: 10_000 });
    eq(await pair.locator(".fp-fingerprint").innerText(), fingerprintA, "fingerprint matches A");
    eq(await b.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused");
    assert((await pair.innerText()).includes("Only continue if you created this link."), "warning");
    await shot(b, "50-paste-link-confirm");
    await Promise.all([b.waitForEvent("load", { timeout: 15_000 }), pair.locator("button:has-text('Link device')").click()]);
    await b.waitForSelector("#fp-editor .ProseMirror, #fp-empty:not([hidden])", { timeout: 15_000 });
    await until(async () => (await docSet(b)) === (await docSet(a)), "B has A's docs", 20_000);
    await waitSynced(a, b);
    eq(await linkHint(b).isVisible(), false, "hint hidden after linking");
    await openDocByTitle(b, "Linked beta");
    eq((await editorText(b)).trim(), "LINK-MARKER-BETA", "content on B");
  });

  await scenario("device C (fake camera showing A's QR): hint → Link it → Scan QR code → confirm → C converges", async () => {
    const y4m = join(work, "pair-qr.y4m");
    await qrY4m(url, y4m);
    camBrowser = await chromium.launch({
      executablePath: CHROME,
      headless: !process.env.HEADFUL,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${y4m}`],
    });
    const C = await camBrowser.newContext();
    await C.grantPermissions(["camera"], { origin: BASE });
    C.on("page", watchPage);
    const c = await C.newPage();
    const chunks: string[] = [];
    c.on("request", (r) => /\/assets\/(qr-scan|decode)-/.test(r.url()) && chunks.push(r.url()));
    await openApp(C);
    eq(chunks.length, 0, "scanner chunks not loaded at startup");
    await until(() => linkHint(c).isVisible(), "first-run hint on C");
    await linkHint(c).locator("button").click();
    const dlg = c.locator(".fp-linkdev-dialog");
    await dlg.waitFor();
    await dlg.locator("button:has-text('Scan QR code')").click();
    await dlg.locator("video").waitFor();
    eq(await dlg.locator("video").getAttribute("playsinline"), "", "video is playsinline");
    const pair = c.locator(".fp-pair-dialog");
    await pair.waitFor({ timeout: 15_000 });
    eq(await c.locator(".fp-linkdev-dialog").count(), 0, "link dialog closed after scan");
    // Linux Chrome has no BarcodeDetector: this exercised the lazily loaded JS decoder (the iOS Safari path).
    if (!(await c.evaluate(() => "BarcodeDetector" in window))) assert(chunks.some((u) => u.includes("/decode-")), "decoder chunk loaded on demand");
    // The camera was released when the scanner closed.
    eq(await c.evaluate(() => [...document.querySelectorAll("video")].filter((v) => v.srcObject).length), 0, "no live video");
    eq(await pair.locator(".fp-fingerprint").innerText(), fingerprintA, "fingerprint matches A");
    eq(await c.evaluate(() => document.activeElement?.textContent), "Cancel", "Cancel focused");
    await shot(c, "51-scan-confirm");
    await Promise.all([c.waitForEvent("load", { timeout: 15_000 }), pair.locator("button:has-text('Link device')").click()]);
    await c.waitForSelector("#fp-editor .ProseMirror, #fp-empty:not([hidden])", { timeout: 15_000 });
    await until(async () => (await docSet(c)) === (await docSet(a)), "C has A's docs", 20_000);
    await waitSynced(c);
    await C.close();
  });

  await scenario("camera denied: clear message, Try again button, and paste field right below focused", async () => {
    const D = await newContext();
    await D.addInitScript(() => {
      Object.defineProperty(navigator.mediaDevices ?? {}, "getUserMedia", {
        configurable: true,
        value: () => Promise.reject(new DOMException("Permission denied", "NotAllowedError")),
      });
    });
    const d = await openApp(D);
    await runPalette(d, "link this device");
    const dlg = d.locator(".fp-linkdev-dialog");
    await dlg.waitFor();
    await dlg.locator("button:has-text('Scan QR code')").click();
    await until(async () => (await dlg.locator(".fp-scan-msg").innerText()).includes("Camera access is blocked"), "denied message");
    eq(await dlg.locator(".fp-scan-frame").isVisible(), false, "no camera preview");
    assert(await dlg.locator("button:has-text('Try again')").isVisible(), "Try again button shown");
    eq(await d.evaluate(() => document.activeElement?.classList.contains("fp-paste-input")), true, "link field focused");
    await shot(d, "52-link-dialog-join-denied");
    await d.keyboard.press("Escape");
    assertNoSync(D, "device D");
    await D.close();
  });

  await (camBrowser as Browser | null)?.close().catch(() => {});
  await A.close();
  await B.close();
}

/* ------------------------------------------------------------------ main */

const phases: Record<string, () => Promise<void>> = { phase1, phase2, phase3, phase4, phase5: phaseLink };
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
