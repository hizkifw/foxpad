/**
 * Settings panel, device pairing (boot-time `#pair=` handling) and the publish dialog.
 */
import "../styles/settings.css";
import type { AppContext, FontChoice, Theme } from "../app-context";
import { deriveVaultKeys, parsePairingHash } from "../crypto/e2ee";
import { fromBase64Url, toBase64Url } from "../../shared/base64";
import type { PublishKind } from "../../shared/protocol";
import { hasSyncedBefore, type FoxpadDB, type MetaRecord } from "../storage/idb";
import type { DocMeta, Vault } from "../storage/vault";
import type { VaultChange } from "../tabs";
import { isUntouchedWelcome } from "../welcome";
import { markdownIntoYDoc, pickMarkdownFiles, splitTitleFromMarkdown } from "../io/markdown-io";
import { createZip, downloadBlob } from "../io/zip";
import { publishDoc, publishedUrl, unpublishDoc } from "../io/publish";
import { choiceDialog, confirmDialog, h, openDialog, type DialogHandle } from "./dialog";
import { ancestorPath } from "./doc-tree";
import { version as APP_VERSION } from "../../../package.json";

type SyncStatus = NonNullable<AppContext["sync"]>["status"];

/* ================================================================================================
 * Vault fingerprint
 * ============================================================================================== */

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32 (no I, L, O, U)

/** Short human-comparable fingerprint of a vault id, e.g. "7K2Q-M9XD" (40 bits of the id). */
export function vaultFingerprint(vaultId: string): string {
  const bytes = fromBase64Url(vaultId);
  let bits = 0;
  let acc = 0;
  let out = "";
  for (let i = 0; i < bytes.length && out.length < 8; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 5 && out.length < 8) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}`;
}

function fingerprintEl(fp: string): HTMLElement {
  return h("code", { class: "fp-fingerprint", text: fp });
}

/* ================================================================================================
 * Pairing on boot
 * ============================================================================================== */

/** Settings kept when the local vault is wiped. */
function keptPrefs(meta: MetaRecord): Partial<MetaRecord> {
  const keep: Partial<MetaRecord> = {};
  if (meta.theme) keep.theme = meta.theme;
  if (meta.font) keep.font = meta.font;
  if (meta.vimMode !== undefined) keep.vimMode = meta.vimMode;
  if (meta.autoPunctuation !== undefined) keep.autoPunctuation = meta.autoPunctuation;
  if (meta.wordCount !== undefined) keep.wordCount = meta.wordCount;
  if (meta.sidebarCollapsed !== undefined) keep.sidebarCollapsed = meta.sidebarCollapsed;
  return keep;
}

/** Wipes local docs/outbox/sync state and points this device at `vaultKey` (keeps appearance prefs). */
async function resetToVault(db: FoxpadDB, meta: MetaRecord, vaultKey: string, previousVaultKey?: string): Promise<void> {
  await db.clearAll();
  // The new vault's documents come from the relay, so sync is on.
  await db.setMeta({ ...keptPrefs(meta), vaultKey, previousVaultKey, lastSeenSeq: 0, syncedOnce: false, syncEnabled: true });
}

/**
 * Asks whether to link this device to the vault in a `#pair=<vaultKey>` link (captured and stripped from the URL
 * synchronously at startup). Always asks: a link made by someone else would otherwise silently move this device's
 * documents into a vault they can read. Returns the vault change to perform (via AppContext.changeVault), or why not.
 */
