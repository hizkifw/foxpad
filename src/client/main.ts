/**
 * Foxpad app shell bootstrap: storage + keys + sync, editor/toolbar/sidebar/palette wiring, theme, shortcuts.
 */
import "./styles/editor.css";
import "./styles/main.css";
import "./styles/print.css";

import type * as Y from "yjs";
import { fromBase64Url, toBase64Url } from "../shared/base64";
import { syncPath } from "../shared/protocol";
import type { FontChoice, SyncStatus, SyncStatusSource, Theme } from "./app-context";
import type { VaultKeys } from "./crypto/e2ee";
import { createEditor, preloadVim, type EditorHandle, type VimMode, type VimPluginState } from "./editor/core";
import { createToolbar } from "./editor/toolbar";
import { countDoc, formatWordCount } from "./editor/word-count";
import { installMarkdownDrop, pickMarkdownFiles } from "./io/markdown-files";
import { FoxpadDB, hasSyncedBefore, syncEnabledOf, type MetaRecord } from "./storage/idb";
import { Vault, type DocMeta, type TabLink, type VaultWire } from "./storage/vault";
import type { SyncClient } from "./sync/client";
import { LOCK_NAME, announceVaultChanged, tabChannel, type TabMessage, type VaultChange } from "./tabs";
import { ancestorIds } from "./ui/doc-tree";
import type { PaletteHandle } from "./ui/palette";
import { DocTextCache, MOD, createToaster, h, isMac, type Shell } from "./ui/shell";
import { createSidebar } from "./ui/sidebar";
import { attachOverlayScrollbar } from "./ui/overlay-scrollbar";
import { createStatusBar } from "./ui/status-bar";
import { installSyncErrorToast } from "./ui/sync-toast";
import { createUpdateManager, setVersionReporter } from "./updates";

const APP_BUILD = typeof __FP_APP_BUILD__ === "string" ? __FP_APP_BUILD__ : "dev";

const UNTITLED = "Untitled";
/** Settings / pairing / publishing / zip / QR / markdown / dialogs are loaded on demand to keep startup fast. */
const loadSettings = () => import("./ui/settings");
const loadMarkdownIO = () => import("./io/markdown-io");
const MOBILE = "(max-width: 759px)";
const THEME_COLORS = { light: "#ffffff", dark: "#1c1b1a" };
/** sessionStorage key: a device link pasted into an open tab survives exactly one reload. */
const PAIR_STASH = "foxpad:pair";
/** localStorage keys mirrored from IDB for instant first-paint theme/font and boot prefetch. */
const ACTIVE_DOC_CACHE = "foxpad:active-doc";
const THEME_CACHE = "foxpad:theme";
const FONT_CACHE = "foxpad:font";
/** How long a new tab waits for the vault lock before booting as a follower (covers the reload hand-over). */
const LOCK_WAIT_MS = 400;

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode / quota */
  }
}

function generateRawVaultKey(): Uint8Array {
  const out = new Uint8Array(32);
  crypto.getRandomValues(out);
  return out;
}

/* ---------------- device link capture (synchronous, before anything else) ---------------- */

function takeSession(key: string): string | null {
  try {
    const v = sessionStorage.getItem(key);
    if (v !== null) sessionStorage.removeItem(key);
    return v;
  } catch {
    return null;
  }
}

/** Reads a `#pair=` fragment and strips it from the address bar immediately, so the vault key doesn't linger. */
function capturePairHash(): string | null {
  let hash = takeSession(PAIR_STASH);
  if (/^#pair=/.test(location.hash)) {
    hash = location.hash;
    history.replaceState(null, "", location.pathname + location.search);
  }
  return hash;
}

const pairHash = capturePairHash();

// A device link pasted into an already-open Foxpad tab is only a same-document hash change: strip it, keep it for
// one boot and reload so the boot-time pairing flow runs.
addEventListener("hashchange", () => {
  if (!/^#pair=/.test(location.hash)) return;
  const hash = location.hash;
  history.replaceState(null, "", location.pathname + location.search);
  try {
    sessionStorage.setItem(PAIR_STASH, hash);
  } catch {
    /* private mode without storage: the link is lost; the user can open it again */
  }
  location.reload();
});


function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

/* ---------------- service worker ---------------- */

interface SwHandle {
  check(): Promise<void>;
  onReady(cb: () => void): void;
}

function registerServiceWorker(): SwHandle {
  let ready = false;
  let readyCb: (() => void) | null = null;
  let regPromise: Promise<ServiceWorkerRegistration | null> = Promise.resolve(null);

  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController) return;
      ready = true;
      readyCb?.();
    });
    const doRegister = () =>
      navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .catch((err) => {
          console.warn("SW registration failed", err);
          return null;
        });
    regPromise =
      document.readyState === "complete"
        ? doRegister()
        : new Promise<ServiceWorkerRegistration | null>((resolve) => {
            addEventListener("load", () => resolve(doRegister()), { once: true });
          });
  }

  return {
    async check() {
      const reg = await regPromise;
      await reg?.update();
    },
    onReady(cb) {
      readyCb = cb;
      if (ready) cb();
    },
  };
}

/* ---------------- appearance ---------------- */

const root = document.documentElement;
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
let currentTheme: Theme = "system";
let themeNudgeRaf = 0;

function isStandalonePwa(): boolean {
  return matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** Replaces `<meta name="theme-color">` with a fresh element so iOS WebKit reliably fires themeColorDidChange. */
function setThemeColorMeta(color: string): void {
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.remove();
  const m = document.createElement("meta");
  m.name = "theme-color";
  m.content = color;
  document.head.appendChild(m);
}

function isDarkTheme(t: Theme): boolean {
  return t === "dark" || (t === "system" && darkScheme.matches);
}

/**
 * Forces iOS standalone PWAs to repaint the native status bar without waiting for a scroll gesture.
 * WebKit short-circuits `didChangeThemeColor` when the new color equals its cached value, so we step through a
 * 1/255th channel delta and settle on the exact theme color on the next animation frame.
 */
function syncStatusBar(t: Theme, nudge = false): void {
  cancelAnimationFrame(themeNudgeRaf);
  const dark = isDarkTheme(t);
  const exact = dark ? THEME_COLORS.dark : THEME_COLORS.light;
  if (!nudge) {
    setThemeColorMeta(exact);
    return;
  }
  setThemeColorMeta(dark ? "#1c1b1b" : "#fffffe");
  themeNudgeRaf = requestAnimationFrame(() => {
    setThemeColorMeta(exact);
  });
}

darkScheme.addEventListener("change", () => {
  if (currentTheme === "system") syncStatusBar("system", isStandalonePwa());
});

if (isStandalonePwa()) {
  addEventListener("pageshow", () => syncStatusBar(currentTheme, true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncStatusBar(currentTheme, true);
  });
}

function applyTheme(t: Theme): void {
  currentTheme = t;
  if (t === "system") delete root.dataset.theme;
  else root.dataset.theme = t;
  writeLocal(THEME_CACHE, t === "system" ? null : t);
  syncStatusBar(t, isStandalonePwa());
}

function applyFont(f: FontChoice): void {
  root.dataset.font = f;
  writeLocal(FONT_CACHE, f);
}

/* ---------------- tabs: one leader, any number of followers ---------------- */

/** Sync status as shown by the UI: the leader's SyncClient, relayed to followers. */
class StatusHub implements SyncStatusSource {
  private _status: SyncStatus = "local";
  private readonly listeners = new Set<(s: SyncStatus) => void>();
  get status(): SyncStatus {
    return this._status;
  }
  onStatus(cb: (s: SyncStatus) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  set(s: SyncStatus): void {
    if (s === this._status) return;
    this._status = s;
    for (const cb of [...this.listeners]) cb(s);
  }
}

type Role = "solo" | "leader" | "follower";

/**
 * Every tab queues for the vault Web Lock and keeps waiting. The holder is the leader: the only tab that writes to
 * IndexedDB and runs sync. Other tabs are fully usable followers (see Vault). When the leader goes away the lock
 * passes to the next queued tab, which promotes itself. Without Web Locks/BroadcastChannel: single-tab mode.
 */
async function electLeader(): Promise<{ role: Role; becameLeader: Promise<void> }> {
  if (typeof navigator === "undefined" || !navigator.locks || !tabChannel()) {
    return { role: "solo", becameLeader: Promise.resolve() };
  }
  let granted!: () => void;
  const becameLeader = new Promise<void>((r) => (granted = r));
  navigator.locks
    .request(LOCK_NAME, () => {
      granted();
      return new Promise<void>(() => {}); // held for the tab's lifetime
    })
    .catch((err) => console.warn("[foxpad] vault lock request failed", err));
  // A short wait covers a reload (the previous page releases the lock while unloading).
  const now = await Promise.race([becameLeader.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), LOCK_WAIT_MS))]);
  return { role: now ? "leader" : "follower", becameLeader };
}

