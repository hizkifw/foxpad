/**
 * Settings panel, device pairing (boot-time `#pair=` handling) and the publish dialog.
 */
import { encode as encodeQr } from "uqr";
import "../styles/settings.css";
import type { AppContext, FontChoice, Theme } from "../app-context";
import { buildPairingUrl, deriveVaultKeys, parsePairingHash } from "../crypto/e2ee";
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
      title: "Invalid device link",
      message: "This device link is incomplete or damaged. Open the link again from your other device's Settings → Sync.",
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
      h("strong", { text: "Only continue if you created this link yourself on your other device. " }),
      "Whoever made this link can read everything in the vault.",
    ),
    h("p", { class: "fp-pair-fp" }, "Vault fingerprint: ", fingerprintEl(fp), h("br"), h("span", { class: "fp-muted", text: "Check that your other device shows the same fingerprint in Settings → Sync." })),
  ];
  if (hasDocs) {
    message.push(
      h("p", { text: "This device already has documents. If you continue:" }),
      h(
        "ul",
        { class: "fp-pair-options" },
        h("li", {}, h("strong", { text: "Merge" }), " — keep the documents on this device and add them to the linked vault."),
        h("li", {}, h("strong", { text: "Replace" }), " — delete every document stored on this device and use only the linked vault."),
      ),
      canSwitchBack
        ? h("p", { class: "fp-muted", text: "You can switch back to this device's current vault later in Settings → Sync." })
        : h("p", { class: "fp-warning", text: "This device's documents have never been synced: Replace deletes them for good. Export a backup first (Settings → Backup) if unsure." }),
    );
  }

  const choice = await choiceDialog<"cancel" | "link" | "merge" | "replace">({
    title: "Link this device to another vault?",
    className: "fp-pair-dialog",
    message,
    choices: hasDocs
      ? [
          { value: "cancel", label: "Cancel" },
          { value: "replace", label: "Replace local docs", variant: "danger" },
          { value: "merge", label: "Merge local docs" },
        ]
      : [
          { value: "cancel", label: "Cancel" },
          { value: "link", label: "Link this device" },
        ],
    defaultValue: "cancel",
  });
  if (!choice || choice === "cancel") return "cancelled";
  // A device without documents has nothing worth switching back to.
  return { kind: "pair", vaultKey: newKeyB64, mode: choice, keepPrevious: canSwitchBack };
}

/** What the pairing flow needs from the app shell. */
export type LinkApp = Pick<AppContext, "vault" | "vaultKey" | "db" | "changeVault" | "toast">;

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
  if (res === "cancelled") app.toast("Device link cancelled. This device keeps its own documents.");
  else if (res === "same") app.toast(ALREADY_LINKED);
  return res;
}

export const ALREADY_LINKED = "This device is already linked to that vault.";

/* ---------------- Link this device (new device / installed app side) ---------------- */

/** Chooser, Paste link and the scanner launcher live in their own chunk (./link-device), loaded on first use. */
function linkUi(app: LinkApp, run: (m: typeof import("./link-device")) => unknown): void {
  import("./link-device").then(run, (err) => {
    console.warn("[foxpad] couldn't load device linking", err);
    app.toast(navigator.onLine === false ? "Linking a device needs a connection the first time." : "Couldn't load device linking.");
  });
}
/** "Link this device": chooser between Scan QR code and Paste link (palette, first-run hint). */
export const openLinkChooser = (app: LinkApp) => linkUi(app, (m) => m.openLinkChooser(app));
const openPasteLink = (app: LinkApp) => linkUi(app, (m) => m.openPasteLink(app));
const startScan = (app: LinkApp) => linkUi(app, (m) => m.startScan(app));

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
  local: "Sync: off on this device — documents stay on this device only.",
  connecting: "Connecting…",
  syncing: "Syncing…",
  synced: "Synced",
  offline: "Offline — changes are saved on this device and will sync later",
  error: "Sync error — retrying",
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

/* ---------------- Sync / Link device ---------------- */