export async function askPairing(
  app: { vault: Vault; vaultKey: Uint8Array; db: FoxpadDB },
  hash: string,
): Promise<VaultChange | "invalid" | "same" | "cancelled"> {
  const newKey = parsePairingHash(hash);
  if (!newKey) {
    await choiceDialog({
      title: "Invalid link",
      message: "This link is incomplete or invalid. Copy it again from Settings → Sync & devices on your other device.",
      choices: [{ value: "ok", label: "OK", variant: "primary" }],
    });
    return "invalid";
  }
  const newKeyB64 = toBase64Url(newKey);
  if (toBase64Url(app.vaultKey) === newKeyB64) return "same"; // already linked to this vault

  const fp = vaultFingerprint((await deriveVaultKeys(newKey)).vaultId);
  const meta = await app.db.getMeta();
  const local = await localDocs(app.vault, meta.welcomeDocId);
  const hasDocs = local === "docs";
  // The current vault can only be switched back to (re-downloaded) if it ever reached the relay.
  const canSwitchBack = local !== "empty" && hasSyncedBefore(meta);

  const message: (string | Node)[] = [
    h(
      "p",
      { class: "fp-warning" },
      h("strong", { text: "Only continue if you created this link. " }),
      "Anyone with it can read everything in the vault.",
    ),
    h("p", { class: "fp-pair-fp" }, "Vault fingerprint: ", fingerprintEl(fp), h("br"), h("span", { class: "fp-muted", text: "Confirm this matches Settings → Sync & devices on your other device." })),
  ];
  if (hasDocs) {
    message.push(
      h("p", { text: "This device already has documents:" }),
      h(
        "ul",
        { class: "fp-pair-options" },
        h("li", {}, h("strong", { text: "Merge" }), " — combine them with the linked vault."),
        h("li", {}, h("strong", { text: "Replace" }), " — delete local documents and use only the linked vault."),
      ),
      canSwitchBack
        ? h("p", { class: "fp-muted", text: "You can switch back to your current vault later in Settings → Sync & devices." })
        : h("p", { class: "fp-warning", text: "Local documents haven't been synced — Replace deletes them permanently. Export a backup in Settings first if unsure." }),
    );
  }

  const choice = await choiceDialog<"cancel" | "link" | "merge" | "replace">({
    title: "Link this device?",
    className: "fp-pair-dialog",
    message,
    choices: hasDocs
      ? [
          { value: "cancel", label: "Cancel" },
          { value: "replace", label: "Replace", variant: "danger" },
          { value: "merge", label: "Merge" },
        ]
      : [
          { value: "cancel", label: "Cancel" },
          { value: "link", label: "Link device" },
        ],
    defaultValue: "cancel",
  });
  if (!choice || choice === "cancel") return "cancelled";
  // A device without documents has nothing worth switching back to.
  return { kind: "pair", vaultKey: newKeyB64, mode: choice, keepPrevious: canSwitchBack };
}

/** What the pairing flow needs from the app shell. */
export type LinkApp = Pick<AppContext, "vault" | "vaultKey" | "keys" | "db" | "sync" | "setSyncEnabled" | "changeVault" | "toast">;

/**
 * The one device-link flow, shared by an opened `#pair=` link (boot), Paste link and Scan QR code: always-confirm
 * dialog (askPairing), then the vault change runs in the leader tab (changeVault) and every tab reloads.
 */
export async function linkDevice(
  app: LinkApp,
  hash: string,
  onLinking?: () => void,
): Promise<"linked" | "invalid" | "same" | "cancelled"> {
  const res = await askPairing(app, hash);
  if (typeof res === "object") {
    onLinking?.();
    await app.changeVault?.(res); // reloads every tab on success
    return "linked";
  }
  if (res === "cancelled") app.toast("Linking cancelled.");
  else if (res === "same") app.toast(ALREADY_LINKED);
  return res;
}

export const ALREADY_LINKED = "Already linked to this vault.";

/* ---------------- Unified "Link a device" dialog ---------------- */

/** The unified Link a device dialog (Show QR & link / Scan or paste) lives in its own chunk, loaded on first use. */
export function openLinkDialog(app: LinkApp, opts?: { tab?: "share" | "join" }): void {
  import("./link-device").then(
    (m) => m.openLinkDialog(app, opts),
    (err) => {
      console.warn("[foxpad] couldn't load device linking", err);
      app.toast(navigator.onLine === false ? "Connect to the internet to link a device." : "Couldn't load device linking.");
    },
  );
}

/**
 * Performs a vault-key change on storage. Leader tab only, with sync already stopped; closes `vault`. The caller
 * then tells every tab to reload.
 */