function vaultTabLink(channel: BroadcastChannel): TabLink {
  const VAULT_MSGS = new Set(["upd", "need", "state", "leader"]);
  return {
    post: (msg) => channel.postMessage(msg),
    subscribe(cb) {
      const h = (e: MessageEvent<TabMessage>) => {
        if (e.data && VAULT_MSGS.has(e.data.t)) cb(e.data as VaultWire);
      };
      channel.addEventListener("message", h);
      return () => channel.removeEventListener("message", h);
    },
  };
}

async function start(): Promise<void> {
  const toast = createToaster($("fp-toasts"));
  const sw = registerServiceWorker();
  const channel = tabChannel();
  // A vault-key change (pairing, replace, switch back) was done by the leader: every tab starts over.
  channel?.addEventListener("message", (e: MessageEvent<TabMessage>) => {
    if (e.data?.t === "vault-changed") location.reload();
  });
  const [{ role, becameLeader }, db] = await Promise.all([electLeader(), FoxpadDB.open()]);
  await boot(toast, sw, pairHash, role, becameLeader, db);
}

/* ---------------- boot ---------------- */

async function boot(
  toast: ReturnType<typeof createToaster>,
  sw: SwHandle,
  pairHash: string | null,
  initialRole: Role,
  becameLeader: Promise<void>,
  db: FoxpadDB,
): Promise<void> {
  let role = initialRole;
  root.dataset.tabRole = role; // informational (tests, debugging)
  const channel = role === "solo" ? null : tabChannel();

  const hintActiveDocId = readLocal(ACTIVE_DOC_CACHE) ?? undefined;
  const snap = await db.readBootSnapshot(hintActiveDocId);
  let meta = snap.meta;
  let storedKey = meta.vaultKey;
  /** True only on this device's very first launch (this tab created the vault key). */
  let freshDevice = false;
  if (!storedKey) {
    // Atomic: two tabs racing on first launch end up with the same key.
    const candidateKey = toBase64Url(generateRawVaultKey());
    storedKey = await db.ensureVaultKey(candidateKey);
    freshDevice = storedKey === candidateKey;
    meta = { ...meta, vaultKey: storedKey };
  }
  let persistedActiveDocId = meta.activeDocId;
  applyTheme(meta.theme ?? "system");
  applyFont(meta.font ?? "sans");
  let vimEnabled = !!meta.vimMode;
  if (vimEnabled) void preloadVim();
  let autoPunctuationEnabled = !!meta.autoPunctuation;
  let wordCountEnabled = !!meta.wordCount;

  const vaultKey = fromBase64Url(storedKey);
  let derivedKeys: VaultKeys | null = null;
  let keysPromise: Promise<VaultKeys> | null = null;
  function getKeys(): Promise<VaultKeys> {
    if (derivedKeys) return Promise.resolve(derivedKeys);
    keysPromise ??= import("./crypto/e2ee")
      .then(({ deriveVaultKeys }) => deriveVaultKeys(vaultKey))
      .then((k) => {
        derivedKeys = k;
        return k;
      })
      .catch((err) => {
        keysPromise = null;
        throw err;
      });
    return keysPromise;
  }

  const vault = await Vault.open(db, {
    initDocFromMarkdown: async (ydoc, md) => (await loadMarkdownIO()).markdownIntoYDoc(md, ydoc),
    role,
    tabs: channel ? vaultTabLink(channel) : undefined,
    initialMeta: meta,
    initialCatalog: { state: snap.catalogState, outbox: snap.catalogOutbox },
    prefetchedDoc:
      snap.activeDocId && snap.activeDocId === meta.activeDocId
        ? { docId: snap.activeDocId, state: snap.activeState, outbox: snap.activeOutbox ?? [] }
        : undefined,
    deferSweep: true,
  });
  const syncStatus = new StatusHub();
  // The exact sync status stays observable (debugging, E2E tests) without a visible pill in the top bar.
  root.dataset.sync = syncStatus.status;
  syncStatus.onStatus((s) => {
    root.dataset.sync = s;
  });
  let sync: SyncClient | null = null;
  let syncLoading = false;
  let stopped = false;

  /* ---------- proactive updates (silent auto-reload on note switch; toast only when mandatory) ---------- */
  let flushPendingEdits: () => Promise<void> = () => vault.flush();
  const updates = createUpdateManager({
    currentBuild: APP_BUILD,
    toast,
    flushBeforeReload: () => flushPendingEdits(),
    checkSwUpdate: () => sw.check(),
    onUpdateRequired: (info) => {
      if (role === "leader") {
        channel?.postMessage({
          t: "update-required",
          minProtocolVersion: info.minProtocolVersion,
          appBuild: info.appBuild,
        } satisfies TabMessage);
      }
    },
  });
  sw.onReady(() => updates.markUpdateReady());
  setVersionReporter((info, source) => updates.observeServerVersion(info, source));

  /**
   * Sync on this device. Only the leader runs a SyncClient, and only while meta.syncEnabled (see syncEnabledOf);
   * until then the app never contacts the relay. Followers ask the leader via a "meta" message; a request made while
   * there is momentarily no leader is replayed by this tab if it becomes leader itself.
   */
  let syncWanted: boolean | null = null;
  let pendingSyncRequest: boolean | null = null;

  function setSyncRunning(on: boolean): void {
    if (stopped) return;
    syncWanted = on;
    if (on) {
      vault.setLocalOnly(false);
      if (sync) {
        sync.start();
        const s = sync.status;
        syncStatus.set(s);
        channel?.postMessage({ t: "status", status: s } satisfies TabMessage);
      } else if (!syncLoading) {
        syncLoading = true;
        void Promise.all([import("./sync/client"), getKeys()])
          .then(([{ SyncClient: SyncClientCtor }, keys]) => {
            syncLoading = false;
            if (stopped || !syncWanted) return;
            if (!sync) {
              const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${syncPath(keys.vaultId)}`;
              sync = new SyncClientCtor({
                vault,
                keys,
                url: wsUrl,
                appBuild: APP_BUILD !== "dev" ? APP_BUILD : undefined,
                onVersion: (info) => updates.observeServerVersion(info, "sync"),
              });
              sync.onStatus((s) => {
                syncStatus.set(s);
                channel?.postMessage({ t: "status", status: s } satisfies TabMessage);
              });
            }
            sync.start();
            const s = sync.status;
            syncStatus.set(s);
            channel?.postMessage({ t: "status", status: s } satisfies TabMessage);
          })
          .catch((err) => {
            syncLoading = false;
            console.warn("[foxpad] couldn't load sync client", err);
          });
      }
      return;
    }
    sync?.stop();
    const s = sync?.status ?? "local";
    syncStatus.set(s);
    channel?.postMessage({ t: "status", status: s } satisfies TabMessage);
  }

  /** Leader: persist the switch, then start/stop sync. */
  async function applySyncEnabled(on: boolean): Promise<void> {
    await db.setMeta({ syncEnabled: on });
    setSyncRunning(on);
  }

  /**
   * Local-only device that never uploaded this vault: the first sync pushes every doc's full state anyway, so the
   * outbox is redundant. Drop what's there now so it doesn't grow forever (as SyncClient.fullPush does).
   */
  async function pruneRedundantOutbox(): Promise<void> {
    try {
      await vault.outboxIdle();
      const ids = (await db.listOutbox()).map((r) => r.id);
      if (stopped || syncWanted) return;
      await db.deleteOutbox(ids);
    } catch (err) {
      console.warn("[foxpad] outbox cleanup failed", err);
    }
  }

  async function setSyncEnabled(on: boolean): Promise<void> {
    if (role !== "follower") return applySyncEnabled(on);
    pendingSyncRequest = on;
    channel?.postMessage({ t: "meta", patch: { syncEnabled: on } } satisfies TabMessage);
  }

  /** Leader-only work: storage error toasts, sync, answering followers. */
  async function becomeLeaderDuties(initialMeta?: MetaRecord): Promise<void> {
    let lastStorageToast = 0;
    vault.onError(() => {
      if (Date.now() - lastStorageToast < 30_000) return;
      lastStorageToast = Date.now();
      toast("Couldn't save locally. Keep this tab open while Foxpad retries.", { timeout: 10_000 });
    });
    try {
      if (pendingSyncRequest !== null) await db.setMeta({ syncEnabled: pendingSyncRequest });
      const hadPending = pendingSyncRequest !== null;
      pendingSyncRequest = null;
      const m = hadPending || !initialMeta ? await db.getMeta() : initialMeta;
      const { enabled, migrated } = syncEnabledOf(m);
      if (migrated) await db.setMeta({ syncEnabled: true }); // device synced before this flag existed
      // A follower's request may have been handled meanwhile; the latest one wins.
      const effective = syncWanted ?? enabled;
      vault.setLocalOnly(!effective && !hasSyncedBefore(m));
      setSyncRunning(effective);
      if (!effective && !m.syncedOnce) void pruneRedundantOutbox();
    } catch (err) {
      console.warn("[foxpad] couldn't read the sync setting", err);
      setSyncRunning(false);
    }
  }

  channel?.addEventListener("message", (e: MessageEvent<TabMessage>) => {
    const m = e.data;
    if (!m || stopped) return;
    if (role === "leader") {
      if (m.t === "hello") {
        channel.postMessage({ t: "status", status: syncStatus.status } satisfies TabMessage);
        if (updates.isUpdateRequired) channel.postMessage({ t: "update-required" } satisfies TabMessage);
      } else if (m.t === "meta") {
        const { syncEnabled, ...rest } = m.patch;
        if (Object.keys(rest).length) void db.setMeta(rest).catch((err) => console.warn("[foxpad] meta write failed", err));
        if (syncEnabled !== undefined) void applySyncEnabled(syncEnabled).catch((err) => console.warn("[foxpad] sync switch failed", err));
      } else if (m.t === "vault-op") void executeVaultChange(m.op);
    } else if (role === "follower" && m.t === "status") {
      syncStatus.set(m.status);
      // The leader acted on our request (or another tab's): nothing left to replay.
      if (pendingSyncRequest !== null && (m.status === "local") === !pendingSyncRequest) pendingSyncRequest = null;
    } else if (role === "follower" && m.t === "update-required") {
      updates.observeServerVersion(
        { minProtocolVersion: m.minProtocolVersion, appBuild: m.appBuild, updateRequired: true },
        "sync",
      );
    }
  });

  if (role === "follower") {
    channel?.postMessage({ t: "hello" } satisfies TabMessage);
    void becameLeader.then(async () => {
      if (stopped) return;
      await vault.promote();
      role = "leader";
      root.dataset.tabRole = role;
      await becomeLeaderDuties();
    });
  }

  /** Meta (preferences) writes: only the leader writes to IndexedDB. */
  function writeMeta(patch: Partial<MetaRecord>): void {
    if (role === "follower") channel?.postMessage({ t: "meta", patch } satisfies TabMessage);
    else void db.setMeta(patch).catch((err) => console.warn("[foxpad] meta write failed", err));
  }

  /** Leader: switch this device's vault key, then make every tab reload. */
  async function executeVaultChange(op: VaultChange): Promise<void> {
    if (stopped) return;
    stopped = true;
    sync?.stop();
    writeLocal(ACTIVE_DOC_CACHE, null);
    try {
      await (await loadSettings()).applyVaultChange({ db, vault }, op);
    } catch (err) {
      console.error(err);
      toast("Couldn't switch vaults.");
    }
    announceVaultChanged();
    location.reload();
    await new Promise<never>(() => {}); // the page is going away: don't continue booting on a closed vault
  }

  /** Vault-key changes run in the leader tab (followers forward the request; all tabs reload afterwards). */
  async function changeVault(op: VaultChange): Promise<void> {
    if (role !== "follower") return executeVaultChange(op);
    channel?.postMessage({ t: "vault-op", op } satisfies TabMessage);
    await new Promise((r) => setTimeout(r, 10_000));
    toast("Couldn't reach another Foxpad tab. Close other Foxpad tabs and try again.");
  }

  /* ---------- DOM ---------- */
  const app = $("fp-app");
  const sidebarEl = $("fp-sidebar");
  const scrim = $("fp-scrim");
  const toggleBtn = $("fp-sidebar-toggle");
  const page = $("fp-page");
  const scroller = $("fp-scroll");
  attachOverlayScrollbar(scroller, "vertical");
  const titleEl = $<HTMLTextAreaElement>("fp-title");
  const printTitle = $("fp-print-title");
  const editorMount = $("fp-editor");
  const statusBar = createStatusBar($("fp-statusbar"));
  const vimStatusEl = h("div", { id: "fp-vim-status", class: "fp-vim-status", role: "status", "aria-live": "polite" });
  // Indicators start hidden so the empty bar never flashes before the first document opens.
  const vimIndicator = statusBar.add({ key: "vim", el: vimStatusEl, visible: false });
  const wordCountEl = h("div", { id: "fp-word-count-indicator", class: "fp-word-count", role: "status", "aria-live": "off" });
  const wordCountIndicator = statusBar.add({ key: "word-count", el: wordCountEl, align: "end", visible: false });
  const emptyEl = $("fp-empty");
  const emptyText = $("fp-empty-text");
  const shareBtn = $<HTMLButtonElement>("fp-share-btn");
  const breadcrumbsEl = $("fp-breadcrumbs");

  const VIM_MODE_LABEL: Record<VimMode, string> = {
    normal: "Normal",
    insert: "Insert",
    visual: "Visual",
    "visual-line": "Visual line",
  };

  function renderVimStatus(st: VimPluginState | null): void {
    if (!st || !st.enabled || !current) {
      vimIndicator.setVisible(false);
      vimStatusEl.replaceChildren();
      delete vimStatusEl.dataset.mode;
      return;
    }
    vimIndicator.setVisible(true);
    vimStatusEl.dataset.mode = st.mode;
    if (st.commandLine) {
      const { text, cursor } = st.commandLine;
      const safeCursor = Math.max(0, Math.min(text.length, cursor));
      const prompt = document.createElement("span");
      prompt.className = "fp-vim-command";
      const before = document.createElement("span");
      before.textContent = `:${text.slice(0, safeCursor)}`;
      const caret = document.createElement("span");
      caret.className = "fp-vim-caret";
      caret.setAttribute("aria-hidden", "true");
      const after = document.createElement("span");
      after.textContent = text.slice(safeCursor);
      prompt.append(before, caret, after);
      vimStatusEl.replaceChildren(prompt);
      return;
    }
    if (st.search) {
      const prompt = document.createElement("span");
      prompt.className = "fp-vim-search";
      prompt.textContent = `${st.search.direction === "forward" ? "/" : "?"}${st.search.query}`;
      const caret = document.createElement("span");
      caret.className = "fp-vim-caret";
      caret.setAttribute("aria-hidden", "true");
      vimStatusEl.replaceChildren(prompt, caret);
      return;
    }
    const dot = document.createElement("span");
    dot.className = "fp-vim-dot";
    dot.setAttribute("aria-hidden", "true");
    const modeSpan = document.createElement("span");
    modeSpan.className = "fp-vim-mode";
    modeSpan.textContent = VIM_MODE_LABEL[st.mode];
    if (st.pending) {
      const pendingSpan = document.createElement("span");
      pendingSpan.className = "fp-vim-pending";
      pendingSpan.textContent = st.pending;
      vimStatusEl.replaceChildren(dot, modeSpan, pendingSpan);
    } else if (st.searchMessage) {
      const messageSpan = document.createElement("span");
      messageSpan.className = "fp-vim-message";
      messageSpan.textContent = st.searchMessage;
      vimStatusEl.replaceChildren(dot, modeSpan, messageSpan);
    } else {
      vimStatusEl.replaceChildren(dot, modeSpan);
    }
  }

  /* ---------- open-doc bookkeeping ---------- */
  // Y.Docs are refcounted so exporting a doc never closes the one under the editor.
  const refs = new Map<string, number>();
  async function acquire(id: string): Promise<Y.Doc> {
    refs.set(id, (refs.get(id) ?? 0) + 1);
    try {
      return await vault.openDoc(id);
    } catch (e) {
      release(id);
      throw e;
    }
  }
  function release(id: string): void {
    const n = (refs.get(id) ?? 1) - 1;
    if (n > 0) refs.set(id, n);
    else {
      refs.delete(id);
      vault.closeDoc(id);
    }
  }

  let current: { id: string; ydoc: Y.Doc; editor: EditorHandle } | null = null;

  function renderWordCount(): void {
    if (!wordCountEnabled || !current) {
      wordCountIndicator.setVisible(false);
      wordCountEl.replaceChildren();
      return;
    }
    wordCountIndicator.setVisible(true);
    wordCountEl.textContent = formatWordCount(countDoc(current.editor.view.state.doc));
  }

  let openChain: Promise<void> = Promise.resolve();
  /** Set once the initial document is open; catalog changes before that are handled at the end of boot. */
  let booted = false;
  /** Titles we derived automatically (in memory): while meta.title equals this, keep deriving. */
  const autoTitles = new Map<string, string>();
  const texts = new DocTextCache(vault, (id) => id === current?.id);

  function derivedTitle(): string {
    const doc = current?.editor.view.state.doc;
    if (!doc) return UNTITLED;
    for (let i = 0; i < doc.childCount; i++) {
      const t = doc.child(i).textContent.replace(/\s+/g, " ").trim();
      if (t) return t.length > 120 ? t.slice(0, 117).trimEnd() + "…" : t;
    }
    return UNTITLED;
  }

  function autosizeTitle(): void {
    titleEl.style.height = "auto";
    titleEl.style.height = `${titleEl.scrollHeight}px`;
  }

  function showTitle(title: string): void {
    const shown = title === UNTITLED ? "" : title;
    if (titleEl.value !== shown) titleEl.value = shown;
    printTitle.textContent = title;
    document.title = `${title} — Foxpad`;
    autosizeTitle();
  }

  function showEmpty(text: string): void {
    page.hidden = true;
    emptyEl.hidden = false;
    emptyText.textContent = text;
    document.title = "Foxpad";
    syncShareButton();
    renderBreadcrumbs();
    renderWordCount();
  }

  /** Top-bar Share button: shown while a doc is open; a dot marks a published doc (public / private link). */
  function syncShareButton(): void {
    if (!current) {
      shareBtn.hidden = true;
      delete shareBtn.dataset.published;
      return;
    }
    const m = vault.getMeta(current.id);
    shareBtn.hidden = false;
    if (m?.publishedSlug && m.publishKind) {
      shareBtn.dataset.published = m.publishKind;
      const desc = m.publishKind === "public" ? "Shared as public page — manage sharing" : "Shared via private link — manage sharing";
      shareBtn.title = desc;
      shareBtn.setAttribute("aria-label", desc);
    } else {
      delete shareBtn.dataset.published;
      shareBtn.title = "Share or publish document";
      shareBtn.setAttribute("aria-label", "Share document");
    }
  }
  shareBtn.addEventListener("click", () => {
    if (current) shell.openPublish(current.id);
  });

  /** Path of ancestors above the title of a nested doc (hidden for root docs). */
  function renderBreadcrumbs(): void {
    if (!current) {
      breadcrumbsEl.hidden = true;
      breadcrumbsEl.replaceChildren();
      return;
    }
    const activeDocs = vault.listDocs();
    const allDocs = vault.listDocs({ includeDeleted: true });
    const ids = ancestorIds(current.id, activeDocs, allDocs);
    if (ids.length === 0) {
      breadcrumbsEl.hidden = true;
      breadcrumbsEl.replaceChildren();
      return;
    }
    breadcrumbsEl.hidden = false;
    const parts: HTMLElement[] = [];
    ids.forEach((ancId, i) => {
      if (i > 0) {
        const sep = document.createElement("span");
        sep.className = "fp-breadcrumb-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "/";
        parts.push(sep);
      }
      const title = vault.getMeta(ancId)?.title || UNTITLED;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "fp-breadcrumb-btn";
      btn.textContent = title;
      btn.title = title;
      btn.addEventListener("click", () => void openDoc(ancId, false));
      parts.push(btn);
    });
    breadcrumbsEl.replaceChildren(...parts);
  }

  /* ---------- collapsed tree nodes (device-local) ---------- */
  const collapsedDocs = new Set<string>(meta.collapsedDocIds ?? []);
  function persistCollapsed(): void {
    for (const id of collapsedDocs) if (!vault.getMeta(id)) collapsedDocs.delete(id);
    writeMeta({ collapsedDocIds: collapsedDocs.size ? [...collapsedDocs] : undefined });
  }
  /** Expands every collapsed ancestor of `id`, so the doc is visible in the sidebar tree. */
  function expandAncestors(id: string): void {
    let changed = false;
    for (const anc of ancestorIds(id, vault.listDocs(), vault.listDocs({ includeDeleted: true }))) {
      if (collapsedDocs.delete(anc)) changed = true;
    }
    if (changed) persistCollapsed();
  }

  function closeCurrent(): void {
    if (!current) return;
    commitTitleNow();
    const { id, editor } = current;
    current = null;
    editor.destroy();
    editorMount.replaceChildren();
    release(id);
    renderVimStatus(null);
    renderWordCount();
    toolbar.update();
    syncShareButton();
    renderBreadcrumbs();
  }

  async function doOpen(id: string, focus: boolean): Promise<void> {
    const meta = vault.getMeta(id);
    if (!meta || meta.deletedAt !== null) return;
    if (current?.id === id) {
      if (focus) current.editor.focus();
      return;
    }
    // Seamless update: if a new SW version is already precached, flush edits and reload straight onto `id`.
    if (booted && current && updates.isUpdateReady) {
      const canReload =
        !stopped &&
        role !== "follower" &&
        !document.querySelector(".fp-dialog-backdrop, .fp-palette-backdrop");
      const reloaded = await updates.maybeReloadForNavigation(canReload, async () => {
        commitTitleNow();
        writeLocal(ACTIVE_DOC_CACHE, id);
        persistedActiveDocId = id;
        await db.setMeta({ activeDocId: id });
      });
      if (reloaded) return;
    }
    const ydoc = await acquire(id);
    closeCurrent();
    let pendingVimState: VimPluginState | null = null;
    const editor = createEditor(editorMount, ydoc, {
      onChange: () => {
        scheduleAutoTitle();
        renderWordCount();
      },
      vimMode: vimEnabled,
      autoPunctuation: autoPunctuationEnabled,
      onVimStateChange: (st) => {
        pendingVimState = st;
        renderVimStatus(st);
      },
    });
    current = { id, ydoc, editor };
    renderVimStatus(pendingVimState);
    renderWordCount();
    emptyEl.hidden = true;
    page.hidden = false;
    showTitle(vault.getMeta(id)?.title ?? UNTITLED);
    const t = vault.getMeta(id)?.title ?? UNTITLED;
    if (t === UNTITLED || t === derivedTitle()) autoTitles.set(id, t);
    scroller.scrollTop = 0;
    toolbar.update();
    syncShareButton();
    renderBreadcrumbs();
    expandAncestors(id);
    if (!mobile.matches || drawerOpen) sidebar?.render();
    writeLocal(ACTIVE_DOC_CACHE, id);
    if (persistedActiveDocId !== id) {
      persistedActiveDocId = id;
      writeMeta({ activeDocId: id });
    }
    if (focus) editor.focus();
  }

  function openDoc(id: string, focus = false): Promise<void> {
    const p = openChain.then(() => doOpen(id, focus));
    openChain = p.catch((err) => {
      console.error(err);
      toast("Couldn't open that document.");
    });
    return p;
  }

  /** Called when the active doc disappears (deleted locally or remotely) or nothing is open. */
  function openFallback(): void {
    openChain = openChain.then(async () => {
      if (current) {
        const m = vault.getMeta(current.id);
        if (m && m.deletedAt === null) return;
        closeCurrent();
      }
      const next = vault.listDocs()[0];
      if (next) await doOpen(next.id, false);
      else showEmpty("No documents yet.");
    }).catch(console.error);
  }

  /* ---------- titles ---------- */
  let autoTimer = 0;
  function scheduleAutoTitle(): void {
    clearTimeout(autoTimer);
    autoTimer = window.setTimeout(() => {
      if (!current) return;
      const id = current.id;
      const meta = vault.getMeta(id);
      if (!meta) return;
      const auto = autoTitles.get(id);
      if (meta.title !== UNTITLED && meta.title !== auto) return;
      if (document.activeElement === titleEl && titleDirty) return;
      const t = derivedTitle();
      autoTitles.set(id, t);
      if (t !== meta.title) vault.updateMeta(id, { title: t });
      if (document.activeElement !== titleEl) showTitle(t);
    }, 700);
  }

  let titleTimer = 0;
  let titleDirty = false;
  function commitTitleNow(): void {
    clearTimeout(titleTimer);
    if (!titleDirty || !current) return;
    titleDirty = false;
    const id = current.id;
    const title = titleEl.value.replace(/\s+/g, " ").trim() || UNTITLED;
    if (title !== UNTITLED) autoTitles.delete(id);
    if (vault.getMeta(id)?.title !== title) vault.updateMeta(id, { title });
    printTitle.textContent = title;
    document.title = `${title} — Foxpad`;
  }
  titleEl.addEventListener("input", () => {
    if (current) autoTitles.delete(current.id);
    titleDirty = true;
    autosizeTitle();
    clearTimeout(titleTimer);
    titleTimer = window.setTimeout(commitTitleNow, 500);
  });
  titleEl.addEventListener("blur", () => {
    commitTitleNow();
    if (current && vault.getMeta(current.id)?.title === UNTITLED) scheduleAutoTitle();
  });
  titleEl.addEventListener("keydown", (e) => {
    const atEnd = titleEl.selectionStart === titleEl.value.length;
    if (e.key === "Enter" || (e.key === "ArrowDown" && atEnd)) {
      e.preventDefault();
      commitTitleNow();
      current?.editor.focus();
    }
  });
  addEventListener("resize", autosizeTitle);

  /* ---------- sidebar visibility ---------- */
  const mobile = matchMedia(MOBILE);
  let collapsed = !!meta.sidebarCollapsed;
  let drawerOpen = false;
  function syncSidebar(): void {
    const visible = mobile.matches ? drawerOpen : !collapsed;
    app.classList.toggle("fp-sidebar-collapsed", collapsed);
    app.classList.toggle("fp-drawer-open", drawerOpen);
    sidebarEl.inert = !visible;
    scrim.hidden = !(mobile.matches && drawerOpen);
    toggleBtn.setAttribute("aria-expanded", String(visible));
    toggleBtn.title = `${visible ? "Hide" : "Show"} sidebar (${MOD}\\)`;
  }
  mobile.addEventListener("change", () => {
    drawerOpen = false;
    syncSidebar();
    if (!mobile.matches) sidebar?.render();
  });
  scrim.addEventListener("click", () => toggleSidebar(false));
  toggleBtn.addEventListener("click", () => toggleSidebar());

  function toggleSidebar(force?: boolean): void {
    if (mobile.matches) {
      drawerOpen = force ?? !drawerOpen;
      syncSidebar();
      if (drawerOpen) {
        sidebar?.render();
        sidebarEl.querySelector<HTMLElement>(".fp-doc-active .fp-doc-open, .fp-sb-new")?.focus();
      }
      return;
    }
    const next = !(force ?? collapsed);
    if (next === collapsed) return;
    collapsed = next;
    syncSidebar();
    writeMeta({ sidebarCollapsed: collapsed });
  }

  /* ---------- shell ---------- */
  let sidebar: ReturnType<typeof createSidebar> | null = null;
  const toolbar = createToolbar($("fp-toolbar"), () => current?.editor.view ?? null);

  async function docMarkdown(id: string): Promise<string> {
    const [{ yDocToMarkdown }, ydoc] = await Promise.all([loadMarkdownIO(), acquire(id)]);
    try {
      return yDocToMarkdown(ydoc);
    } finally {
      release(id);
    }
  }

  const trashedDocs = () => vault.listDocs({ includeDeleted: true }).filter((d) => d.deletedAt !== null);
  const quoted = (title: string) => `“${title || UNTITLED}”`;

  /**
   * Permanent deletion (confirmed by the caller). Published docs are unpublished first: after the purge the manage
   * token is gone, so this is the last chance. If that fails (offline, server error) the doc is purged anyway and a
   * toast says its public link may still be live. Docs restored in the meantime (e.g. on another device) are kept.
   */
  async function purgeDocs(ids: string[]): Promise<DocMeta[]> {
    const metas = ids.map((id) => vault.getMeta(id)).filter((m): m is DocMeta => !!m && m.deletedAt !== null);
    const published = metas.filter((m) => m.publishedSlug);
    const stillLive: string[] = [];
    if (published.length) {
      try {
        const { unpublishDoc } = await import("./io/publish");
        const results = await Promise.allSettled(published.map((m) => unpublishDoc(shell, m.id)));
        results.forEach((r, i) => {
          if (r.status === "rejected") {
            console.warn("[foxpad] unpublish before purge failed", r.reason);
            stillLive.push(published[i].title);
          }
        });
      } catch (err) {
        console.warn("[foxpad] couldn't load publishing", err);
        stillLive.push(...published.map((m) => m.title));
      }
    }
    if (stopped) return [];
    const purged = metas.filter((m) => vault.getMeta(m.id)?.deletedAt != null);
    for (const m of purged) await vault.purgeDoc(m.id);
    if (stillLive.length) {
      const which = stillLive.length === 1 ? quoted(stillLive[0]) : `${stillLive.length} published documents`;
      toast(`Couldn't unpublish ${which} before deleting. ${stillLive.length === 1 ? "The link" : "Those links"} may still be live.`, { timeout: 12_000 });
    }
    return purged;
  }

  // A purged doc (here, in another tab or on another device) disappears at once: close it without saving.
  vault.onDocPurged((id) => {
    autoTitles.delete(id);
    if (collapsedDocs.delete(id)) persistCollapsed();
    if (current?.id !== id) return;
    clearTimeout(titleTimer);
    titleDirty = false;
    const { editor } = current;
    current = null;
    editor.destroy();
    editorMount.replaceChildren();
    refs.delete(id);
    renderVimStatus(null);
    renderWordCount();
    toolbar.update();
    if (booted) openFallback();
  });

  const onLoadError = (err: unknown) => {
    console.error(err);
    toast("Couldn't load panel. Check your connection and try again.");
  };

  const shell: Shell = {
    db,
    vault,
    get keys(): VaultKeys {
      if (!derivedKeys) throw new Error("vault keys not derived yet");
      return derivedKeys;
    },
    vaultKey,
    sync: syncStatus,
    setSyncEnabled,
    changeVault,
    texts,
    activeDocId: () => current?.id ?? null,
    openDoc: (id) => openDoc(id, true),
    docMarkdown,
    setTheme(t) {
      applyTheme(t);
      writeMeta({ theme: t });
    },
    setFont(f) {
      applyFont(f);
      writeMeta({ font: f });
    },
    setVimMode(on) {
      vimEnabled = on;
      current?.editor.setVimMode(on);
      if (!on) renderVimStatus(null);
      writeMeta({ vimMode: on });
    },
    setAutoPunctuation(on) {
      autoPunctuationEnabled = on;
      current?.editor.setAutoPunctuation(on);
      writeMeta({ autoPunctuation: on });
    },
    setWordCount(on) {
      wordCountEnabled = on;
      renderWordCount();
      writeMeta({ wordCount: on });
    },
    toast,
    async newDoc(parentId) {
      const targetParent = parentId ?? null;
      const id = await vault.createDoc(targetParent ? { parentId: targetParent } : undefined);
      if (targetParent && collapsedDocs.delete(targetParent)) persistCollapsed();
      autoTitles.set(id, UNTITLED);
      await openDoc(id, true);
      if (mobile.matches) toggleSidebar(false);
    },
    moveDoc(id, parentId) {
      const meta = vault.getMeta(id);
      const ok = vault.moveDoc(id, parentId);
      if (!ok) return false;
      if (parentId && collapsedDocs.delete(parentId)) persistCollapsed();
      renderBreadcrumbs();
      sidebar?.render();
      const what = quoted(meta?.title ?? UNTITLED);
      toast(parentId ? `Moved ${what} into ${quoted(vault.getMeta(parentId)?.title ?? UNTITLED)}.` : `Moved ${what} to top level.`);
      return true;
    },
    openMoveDialog: (id) => void import("./ui/move-dialog").then((m) => m.openMoveDialog(shell, id), onLoadError),
    isDocCollapsed: (id) => collapsedDocs.has(id),
    setDocCollapsed(id, isCollapsed) {
      if (isCollapsed) collapsedDocs.add(id);
      else collapsedDocs.delete(id);
      persistCollapsed();
      sidebar?.render();
    },
    async importMarkdown(files) {
      files ??= await pickMarkdownFiles();
      if (!files.length) return;
      const { splitTitleFromMarkdown } = await loadMarkdownIO();
      let last: string | null = null;
      let count = 0;
      for (const f of files) {
        try {
          const md = await f.text();
          const { title, body } = splitTitleFromMarkdown(md, f.name);
          const id = await vault.createDoc({ title, markdown: body });
          if (!refs.has(id)) vault.closeDoc(id);
          last = id;
          count++;
        } catch (err) {
          console.error(err);
          toast(`Couldn't import ${f.name}.`);
        }
      }
      if (last) {
        await openDoc(last, false);
        toast(count === 1 ? "Imported 1 document." : `Imported ${count} documents.`);
      }
    },
    async exportDoc(id) {
      const title = vault.getMeta(id)?.title ?? UNTITLED;
      const [{ downloadMarkdown }, md] = await Promise.all([loadMarkdownIO(), docMarkdown(id)]);
      downloadMarkdown(title, md);
    },
    renameDoc(id, title) {
      const clean = title.replace(/\s+/g, " ").trim() || UNTITLED;
      autoTitles.delete(id);
      vault.updateMeta(id, { title: clean });
      if (current?.id === id) showTitle(clean);
    },
    deleteDoc(id) {
      void (async () => {
        const meta = vault.getMeta(id);
        if (!meta || meta.deletedAt !== null) return;
        const title = meta.title;
        // A trashed doc would otherwise stay reachable at its published link.
        let unpublish = false;
        if (meta.publishedSlug) {
          const { choiceDialog } = await import("./ui/dialog");
          const choice = await choiceDialog<"yes" | "no">({
            title: "Unpublish document?",
            message: `“${title}” is currently published. Unpublish it as well?`,
            choices: [
              { value: "no", label: "Keep published" },
              { value: "yes", label: "Unpublish", variant: "primary" },
            ],
            defaultValue: "yes",
          });
          if (choice === null) return; // dismissed: don't delete either
          unpublish = choice === "yes";
        }
        if (stopped) return;
        const hasChildren = vault.listDocs().some((d) => d.parentId === id);
        vault.deleteDoc(id);
        toast(hasChildren ? `Moved “${title}” to trash. Its sub-notes were kept.` : `Moved “${title}” to trash.`, {
          action: {
            label: "Undo",
            run: () => {
              vault.restoreDoc(id);
              void openDoc(id, false);
            },
          },
        });
        if (unpublish) {
          try {
            const { unpublishDoc } = await import("./io/publish");
            await unpublishDoc(shell, id);
          } catch (err) {
            console.warn("[foxpad] unpublish failed", err);
            toast(`Couldn't unpublish “${title}”: ${(err as Error)?.message || "unknown error"}`, {
              action: { label: "Publish…", run: () => shell.openPublish(id) },
            });
          }
        }
      })();
    },
    async purgeDoc(id) {
      const meta = vault.getMeta(id);
      if (!meta || meta.deletedAt === null) return false;
      const { confirmDialog } = await import("./ui/dialog");
      const ok = await confirmDialog({
        title: "Delete forever?",
        message:
          `Permanently delete ${quoted(meta.title)}? This can't be undone and removes it from all linked devices.` +
          (meta.publishedSlug ? " It will also be unpublished." : ""),
        confirmLabel: "Delete forever",
        danger: true,
      });
      if (!ok) return false;
      const done = await purgeDocs([id]);
      if (done.length) toast(`Deleted ${quoted(meta.title)}.`);
      return done.length > 0;
    },
    async emptyTrash() {
      const ids = trashedDocs().map((d) => d.id);
      if (!ids.length) return false;
      const what = ids.length === 1 ? "1 document" : `${ids.length} documents`;
      const { confirmDialog } = await import("./ui/dialog");
      const ok = await confirmDialog({
        title: "Empty trash?",
        message: `Permanently delete ${what}? This can't be undone and removes ${ids.length === 1 ? "it" : "them"} from all linked devices.`,
        confirmLabel: "Empty trash",
        danger: true,
      });
      if (!ok) return false;
      const done = await purgeDocs(ids);
      if (done.length) toast(done.length === 1 ? "Deleted 1 document." : `Deleted ${done.length} documents.`);
      return done.length > 0;
    },
    restoreDoc(id) {
      vault.restoreDoc(id);
      toast(`Restored “${vault.getMeta(id)?.title ?? UNTITLED}”.`, { action: { label: "Open", run: () => void openDoc(id, true) } });
    },
    toggleSidebar,
    toggleTheme() {
      const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
      shell.setTheme(dark ? "light" : "dark");
    },
    toggleVimMode() {
      const next = !vimEnabled;
      shell.setVimMode(next);
      toast(next ? "Vim mode on." : "Vim mode off.");
    },
    toggleAutoPunctuation() {
      const next = !autoPunctuationEnabled;
      shell.setAutoPunctuation(next);
      toast(next ? "Auto punctuation on." : "Auto punctuation off.");
    },
    toggleWordCount() {
      const next = !wordCountEnabled;
      shell.setWordCount(next);
      toast(next ? "Word count on." : "Word count off.");
    },
    openSettings: () => void Promise.all([loadSettings(), getKeys()]).then(([m]) => m.openSettings(shell), onLoadError),
    openPublish: (id) => void Promise.all([loadSettings(), getKeys()]).then(([m]) => m.openPublishDialog(shell, id), onLoadError),
    openPalette: () => openPalette(),
    print() {
      if (!current) return;
      commitTitleNow();
      window.print();
    },
  };

  /** Unified "Link a device…" dialog (defaults to Scan or paste from the palette and first-run hint). */
  const openJoinLink = () => void Promise.all([loadSettings(), getKeys()]).then(([m]) => m.openLinkDialog(shell, { tab: "join" }), onLoadError);

  /* ---------- command palette (lazy-loaded on first open) ---------- */
  let palette: PaletteHandle | null = null;
  let paletteLoading: Promise<PaletteHandle> | null = null;
  function openPalette(): void {
    if (palette) {
      palette.open();
      return;
    }
    paletteLoading ??= import("./ui/palette")
      .then(({ createPalette, registerCommand }) => {
        const p = createPalette(shell);
        const hasDoc = () => !!current;
        registerCommand({ id: "new", title: "New document", keywords: "create add", run: () => shell.newDoc() });
        registerCommand({ id: "sidebar", title: "Toggle sidebar", shortcut: `${MOD}\\`, run: () => toggleSidebar() });
        registerCommand({ id: "theme", title: "Toggle theme", keywords: "dark light appearance mode", run: () => shell.toggleTheme() });
        registerCommand({ id: "vim", title: "Toggle Vim mode", keywords: "vim modal keybindings normal insert visual editor", run: () => shell.toggleVimMode() });
        registerCommand({
          id: "auto-punctuation",
          title: "Toggle auto punctuation",
          keywords: "smart quotes curly dashes em en ellipsis arrows typography google docs",
          run: () => shell.toggleAutoPunctuation(),
        });
        registerCommand({
          id: "word-count",
          title: "Toggle word count",
          keywords: "words characters length status indicator counter",
          run: () => shell.toggleWordCount(),
        });
        registerCommand({ id: "search", title: "Search documents", keywords: "find filter sidebar", run: () => (toggleSidebar(true), sidebar?.focusSearch()) });
        registerCommand({ id: "import", title: "Import Markdown…", keywords: "open upload md files", run: () => shell.importMarkdown() });
        registerCommand({ id: "export", title: "Export as .md", keywords: "download markdown save current", when: hasDoc, run: () => shell.exportDoc(current!.id) });
        registerCommand({ id: "export-all", title: "Export all (.zip)…", keywords: "backup download documents", run: () => shell.openSettings() });
        registerCommand({ id: "print", title: "Print / Save PDF", keywords: "pdf", shortcut: `${MOD}P`, when: hasDoc, run: () => shell.print() });
        registerCommand({ id: "publish", title: "Publish…", keywords: "share publish link current", when: hasDoc, run: () => shell.openPublish(current!.id) });
        registerCommand({ id: "new-sub", title: "New sub-note", keywords: "child nested create add inside", when: hasDoc, run: () => shell.newDoc(current!.id) });
        registerCommand({ id: "move", title: "Move document…", keywords: "nest parent folder tree hierarchy organize", when: hasDoc, run: () => shell.openMoveDialog(current!.id) });
        registerCommand({ id: "rename", title: "Rename document", keywords: "title current", when: hasDoc, run: () => (titleEl.focus(), titleEl.select()) });
        registerCommand({ id: "delete", title: "Move to trash", keywords: "delete remove current", when: hasDoc, run: () => shell.deleteDoc(current!.id) });
        registerCommand({ id: "empty-trash", title: "Empty trash…", keywords: "delete forever permanently purge", when: () => trashedDocs().length > 0, run: () => void shell.emptyTrash() });
        registerCommand({ id: "settings", title: "Settings", keywords: "preferences sync device link font theme", run: () => shell.openSettings() });
        registerCommand({ id: "link-device", title: "Link a device…", keywords: "pair sync scan qr code paste show this device link phone", run: openJoinLink });
        palette = p;
        return p;
      })
      .catch((err) => {
        paletteLoading = null;
        onLoadError(err);
        throw err;
      });
    void paletteLoading.then(
      (p) => p.open(),
      () => {},
    );
  }

  const deferSidebar = mobile.matches;
  sidebar = createSidebar(sidebarEl, shell, { deferInitialRender: deferSidebar });
  flushPendingEdits = async () => {
    commitTitleNow();
    await vault.flush();
  };
  installSyncErrorToast(syncStatus, {
    toast,
    openSettings: () => shell.openSettings(),
    suppress: () => updates.isUpdateRequired,
  });
  syncSidebar();
  $("fp-empty-new").addEventListener("click", () => void shell.newDoc());

  /* ---------- catalog changes (local + remote) ---------- */
  vault.onCatalogChange(() => {
    if (!booted) return;
    syncShareButton();
    renderBreadcrumbs();
    if (current) {
      const m = vault.getMeta(current.id);
      if (!m || m.deletedAt !== null) return openFallback();
      if (document.activeElement !== titleEl && !titleDirty) showTitle(m.title);
    } else if (vault.listDocs().length) {
      openFallback();
    }
  });

  /* ---------- keyboard ---------- */
  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (stopped) return;
      if (e.key === "Escape" && mobile.matches && drawerOpen && !document.querySelector(".fp-dialog-backdrop, .fp-palette-backdrop, .fp-menu")) {
        toggleSidebar(false);
        toggleBtn.focus();
        return;
      }
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();
      const inEditor = !!(e.target as Element | null)?.closest?.(".ProseMirror");
      if ((key === "k" && e.shiftKey) || (key === "p" && e.shiftKey) || (key === "k" && !inEditor)) {
        e.preventDefault();
        e.stopPropagation();
        openPalette();
      } else if (key === "p" && !e.shiftKey) {
        // Let the browser's native print dialog handle Mod+P; flush any pending title edit first.
        commitTitleNow();
      } else if (e.key === "\\" || e.code === "Backslash") {
        e.preventDefault();
        toggleSidebar();
      } else if (key === "s" && !e.shiftKey) {
        // Everything is saved continuously; just flush and swallow the browser's "Save page" dialog.
        e.preventDefault();
        commitTitleNow();
        void vault.flush().then(() => toast("Saved locally."));
      }
    },
    true,
  );
  window.addEventListener("beforeprint", commitTitleNow);

  /* ---------- device link ---------- */
  // Same confirmation flow as Settings → Sync → Scan QR code / Paste link (settings.ts linkDevice).
  if (pairHash) {
    const [settings] = await Promise.all([loadSettings(), getKeys()]);
    await settings.linkDevice(shell, pairHash, () => showEmpty("Linking device…"));
  }

  /* ---------- initial document ---------- */
  document.getElementById("fp-loading")?.remove();
  const docs = vault.listDocs();
  const remembered = meta.activeDocId ? vault.getMeta(meta.activeDocId) : undefined;
  // Only the writing tab creates the Welcome doc (a follower may simply not have heard from the leader yet).
  const firstRun = role !== "follower" && freshDevice && !meta.syncedOnce && !meta.lastSeenSeq && vault.listDocs({ includeDeleted: true }).length === 0;
  if (remembered && remembered.deletedAt === null) await openDoc(remembered.id);
  else if (docs.length) await openDoc(docs[0].id);
  else if (firstRun) {
    const { WELCOME_MD, WELCOME_TITLE } = await import("./welcome");
    const id = await vault.createDoc({ title: WELCOME_TITLE, markdown: WELCOME_MD });
    await db.setMeta({ welcomeDocId: id });
    if (!refs.has(id)) vault.closeDoc(id);
    await openDoc(id);
  } else {
    showEmpty(meta.syncedOnce || meta.lastSeenSeq ? "No documents yet." : "Syncing documents…");
  }
  // Catalog changes that arrived from sync while booting are handled now.
  booted = true;
  if (!current && vault.listDocs().length) openFallback();

  /* ---------- deferred post-paint startup (sync, purge sweep, mobile sidebar, drag-drop, link hint) ---------- */
  const runAfterPaint = () => {
    if (stopped) return;
    if (isStandalonePwa()) syncStatusBar(currentTheme, true);
    if (role !== "follower") {
      void becomeLeaderDuties(meta);
      void vault.sweepPurged().catch((err) => console.warn("[foxpad] purge sweep failed", err));
    }
    if (deferSidebar) sidebar?.render();
    installMarkdownDrop(document.body, (files) => void shell.importMarkdown(files));
    if (!hasSyncedBefore(meta) && vault.listDocs({ includeDeleted: true }).length <= 1) {
      void import("./ui/link-hint")
        .then(({ installLinkHint }) => installLinkHint({ el: $("fp-link-hint"), db, vault, sync: syncStatus, open: openJoinLink }))
        .catch((err) => console.warn("[foxpad] couldn't load link hint", err));
    }
    // Passive throttled SW update checks for local-only devices on resume / reconnect.
    window.addEventListener("online", () => updates.maybePeriodicCheck());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") updates.maybePeriodicCheck();
    });
  };
  // Yield one macrotask so the initial editor frame paints immediately; works in background tabs too.
  setTimeout(runAfterPaint, 0);
}

start().catch((err) => {
  console.error(err);
  const el = document.getElementById("fp-loading");
  if (el) el.textContent = `Foxpad couldn't start: ${err instanceof Error ? err.message : String(err)}`;
});
