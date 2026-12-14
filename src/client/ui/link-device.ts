/**
 * Unified "Link a device" dialog (loaded on demand in its own chunk).
 *
 * Combines both sides of device pairing in one calm, two-tab flow:
 * - "Show QR & link": reveals this device's QR code, copyable link, and vault fingerprint (turns sync on only when
 *   the user explicitly clicks "Show link").
 * - "Scan or paste": launches the inline camera QR scanner (its own further lazy chunk `./qr-scan`) or accepts a
 *   pasted device link right below it — no bouncing between multiple dialogs.
 *
 * Both join paths end in `settings.ts` `linkDevice`, the same confirmation flow as opening a `#pair=` URL.
 */
import { encode as encodeQr } from "uqr";
import "../styles/link-device.css";
import { toBase64Url } from "../../shared/base64";
import { buildPairingUrl } from "../crypto/e2ee";
import { h, openDialog, type DialogHandle } from "./dialog";
import { parsePairingInput } from "./pairing-input";
import type { ScannerHandle } from "./qr-scan";
import { ALREADY_LINKED, copyText, linkDevice, vaultFingerprint, type LinkApp } from "./settings";

export type LinkTab = "share" | "join";

export interface LinkDialogOptions {
  tab?: LinkTab;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function btn(label: string, variant: "" | "primary", onClick?: () => void): HTMLButtonElement {
  const b = h("button", { type: "button", class: `fp-btn${variant ? ` fp-btn-${variant}` : ""}`, text: label });
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

/** Small 18x18 stroke icon for the Scan QR button. */
function scanIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("fp-icon");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", "M3 7V4.5A1.5 1.5 0 0 1 4.5 3H7M13 3h2.5A1.5 1.5 0 0 1 17 4.5V7M17 13v2.5a1.5 1.5 0 0 1-1.5 1.5H13M7 17H4.5A1.5 1.5 0 0 1 3 15.5V13M6.5 10h7");
  svg.append(p);
  return svg;
}

/** QR code as an SVG element (built via DOM APIs, no innerHTML). */
export function qrSvg(text: string, label = "QR code"): SVGSVGElement {
  const qr = encodeQr(text, { ecc: "M", border: 2 });
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${qr.size} ${qr.size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  svg.setAttribute("class", "fp-qr");
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(qr.size));
  bg.setAttribute("height", String(qr.size));
  bg.setAttribute("fill", "#fff");
  let d = "";
  qr.data.forEach((row, y) => row.forEach((dark, x) => dark && (d += `M${x} ${y}h1v1h-1z`)));
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#000");
  svg.append(bg, path);
  return svg;
}

const pairHashOf = (key: Uint8Array) => `#pair=${toBase64Url(key)}`;
const isCurrentVault = (app: LinkApp, key: Uint8Array) => toBase64Url(key) === toBase64Url(app.vaultKey);

let activeHandle: { dialog: DialogHandle; selectTab(tab: LinkTab): void } | null = null;

/** Opens the unified "Link a device" dialog (defaults to `share` or `join`). */
export function openLinkDialog(app: LinkApp, opts: LinkDialogOptions = {}): void {
  const initialTab: LinkTab = opts.tab ?? "share";
  if (activeHandle && !activeHandle.dialog.closed) {
    if (opts.tab) activeHandle.selectTab(opts.tab);
    activeHandle.dialog.el.focus();
    return;
  }

  let scanner: ScannerHandle | null = null;
  let scanLoadId = 0;

  /* ---------- Tabs ---------- */
  const shareTab = h("button", {
    type: "button",
    role: "tab",
    id: "fp-link-tab-share",
    class: "fp-linkdev-tab",
    "data-tab": "share",
    "aria-controls": "fp-link-panel-share",
    text: "Show QR & link",
  });
  const joinTab = h("button", {
    type: "button",
    role: "tab",
    id: "fp-link-tab-join",
    class: "fp-linkdev-tab",
    "data-tab": "join",
    "aria-controls": "fp-link-panel-join",
    text: "Scan or paste",
  });
  const tablist = h("div", { class: "fp-linkdev-tabs", role: "tablist", "aria-label": "Link a device" }, shareTab, joinTab);

  /* ---------- Share panel ("Show QR & link") ---------- */
  const warning = h(
    "p",
    { class: "fp-warning" },
    h("strong", { text: "Keep this link private. " }),
    "Anyone with it can read all your documents.",
  );
  const fpRow = h(
    "p",
    { class: "fp-vault-fp" },
    "Vault fingerprint: ",
    h("code", { class: "fp-fingerprint", text: vaultFingerprint(app.keys.vaultId) }),
  );
  const reveal = h("div", { class: "fp-pair-reveal" });
  const showBtn = btn("Show link", "primary", () => void showLink());
  const syncNote = h("p", { class: "fp-muted fp-linkdev-note", text: "Showing the link turns sync on for this device." });

  const renderUnrevealed = () => {
    syncNote.hidden = app.sync?.status !== "local";
    reveal.replaceChildren(h("div", { class: "fp-row" }, showBtn), syncNote);
  };
  renderUnrevealed();

  const sharePanel = h(
    "div",
    { class: "fp-linkdev-panel", role: "tabpanel", id: "fp-link-panel-share", "aria-labelledby": "fp-link-tab-share" },
    h(
      "p",
      { class: "fp-muted fp-linkdev-lead" },
      "Open ",
      h("strong", { text: "Link a device → Scan or paste" }),
      " on your other device, then scan the QR code or paste the link.",
    ),
    warning,
    fpRow,
    reveal,
  );

  /* ---------- Join panel ("Scan or paste") ---------- */
  const scanArea = h("div", { class: "fp-scan-area" });
  const scanBtn = h("button", { type: "button", class: "fp-btn fp-btn-primary fp-scan-start" }, scanIcon(), "Scan QR code");
  const resetScanArea = () => {
    scanBtn.disabled = false;
    scanBtn.replaceChildren(scanIcon(), "Scan QR code");
    scanArea.replaceChildren(scanBtn);
  };
  resetScanArea();

  const stopScanner = () => {
    scanLoadId++;
    scanner?.stop();
    scanner = null;
    resetScanArea();
  };

  const input = h("input", {
    class: "fp-input fp-pair-url fp-paste-input",
    type: "text",
    placeholder: "https://…/#pair=…",
    "aria-label": "Device link",
    spellcheck: "false",
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: "off",
    enterkeyhint: "go",
  });
  const pasteMsg = h("p", { class: "fp-inline-msg", role: "alert", id: "fp-paste-msg" });
  input.setAttribute("aria-describedby", "fp-paste-msg");

  const setPasteError = (text: string) => {
    pasteMsg.textContent = text;
    pasteMsg.classList.toggle("fp-error", !!text);
    if (text) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  };

  const pasteRow = h("div", { class: "fp-row" }, input);
  if (navigator.clipboard?.readText) {
    const clipBtn = btn("Paste", "", async () => {
      try {
        input.value = (await navigator.clipboard.readText()).trim();
      } catch {
        setPasteError("Couldn't read clipboard — paste into the field manually.");
        input.focus();
        return;
      }
      setPasteError("");
      input.focus();
    });
    pasteRow.append(clipBtn);
  }
  const contBtn = h("button", { type: "submit", class: "fp-btn fp-btn-primary", text: "Continue" });
  const pasteForm = h("form", { class: "fp-paste-form" }, pasteRow, pasteMsg, h("div", { class: "fp-row fp-row-end" }, contBtn));
  input.addEventListener("input", () => setPasteError(""));

  const divider = h("div", { class: "fp-linkdev-or", role: "separator" }, h("span", { text: "or paste a link" }));

  const joinPanel = h(
    "div",
    { class: "fp-linkdev-panel", role: "tabpanel", id: "fp-link-panel-join", "aria-labelledby": "fp-link-tab-join" },
    h(
      "p",
      { class: "fp-muted fp-linkdev-lead" },
      "On your other device, open ",
      h("strong", { text: "Settings → Sync & devices → Link a device" }),
      " to show its QR code or link.",
    ),
    scanArea,
    divider,
    pasteForm,
  );

  /* ---------- Dialog ---------- */
  const d = openDialog({
    title: "Link a device",
    className: "fp-linkdev-dialog",
    initialFocus: () => (initialTab === "join" ? scanBtn : showBtn),
    onClose: () => {
      stopScanner();
      if (activeHandle?.dialog === d) activeHandle = null;
    },
  });

  if (app.sync) {
    d.onClose(
      app.sync.onStatus((s) => {
        if (s !== "local") syncNote.hidden = true;
      }),
    );
  }

  function selectTab(tab: LinkTab, focusTab = false): void {
    const isShare = tab === "share";
    if (isShare) stopScanner();
    shareTab.setAttribute("aria-selected", String(isShare));
    joinTab.setAttribute("aria-selected", String(!isShare));
    shareTab.tabIndex = isShare ? 0 : -1;
    joinTab.tabIndex = isShare ? -1 : 0;
    sharePanel.hidden = !isShare;
    joinPanel.hidden = isShare;
    if (focusTab) (isShare ? shareTab : joinTab).focus();
  }

  shareTab.addEventListener("click", () => selectTab("share"));
  joinTab.addEventListener("click", () => selectTab("join"));
  tablist.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      selectTab(shareTab.getAttribute("aria-selected") === "true" ? "join" : "share", true);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectTab("share", true);
    } else if (e.key === "End") {
      e.preventDefault();
      selectTab("join", true);
    }
  });

  async function showLink(): Promise<void> {
    if (showBtn.disabled) return;
    // The other device pulls this vault from the relay, so this device has to upload it: sync turns on.
    if (app.sync?.status === "local") {
      showBtn.disabled = true;
      try {
        await app.setSyncEnabled?.(true);
      } catch (err) {
        console.error(err);
        app.toast("Couldn't turn sync on.");
        showBtn.disabled = false;
        return;
      }
      showBtn.disabled = false;
    }
    if (d.closed) return;
    const url = buildPairingUrl(location.origin, app.vaultKey);
    const urlInput = h("input", {
      class: "fp-input fp-pair-url",
      type: "text",
      readonly: true,
      value: url,
      "aria-label": "Device link",
      spellcheck: "false",
      autocomplete: "off",
    });
    const copyMsg = h("p", { class: "fp-inline-msg", role: "status" });
    const copy = btn("Copy link", "primary", async () => {
      copyMsg.textContent = (await copyText(url, urlInput)) ? "Copied." : "Copy failed — select and copy manually.";
    });
    const hide = btn("Hide", "", () => {
      renderUnrevealed();
      showBtn.focus();
    });
    reveal.replaceChildren(
      h("div", { class: "fp-qr-wrap" }, h("div", { class: "fp-qr-box" }, qrSvg(url, "QR code of the device link"))),
      h("div", { class: "fp-row" }, urlInput, copy, hide),
      copyMsg,
      h("p", { class: "fp-muted fp-ios-note", text: "On an iPhone Home Screen app, scan this code from inside Foxpad." }),
    );
    copy.focus();
  }

  async function startScan(): Promise<void> {
    if (scanner || scanBtn.disabled) return;
    const mine = ++scanLoadId;
    scanBtn.disabled = true;
    scanBtn.textContent = "Loading camera…";
    let mod: typeof import("./qr-scan");
    try {
      mod = await import("./qr-scan");
    } catch (err) {
      console.warn("[foxpad] couldn't load the QR scanner", err);
      if (d.closed || mine !== scanLoadId) return;
      resetScanArea();
      setPasteError(
        navigator.onLine === false
          ? "Connect to load the QR scanner, or paste the link below."
          : "Couldn't load the QR scanner. Paste the link below.",
      );
      input.focus();
      return;
    }
    if (d.closed || mine !== scanLoadId) return;
    scanner = mod.mountQrScanner(scanArea, {
      check(text) {
        const r = parsePairingInput(text);
        if (!r.ok) return "Not a Foxpad device link.";
        if (isCurrentVault(app, r.key)) return ALREADY_LINKED;
        return null;
      },
      onScan(text) {
        scanner = null;
        d.close();
        const r = parsePairingInput(text);
        if (r.ok) void linkDevice(app, pairHashOf(r.key));
      },
      onStop() {
        scanner = null;
        resetScanArea();
        scanBtn.focus();
      },
      onFail() {
        input.focus();
      },
    });
  }

  scanBtn.addEventListener("click", () => void startScan());

  pasteForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const r = parsePairingInput(input.value);
    if (!r.ok) {
      setPasteError(r.error);
      input.focus();
      return;
    }
    if (isCurrentVault(app, r.key)) {
      setPasteError(ALREADY_LINKED);
      input.focus();
      return;
    }
    stopScanner();
    d.close();
    void linkDevice(app, pairHashOf(r.key));
  });

  selectTab(initialTab);
  d.body.append(tablist, sharePanel, joinPanel);
  activeHandle = { dialog: d, selectTab };
}