export async function applyVaultChange(ctx: { db: FoxpadDB; vault: Vault }, op: VaultChange): Promise<void> {
  const { db, vault } = ctx;
  const meta = await db.getMeta();
  if (op.kind === "switch-back") {
    const prev = meta.previousVaultKey;
    await vault.close();
    if (prev && prev !== meta.vaultKey) await resetToVault(db, meta, prev, meta.vaultKey);
    return;
  }
  const previousVaultKey = op.keepPrevious ? meta.vaultKey : meta.previousVaultKey;
  if (op.mode === "merge") {
    // Don't upload an untouched first-run Welcome doc: the other vault has its own.
    const welcome = meta.welcomeDocId;
    if (welcome && (await isUntouchedWelcome(vault, welcome).catch(() => false))) await vault.purgeDoc(welcome);
    await vault.close();
    // Local docs stay; syncedOnce=false makes the sync client push every doc's full state into the new vault.
    await db.setMeta({
      vaultKey: op.vaultKey,
      previousVaultKey,
      lastSeenSeq: 0,
      syncedOnce: false,
      syncEnabled: true,
      taintedDocs: undefined,
      welcomeDocId: undefined,
      // Purges were for the old vault's relay (the dropped Welcome doc never reached the new one).
      pendingPurges: undefined,
    });
    return;
  }
  await vault.close({ discard: true });
  await resetToVault(db, meta, op.vaultKey, previousVaultKey);
}

/** "empty", "welcome" (only the first-run Welcome doc, never edited) or "docs". */
async function localDocs(vault: Vault, welcomeDocId: string | undefined): Promise<"empty" | "welcome" | "docs"> {
  const docs = vault.listDocs({ includeDeleted: true });
  if (docs.length === 0) return "empty";
  if (docs.length === 1 && docs[0].id === welcomeDocId && (await isUntouchedWelcome(vault, docs[0].id).catch(() => false))) {
    return "welcome";
  }
  return "docs";
}

/* ================================================================================================
 * Settings panel
 * ============================================================================================== */

let settingsOpen: DialogHandle | null = null;

const STATUS_LABEL: Record<SyncStatus, string> = {
  local: "Off — documents stay on this device",
  connecting: "Connecting…",
  syncing: "Syncing…",
  synced: "Synced",
  offline: "Offline — saved locally, will sync when online",
  error: "Sync error — retrying…",
};

function section(title: string, ...children: (Node | string | null | false)[]): HTMLElement {
  return h("section", { class: "fp-settings-section" }, h("h3", { text: title }), ...children);
}