async function copyText(text: string, fallbackInput?: HTMLInputElement): Promise<boolean> {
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

/** QR code as an SVG element (built via DOM APIs, no innerHTML). */
export function qrSvg(text: string, label = "QR code"): SVGSVGElement {
  const qr = encodeQr(text, { ecc: "M", border: 2 });
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${qr.size} ${qr.size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  svg.setAttribute("class", "fp-qr");
  const bg = document.createElementNS(NS, "rect");
  bg.setAttribute("width", String(qr.size));
  bg.setAttribute("height", String(qr.size));
  bg.setAttribute("fill", "#fff");
  let d = "";
  qr.data.forEach((row, y) => row.forEach((dark, x) => dark && (d += `M${x} ${y}h1v1h-1z`)));
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#000");
  svg.append(bg, path);
  return svg;
}

function syncSection(app: AppContext, d: DialogHandle): HTMLElement {
  const statusText = h("span", { class: "fp-sync-status-text" });
  const dot = h("span", { class: "fp-sync-dot", "aria-hidden": "true" });
  const statusRow = h("p", { class: "fp-sync-status", role: "status" }, dot, statusText);
  /** Sync on/off controls ("Stop syncing" / "Turn sync back on"), re-rendered when the status flips. */
  const controls = h("div", { class: "fp-sync-controls" });
  let syncedBefore = false;
  let shown: "on" | "off" | null = null;

  const warning = h(
    "p",
    { class: "fp-warning" },
    h("strong", { text: "Keep this link private. " }),
    "Anyone with it gets full access to all your documents. Open it (or scan the QR code) on your other device to sync both devices end-to-end encrypted.",
  );
  const reveal = h("div", { class: "fp-pair-reveal" });
  const showBtn = btn("Show link", "", () => void showLink());
  reveal.append(showBtn);
  const scanBtn = btn("Scan QR code", "", () => startScan(app));
  const pasteBtn = btn("Paste link", "", () => openPasteLink(app));
  const linkBlock = h(
    "div",
    { class: "fp-link-device" },
    h("h4", { text: "Link another device" }),
    h(
      "p",
      { class: "fp-muted fp-linkdev-roles" },
      h("strong", { text: "On the device that has your docs:" }),
      " Show link. ",
      h("strong", { text: "On the new device (or the installed app):" }),
      " Scan QR code or Paste link.",
    ),
    h("div", { class: "fp-linkdev-give" }, h("h5", { text: "This device has the docs" }), warning, reveal),
    h(
      "div",
      { class: "fp-linkdev-take" },
      h("h5", { text: "This is the new device" }),
      h("div", { class: "fp-row" }, scanBtn, pasteBtn),
    ),
  );
  // While sync is off, the link flow sits behind a call to action.
  const linkCta = btn("Link a device…", "primary", () => {
    linkCta.hidden = true;
    linkBlock.hidden = false;
    showBtn.focus();
  });
  linkCta.classList.add("fp-link-cta");

  const renderControls = () => {
    const state = app.sync?.status === "local" ? "off" : "on";
    if (state === shown) return;
    shown = state;
    if (state === "on") {
      const stop = btn("Stop syncing on this device", "", () => void stopSync());
      controls.replaceChildren(h("div", { class: "fp-row" }, stop));
      linkCta.hidden = true;
      linkBlock.hidden = false;
    } else {
      const children: Node[] = [];
      if (syncedBefore && app.setSyncEnabled) {
        const resume = btn("Turn sync back on", "primary", () => {
          void app.setSyncEnabled?.(true).catch((err) => {
            console.error(err);
            app.toast("Couldn't turn on sync on this device.");
          });
        });
        linkCta.classList.remove("fp-btn-primary");
        children.push(h("div", { class: "fp-row" }, linkCta, resume));
      } else {
        children.push(h("div", { class: "fp-row" }, linkCta));
      }
      children.push(
        h("p", {
          class: "fp-muted",
          text: syncedBefore
            ? "Changes made here stay on this device until you turn sync back on."
            : "Nothing is sent to the sync server until you link a device.",
        }),
      );
      controls.replaceChildren(...children);
      // Keep an already revealed link visible (Show link turns sync on).
      if (!reveal.querySelector(".fp-qr-box")) {
        linkCta.hidden = false;
        linkBlock.hidden = true;
      }
    }
  };

  const setStatus = (s: SyncStatus | null) => {
    statusText.textContent = s ? STATUS_LABEL[s] ?? s : "Sync is not configured — documents are stored on this device only.";
    dot.dataset.status = s ?? "local";
    renderControls();
  };
  setStatus(app.sync?.status ?? null);
  if (app.sync) d.onClose(app.sync.onStatus(setStatus));

  const stopSync = async () => {
    const ok = await confirmDialog({
      title: "Stop syncing on this device?",
      message:
        "This device will stop talking to the sync server. Changes made here will no longer reach your other devices, " +
        "and their changes won't arrive here, until you turn sync back on. Nothing is deleted: when you turn it back on, " +
        "this device catches up where it left off.",
      confirmLabel: "Stop syncing",
    });
    if (!ok || d.closed) return;
    syncedBefore = true;
    reveal.replaceChildren(showBtn);
    try {
      await app.setSyncEnabled?.(false);
    } catch (err) {
      console.error(err);
      app.toast("Couldn't turn off sync on this device.");
    }
  };

  const showLink = async () => {
    // The other device pulls this vault from the relay, so this device has to upload it: sync turns on.
    if (app.sync?.status === "local") {
      try {
        await app.setSyncEnabled?.(true);
      } catch (err) {
        console.error(err);
        app.toast("Couldn't turn on sync on this device.");
        return;
      }
    }
    if (d.closed) return;
    const url = buildPairingUrl(location.origin, app.vaultKey);
    const input = h("input", {
      class: "fp-input fp-pair-url",
      type: "text",
      readonly: true,
      value: url,
      "aria-label": "Device link",
      spellcheck: "false",
      autocomplete: "off",
    });
    const msg = h("span", { class: "fp-inline-msg", role: "status" });
    const copy = btn("Copy link", "primary", async () => {
      msg.textContent = (await copyText(url, input)) ? "Copied." : "Copy failed — select the link and copy it manually.";
    });
    const hide = btn("Hide", "", () => {
      reveal.replaceChildren(showBtn);
      showBtn.focus();
    });
    reveal.replaceChildren(
      h("div", { class: "fp-qr-box" }, qrSvg(url, "QR code of the device link")),
      h("div", { class: "fp-row" }, input, copy, hide),
      h("p", { class: "fp-muted fp-pair-hint", text: "Anyone who sees this link can read all your docs." }),
      h("p", { class: "fp-muted fp-ios-note", text: "On iPhone, the Home Screen app can't open links — scan this code from inside the app instead." }),
      msg,
    );
    copy.focus();
  };

  const fingerprintRow = h(
    "p",
    { class: "fp-vault-fp" },
    "Vault fingerprint: ",
    fingerprintEl(vaultFingerprint(app.keys.vaultId)),
    h("span", { class: "fp-muted", text: " — the same on every linked device." }),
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
      const sw = btn("Switch back to previous vault…", "", () => void switchBack(app, prev, prevFp));
      previous.append(
        h("h4", { text: "Previous vault" }),
        h("p", { class: "fp-muted" }, "Before it was linked, this device used vault ", fingerprintEl(prevFp), "."),
        h("div", { class: "fp-row" }, sw),
      );
      previous.hidden = false;
    })
    .catch(() => undefined);

  return section("Sync & linked devices", statusRow, fingerprintRow, controls, linkBlock, previous);
}

/** Points this device back at the vault it used before pairing (local copy re-downloaded from the relay). */
async function switchBack(app: AppContext, prevKey: string, prevFp: string): Promise<void> {
  const unsynced = app.sync?.status !== "synced";
  const ok = await confirmDialog({
    title: "Switch back to previous vault?",
    message:
      `This device will leave the current vault and use vault ${prevFp} again, downloading its documents from the server. ` +
      "Documents that were merged into the current vault stay in the current vault (on your other devices) and won't be on this device afterwards." +
      (unsynced ? " Warning: this device has changes that haven't synced yet; they will be lost." : ""),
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
  for (const meta of docs) {
    const dir = meta.deletedAt !== null ? "trash/" : "";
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
  const exportBtn = btn("Export all as .zip", "primary", async () => {
    exportBtn.disabled = true;
    msg.textContent = "Preparing backup…";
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
  const importBtn = btn("Import .md files…", "", async () => {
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
    msg.textContent = `Imported ${ok} of ${files.length} file${files.length === 1 ? "" : "s"}.`;
    if (lastId) app.toast(`Imported ${ok} document${ok === 1 ? "" : "s"}`);
  });
  return section(
    "Backup",
    h("p", { class: "fp-muted", text: "Download every document as Markdown (trashed ones go in a trash/ folder), or import Markdown files." }),
    h("div", { class: "fp-row" }, exportBtn, importBtn),
    msg,
  );
}

/* ---------------- Publishing list ---------------- */

function publishingSection(app: AppContext, d: DialogHandle): HTMLElement {
  const list = h("ul", { class: "fp-publish-list" });
  const empty = h("p", { class: "fp-muted", text: "No published documents. Use “Publish” on a document to share it." });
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
    : h("span", { class: "fp-muted", text: "(link unavailable on this device)" });
  const copy = btn("Copy", "", async () => {
    if (url) msg.textContent = (await copyText(url)) ? "Link copied." : "Copy failed.";
  });
  copy.disabled = !url;
  const manage = btn("Manage…", "", () => openPublishDialog(app, meta.id));
  const unpub = btn("Unpublish", "danger", async () => {
    if (!(await confirmDialog({ title: "Unpublish?", message: `“${meta.title}” will no longer be reachable at its link.`, confirmLabel: "Unpublish", danger: true }))) return;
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
      "Your documents live on your devices and work offline. Sync is end-to-end encrypted: the server only stores ciphertext and never sees your vault key or your documents. ",
      "Private links are encrypted too — their key stays in the part of the URL after #, which browsers never send to the server. ",
      "Public pages are the exception: their content is sent to and rendered by the server so anyone can read it.",
    ),
  );
}

/* ================================================================================================
 * Publish dialog
 * ============================================================================================== */

const KIND_INFO: Record<PublishKind, { label: string; desc: string }> = {
  private: {
    label: "Private link (end-to-end encrypted)",
    desc: "Encrypted on this device. The decryption key is only in the link (after #), so the server can't read it. Anyone you give the link to can read it.",
  },
  public: {
    label: "Public page",
    desc: "Anyone with the link can read it. The server renders the page, so its content is visible to the server (Cloudflare).",
  },
};

export function openPublishDialog(app: AppContext, docId: string): void {
  const initial = app.vault.getMeta(docId);
  if (!initial) {
    app.toast("Document not found");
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
      message = "You're offline. Connect to the internet to publish or unpublish.";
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
      await copyText(url).catch(() => false);
      return kind === "private" ? "Published. Private link ready (copied if your browser allowed it)." : "Published. Link ready (copied if your browser allowed it).";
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
        message = (await copyText(url, input)) ? "Link copied." : "Copy failed — select the link and copy it manually.";
        messageKind = "info";
        render();
      });
      copy.dataset.focusKey = "copy";
      const open = h("a", { class: "fp-btn", href: url ?? "#", target: "_blank", rel: "noopener noreferrer", text: "Open" });
      const update = btn("Update now", "primary", () => doPublish(meta.publishKind!));
      update.dataset.focusKey = "update";
      const unpub = btn("Unpublish", "danger", async () => {
        if (!(await confirmDialog({ title: "Unpublish?", message: "The link will stop working for everyone.", confirmLabel: "Unpublish", danger: true }))) return;
        await run("Unpublishing…", async () => {
          await unpublishDoc(app, docId);
          return "Unpublished. The link no longer works.";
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
          h("p", { class: "fp-muted", text: "Published copies don't change automatically. Use “Update now” after editing." }),
          h("div", { class: "fp-row" }, update, unpub),
        ),
      );
    }

    // Kind chooser
    const fs = h("fieldset", { class: "fp-field fp-publish-kinds" }, h("legend", { text: isPublished ? "Change link type" : "How do you want to share it?" }));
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
        h("p", { class: "fp-warning", text: "Switching creates a new link. The current link will stop working." }),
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