function btn(label: string, variant: "" | "primary" | "danger" = "", onClick?: () => void): HTMLButtonElement {
  const b = h("button", { type: "button", class: `fp-btn${variant ? ` fp-btn-${variant}` : ""}`, text: label });
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

export function openSettings(app: AppContext): void {
  if (settingsOpen && !settingsOpen.closed) {
    settingsOpen.el.focus();
    return;
  }
  const d = openDialog({ title: "Settings", className: "fp-settings" });
  settingsOpen = d;
  d.onClose(() => {
    if (settingsOpen === d) settingsOpen = null;
  });

  d.body.append(
    appearanceSection(app),
    editorSection(app),
    syncSection(app, d),
    backupSection(app),
    publishingSection(app, d),
    aboutSection(),
  );
}

/* ---------------- Appearance ---------------- */

function radioGroup<T extends string>(
  name: string,
  legend: string,
  options: { value: T; label: string }[],
  onChange: (v: T) => void,
): { el: HTMLElement; set(v: T): void } {
  const fs = h("fieldset", { class: "fp-field fp-radio-group" }, h("legend", { text: legend }));
  const inputs: HTMLInputElement[] = [];
  for (const o of options) {
    const input = h("input", { type: "radio", name, value: o.value });
    input.addEventListener("change", () => input.checked && onChange(o.value));
    inputs.push(input);
    fs.append(h("label", { class: "fp-radio" }, input, " ", o.label));
  }
  return {
    el: fs,
    set(v) {
      for (const i of inputs) i.checked = i.value === v;
    },
  };
}

function appearanceSection(app: AppContext): HTMLElement {
  const theme = radioGroup<Theme>(
    "fp-theme",
    "Theme",
    [
      { value: "system", label: "System" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ],
    (v) => app.setTheme(v),
  );
  const font = radioGroup<FontChoice>(
    "fp-font",
    "Document font",
    [
      { value: "sans", label: "Sans-serif" },
      { value: "serif", label: "Serif" },
      { value: "system", label: "System UI" },
    ],
    (v) => app.setFont(v),
  );
  theme.set("system");
  font.set("sans");
  void app.db
    .getMeta()
    .then((m) => {
      theme.set(m.theme ?? "system");
      font.set(m.font ?? "sans");
    })
    .catch(() => undefined);
  return section("Appearance", theme.el, font.el);
}

/* ---------------- Editor ---------------- */

function editorSection(app: AppContext): HTMLElement {
  const input = h("input", { type: "checkbox", id: "fp-vim-mode" });
  input.addEventListener("change", () => app.setVimMode(input.checked));
  const punctInput = h("input", { type: "checkbox", id: "fp-auto-punctuation" });
  punctInput.addEventListener("change", () => app.setAutoPunctuation(punctInput.checked));
  const wordCountInput = h("input", { type: "checkbox", id: "fp-word-count" });
  wordCountInput.addEventListener("change", () => app.setWordCount(wordCountInput.checked));
  void app.db
    .getMeta()
    .then((m) => {
      input.checked = !!m.vimMode;
      punctInput.checked = !!m.autoPunctuation;
      wordCountInput.checked = m.wordCount !== false;
    })
    .catch(() => undefined);
  const label = h(
    "label",
    { class: "fp-toggle", for: "fp-vim-mode" },
    input,
    h(
      "span",
      {},
      h("strong", { text: "Vim mode" }),
      h("br"),
      h("span", {
        class: "fp-muted",
        text: "Modal keyboard editing (Normal, Insert, Visual). Press Esc or Ctrl+[ to return to Normal mode.",
      }),
    ),
  );
  const punctLabel = h(
    "label",
    { class: "fp-toggle", for: "fp-auto-punctuation" },
    punctInput,
    h(
      "span",
      {},
      h("strong", { text: "Auto punctuation" }),
      h("br"),
      h("span", {
        class: "fp-muted",
        text: "Replace straight quotes with curly quotes, -- / --- with en / em dashes, ... with ellipses, arrows, and symbols outside code. Press Backspace to undo.",
      }),
    ),
  );
  const wordCountLabel = h(
    "label",
    { class: "fp-toggle", for: "fp-word-count" },
    wordCountInput,
    h(
      "span",
      {},
      h("strong", { text: "Word count" }),
      h("br"),
      h("span", {
        class: "fp-muted",
        text: "Show the word and character count in the corner while editing.",
      }),
    ),
  );
  return section("Editor", label, punctLabel, wordCountLabel);
}

/* ---------------- Sync & devices ---------------- */

export async function copyText(text: string, fallbackInput?: HTMLInputElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!fallbackInput) return false;
    fallbackInput.focus();
    fallbackInput.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    }
  }
}

function syncSection(app: AppContext, d: DialogHandle): HTMLElement {
  const statusText = h("span", { class: "fp-sync-status-text" });
  const dot = h("span", { class: "fp-sync-dot", "aria-hidden": "true" });
  const statusRow = h("p", { class: "fp-sync-status", role: "status" }, dot, statusText);
  /** Action row + helper text, re-rendered when sync flips between on and off. */
  const controls = h("div", { class: "fp-sync-controls" });
  let syncedBefore = false;
  let shown: "on" | "off" | null = null;

  const openLink = () => openLinkDialog(app, { tab: "share" });

  const renderControls = () => {
    const state = app.sync?.status === "local" ? "off" : "on";
    if (state === shown) return;
    shown = state;
    if (state === "on") {
      const linkBtn = btn("Link a device…", "primary", openLink);
      const stop = btn("Stop syncing", "", () => void stopSync());
      controls.replaceChildren(h("div", { class: "fp-row" }, linkBtn, stop));
    } else {
      const children: Node[] = [];
      if (syncedBefore && app.setSyncEnabled) {
        const resume = btn("Turn sync on", "primary", () => {
          void app.setSyncEnabled?.(true).catch((err) => {
            console.error(err);
            app.toast("Couldn't turn sync on.");
          });
        });
        const linkBtn = btn("Link a device…", "", openLink);
        children.push(h("div", { class: "fp-row" }, resume, linkBtn));
      } else {
        const linkBtn = btn("Link a device…", "primary", openLink);
        children.push(h("div", { class: "fp-row" }, linkBtn));
      }
      children.push(
        h("p", {
          class: "fp-muted",
          text: syncedBefore
            ? "Changes stay local until you turn sync back on."
            : "Nothing leaves this device until you link another.",
        }),
      );
      controls.replaceChildren(...children);
    }
  };

  const setStatus = (s: SyncStatus | null) => {
    statusText.textContent = s ? STATUS_LABEL[s] ?? s : STATUS_LABEL.local;
    dot.dataset.status = s ?? "local";
    renderControls();
  };
  setStatus(app.sync?.status ?? null);
  if (app.sync) d.onClose(app.sync.onStatus(setStatus));

  const stopSync = async () => {
    const ok = await confirmDialog({
      title: "Stop syncing?",
      message:
        "Edits on this device will stay local and won't sync with your other devices. " +
        "Nothing is deleted — turn sync back on anytime to catch up.",
      confirmLabel: "Stop syncing",
    });
    if (!ok || d.closed) return;
    syncedBefore = true;
    try {
      await app.setSyncEnabled?.(false);
    } catch (err) {
      console.error(err);
      app.toast("Couldn't turn sync off.");
    }
  };

  const fingerprintRow = h(
    "p",
    { class: "fp-vault-fp" },
    "Vault fingerprint: ",
    fingerprintEl(vaultFingerprint(app.keys.vaultId)),
    h("span", { class: "fp-muted", text: " — same on every linked device." }),
  );
  const previous = h("div", { class: "fp-prev-vault" });
  previous.hidden = true;
  void app.db
    .getMeta()
    .then(async (m) => {
      if (hasSyncedBefore(m) && !syncedBefore && !d.closed) {
        syncedBefore = true;
        shown = null;
        renderControls();
      }
      const prev = m.previousVaultKey;
      if (!prev || prev === m.vaultKey || d.closed) return;
      const prevFp = vaultFingerprint((await deriveVaultKeys(fromBase64Url(prev))).vaultId);
      const sw = btn("Switch back…", "", () => void switchBack(app, prev, prevFp));
      previous.append(
        h("span", { class: "fp-muted" }, "Previous vault: ", fingerprintEl(prevFp)),
        sw,
      );
      previous.hidden = false;
    })
    .catch(() => undefined);

  return section("Sync & devices", statusRow, fingerprintRow, controls, previous);
}

/** Points this device back at the vault it used before pairing (local copy re-downloaded from the relay). */
async function switchBack(app: AppContext, prevKey: string, prevFp: string): Promise<void> {
  const unsynced = app.sync?.status !== "synced";
  const ok = await confirmDialog({
    title: "Switch back to previous vault?",
    message:
      `Switch this device back to vault ${prevFp} and download its documents. ` +
      "Anything in the current vault stays on your other devices." +
      (unsynced ? " Unsynced changes on this device will be lost." : ""),
    confirmLabel: "Switch back",
    danger: true,
  });
  if (!ok) return;
  if (!app.changeVault) return;
  await app.changeVault({ kind: "switch-back" });
}

/* ---------------- Backup ---------------- */

function safeName(title: string): string {
  let base = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim();
  if (!base) base = "Untitled";
  if (base.length > 100) base = base.slice(0, 100).trimEnd();
  return base;
}

function isoDay(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Builds the backup zip (exported for tests/other callers). */
export async function buildBackupZip(app: Pick<AppContext, "vault" | "docMarkdown">): Promise<Uint8Array> {
  const used = new Set<string>();
  const files: { name: string; data: string; date: Date }[] = [];
  const docs = app.vault.listDocs({ includeDeleted: true });
  const activeDocs = docs.filter((d) => d.deletedAt === null);
  for (const meta of docs) {
    // Nested docs go under folders named after their active ancestors (the parent itself is still <Parent>.md).
    const dir =
      meta.deletedAt !== null
        ? "trash/"
        : ancestorPath(meta.id, activeDocs, docs)
            .map((t) => `${safeName(t)}/`)
            .join("");
    const base = safeName(meta.title);
    let name = `${dir}${base}.md`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${dir}${base} (${n}).md`;
    used.add(name.toLowerCase());
    files.push({ name, data: await app.docMarkdown(meta.id), date: new Date(meta.updatedAt) });
  }
  return createZip(files);
}

function backupSection(app: AppContext): HTMLElement {
  const msg = h("p", { class: "fp-inline-msg", role: "status" });
  const exportBtn = btn("Export all (.zip)", "primary", async () => {
    exportBtn.disabled = true;
    msg.textContent = "Exporting…";
    try {
      const zip = await buildBackupZip(app);
      downloadBlob(`foxpad-backup-${isoDay()}.zip`, new Blob([zip as BlobPart], { type: "application/zip" }));
      const n = app.vault.listDocs({ includeDeleted: true }).length;
      msg.textContent = `Exported ${n} document${n === 1 ? "" : "s"}.`;
    } catch (err) {
      console.error(err);
      msg.textContent = "Export failed.";
    } finally {
      exportBtn.disabled = false;
    }
  });
  const importBtn = btn("Import .md…", "", async () => {
    const files = await pickMarkdownFiles();
    if (!files.length) return;
    importBtn.disabled = true;
    let ok = 0;
    let lastId: string | null = null;
    try {
      for (const f of files) {
        try {
          const text = await f.text();
          const { title, body } = splitTitleFromMarkdown(text, f.name);
          const id = await app.vault.createDoc({ title });
          const ydoc = await app.vault.openDoc(id);
          markdownIntoYDoc(body, ydoc);
          if (id !== app.activeDocId()) app.vault.closeDoc(id);
          lastId = id;
          ok++;
        } catch (err) {
          console.error("import failed", f.name, err);
        }
      }
    } finally {
      importBtn.disabled = false;
    }
    msg.textContent =
      ok === files.length
        ? `Imported ${ok} document${ok === 1 ? "" : "s"}.`
        : `Imported ${ok} of ${files.length} files.`;
    if (lastId) app.toast(`Imported ${ok} document${ok === 1 ? "" : "s"}.`);
  });
  return section(
    "Backup",
    h("p", { class: "fp-muted", text: "Export all documents as a Markdown zip (including trash), or import .md files." }),
    h("div", { class: "fp-row" }, exportBtn, importBtn),
    msg,
  );
}

/* ---------------- Publishing list ---------------- */

function publishingSection(app: AppContext, d: DialogHandle): HTMLElement {
  const list = h("ul", { class: "fp-publish-list" });
  const empty = h("p", { class: "fp-muted", text: "No published documents yet." });
  const msg = h("p", { class: "fp-inline-msg", role: "status" });
  const render = () => {
    const docs = app.vault.listDocs({ includeDeleted: true }).filter((m) => m.publishedSlug);
    list.replaceChildren(...docs.map((m) => publishedItem(app, m, msg)));
    empty.hidden = docs.length > 0;
    list.hidden = docs.length === 0;
  };
  render();
  d.onClose(app.vault.onCatalogChange(render));
  return section("Publishing", empty, list, msg);
}

function publishedItem(app: AppContext, meta: DocMeta, msg: HTMLElement): HTMLElement {
  const url = publishedUrl(meta);
  const kindLabel = meta.publishKind === "public" ? "Public page" : "Private link";
  const title = h("span", { class: "fp-publish-title", text: meta.title + (meta.deletedAt !== null ? " (in trash)" : "") });
  const link = url
    ? h("a", { class: "fp-publish-url", href: url, target: "_blank", rel: "noopener noreferrer", text: url.replace(/#.*$/, meta.publishKind === "private" ? "#…" : "") })
    : h("span", { class: "fp-muted", text: "Link unavailable" });
  const copy = btn("Copy", "", async () => {
    if (url) msg.textContent = (await copyText(url)) ? "Copied." : "Copy failed.";
  });
  copy.disabled = !url;
  const manage = btn("Manage…", "", () => openPublishDialog(app, meta.id));
  const unpub = btn("Unpublish", "danger", async () => {
    if (!(await confirmDialog({ title: "Unpublish?", message: `The link for “${meta.title}” will stop working.`, confirmLabel: "Unpublish", danger: true }))) return;
    unpub.disabled = true;
    try {
      await unpublishDoc(app, meta.id);
      msg.textContent = `Unpublished “${meta.title}”.`;
    } catch (err) {
      msg.textContent = (err as Error).message || "Unpublish failed.";
      unpub.disabled = false;
    }
  });
  return h(
    "li",
    { class: "fp-publish-item" },
    h("div", { class: "fp-publish-meta" }, title, h("span", { class: `fp-badge fp-badge-${meta.publishKind}`, text: kindLabel }), link),
    h("div", { class: "fp-row" }, copy, manage, unpub),
  );
}

/* ---------------- About ---------------- */

function aboutSection(): HTMLElement {
  return section(
    "About",
    h("p", {}, h("strong", { text: "Foxpad" }), ` ${APP_VERSION}`),
    h(
      "p",
      { class: "fp-muted" },
      "Offline-first Markdown editor. Sync and private links are end-to-end encrypted — the server never sees your content or keys. Only public pages are rendered on the server.",
    ),
    h("p", { class: "fp-muted" }, "Released under the MIT license. ",
      h("a", {
        href: "https://github.com/hizkifw/foxpad",
        target: "_blank",
        rel: "noopener noreferrer",
        text: "Source on GitHub",
      }),
      ".",
    ),
  );
}

/* ================================================================================================
 * Publish dialog
 * ============================================================================================== */

const KIND_INFO: Record<PublishKind, { label: string; desc: string }> = {
  private: {
    label: "Private link",
    desc: "End-to-end encrypted. Anyone with the link can read it; the server cannot.",
  },
  public: {
    label: "Public page",
    desc: "Readable by anyone with the link. Content is sent to the server to render.",
  },
};

export function openPublishDialog(app: AppContext, docId: string): void {
  const initial = app.vault.getMeta(docId);
  if (!initial) {
    app.toast("Document not found.");
    return;
  }
  const d = openDialog({ title: "Publish", className: "fp-publish-dialog" });
  let selected: PublishKind = initial.publishKind ?? "private";
  let busy = false;
  let message = "";
  let messageKind: "info" | "error" = "info";
  let lastFocus: string | null = null;

  const run = async (label: string, fn: () => Promise<string>) => {
    if (busy) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      message = "You're offline. Connect to publish or unpublish.";
      messageKind = "error";
      render();
      return;
    }
    busy = true;
    message = label;
    messageKind = "info";
    render();
    try {
      message = await fn();
      messageKind = "info";
    } catch (err) {
      console.error(err);
      message = (err as Error)?.message || "Something went wrong.";
      messageKind = "error";
    } finally {
      busy = false;
      if (!d.closed) render();
    }
  };

  const doPublish = (kind: PublishKind) =>
    run("Publishing…", async () => {
      const { url } = await publishDoc(app, docId, kind);
      const copied = await copyText(url).catch(() => false);
      return copied ? "Published — link copied." : "Published.";
    });

  const render = () => {
    const meta = app.vault.getMeta(docId);
    if (!meta) {
      d.close();
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    lastFocus = active && d.el.contains(active) ? active.dataset.focusKey ?? null : lastFocus;

    const children: Node[] = [h("p", { class: "fp-publish-doc" }, "Document: ", h("strong", { text: meta.title }))];
    const url = publishedUrl(meta);
    const isPublished = !!meta.publishedSlug && !!meta.publishKind;

    if (isPublished) {
      const input = h("input", { class: "fp-input fp-pair-url", type: "text", readonly: true, value: url ?? "", "aria-label": "Published link", spellcheck: "false" });
      const copy = btn("Copy", "", async () => {
        if (!url) return;
        message = (await copyText(url, input)) ? "Copied." : "Copy failed — select and copy manually.";
        messageKind = "info";
        render();
      });
      copy.dataset.focusKey = "copy";
      const open = h("a", { class: "fp-btn", href: url ?? "#", target: "_blank", rel: "noopener noreferrer", text: "Open" });
      const update = btn("Update", "primary", () => doPublish(meta.publishKind!));
      update.dataset.focusKey = "update";
      const unpub = btn("Unpublish", "danger", async () => {
        if (!(await confirmDialog({ title: "Unpublish?", message: "This link will stop working.", confirmLabel: "Unpublish", danger: true }))) return;
        await run("Unpublishing…", async () => {
          await unpublishDoc(app, docId);
          return "Unpublished.";
        });
      });
      unpub.dataset.focusKey = "unpublish";
      for (const b of [copy, update, unpub]) b.disabled = busy;
      children.push(
        h(
          "div",
          { class: "fp-publish-current" },
          h("p", {}, h("span", { class: `fp-badge fp-badge-${meta.publishKind}`, text: meta.publishKind === "public" ? "Public page" : "Private link" }), " Published"),
          h("div", { class: "fp-row" }, input, copy, open),
          h("p", { class: "fp-muted", text: "Edits aren't published automatically. Click Update to publish changes." }),
          h("div", { class: "fp-row" }, update, unpub),
        ),
      );
    }

    // Kind chooser
    const fs = h("fieldset", { class: "fp-field fp-publish-kinds" }, h("legend", { text: isPublished ? "Link type" : "Share as" }));
    for (const kind of ["private", "public"] as PublishKind[]) {
      const input = h("input", { type: "radio", name: `fp-publish-kind-${docId}`, value: kind });
      input.checked = selected === kind;
      input.disabled = busy;
      input.dataset.focusKey = `kind-${kind}`;
      input.addEventListener("change", () => {
        if (input.checked) {
          selected = kind;
          render();
        }
      });
      fs.append(
        h(
          "label",
          { class: "fp-publish-kind" },
          input,
          h("span", {}, h("strong", { text: KIND_INFO[kind].label }), h("br"), h("span", { class: "fp-muted", text: KIND_INFO[kind].desc })),
        ),
      );
    }
    children.push(fs);

    if (!isPublished) {
      const pub = btn(selected === "public" ? "Publish public page" : "Create private link", "primary", () => doPublish(selected));
      pub.dataset.focusKey = "publish";
      pub.disabled = busy;
      children.push(h("div", { class: "fp-row" }, pub));
    } else if (selected !== meta.publishKind) {
      const sw = btn(selected === "public" ? "Switch to public page" : "Switch to private link", "primary", () => doPublish(selected));
      sw.dataset.focusKey = "switch";
      sw.disabled = busy;
      children.push(
        h("p", { class: "fp-warning", text: "This creates a new link and disables the current one." }),
        h("div", { class: "fp-row" }, sw),
      );
    }

    children.push(h("p", { class: `fp-inline-msg${messageKind === "error" ? " fp-error" : ""}`, role: "status", "aria-live": "polite", text: message }));
    d.body.replaceChildren(...children);
    if (lastFocus) d.body.querySelector<HTMLElement>(`[data-focus-key="${lastFocus}"]`)?.focus();
  };

  render();
  d.onClose(
    app.vault.onCatalogChange(() => {
      if (!busy) render();
    }),
  );
}
