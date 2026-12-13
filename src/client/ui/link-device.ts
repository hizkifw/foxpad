/**
 * Pairing started from inside the app, on the new device: "Link this device" chooser, Paste link and the Scan QR
 * code launcher. Its own chunk, loaded on first use from settings.ts; the camera scanner (./qr-scan) and the QR
 * decoder are further chunks loaded only when scanning starts. Both paths end in settings.ts `linkDevice`, the same
 * confirmation flow as opening a `#pair=` link.
 */
import "../styles/link-device.css";
import { toBase64Url } from "../../shared/base64";
import { h, openDialog } from "./dialog";
import { parsePairingInput } from "./pairing-input";
import { ALREADY_LINKED, linkDevice, type LinkApp } from "./settings";

function btn(label: string, variant: "" | "primary", onClick: () => void): HTMLButtonElement {
  const b = h("button", { type: "button", class: `fp-btn${variant ? ` fp-btn-${variant}` : ""}`, text: label });
  b.addEventListener("click", onClick);
  return b;
}

const pairHashOf = (key: Uint8Array) => `#pair=${toBase64Url(key)}`;
const isCurrentVault = (app: LinkApp, key: Uint8Array) => toBase64Url(key) === toBase64Url(app.vaultKey);

/** "Link this device": chooser between Scan QR code and Paste link (palette, first-run hint). */
export function openLinkChooser(app: LinkApp): void {
  const d = openDialog({ title: "Link this device", className: "fp-linkdev-dialog" });
  const scan = btn("Scan QR code", "primary", () => {
    d.close();
    void startScan(app);
  });
  const paste = btn("Paste link", "", () => {
    d.close();
    openPasteLink(app);
  });
  d.body.append(
    h("p", { text: "Use the same documents here as on your other device, synced end-to-end encrypted." }),
    h(
      "ol",
      { class: "fp-linkdev-steps" },
      h("li", {}, "On the device that has your docs, open ", h("strong", { text: "Settings → Sync → Show link" }), "."),
      h("li", { text: "On this device, scan its QR code or paste the link." }),
    ),
    h("div", { class: "fp-row" }, scan, paste),
  );
}

/** Paste link: accepts the full device link (any origin) or just the key. */
export function openPasteLink(app: LinkApp): void {
  const d = openDialog({ title: "Paste device link", className: "fp-linkdev-dialog fp-paste-dialog" });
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
  const msg = h("p", { class: "fp-inline-msg", role: "alert", id: "fp-paste-msg" });
  input.setAttribute("aria-describedby", "fp-paste-msg");
  const setError = (text: string) => {
    msg.textContent = text;
    msg.classList.toggle("fp-error", !!text);
    if (text) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  };
  const form = h("form", { class: "fp-paste-form" });
  const row = h("div", { class: "fp-row" }, input);
  if (navigator.clipboard?.readText) {
    const pasteBtn = btn("Paste", "", async () => {
      try {
        input.value = (await navigator.clipboard.readText()).trim();
      } catch {
        setError("Couldn't read the clipboard. Long-press (or right-click) the field and choose Paste.");
        input.focus();
        return;
      }
      setError("");
      input.focus();
    });
    row.append(pasteBtn);
  }
  form.append(
    h("p", { class: "fp-muted", text: "On the device that has your docs, open Settings → Sync → Show link, copy the link and paste it here." }),
    row,
    msg,
  );
  input.addEventListener("input", () => setError(""));
  const cont = h("button", { type: "submit", class: "fp-btn fp-btn-primary", text: "Continue" });
  const cancel = btn("Cancel", "", () => d.close());
  form.append(h("div", { class: "fp-row fp-row-end" }, cancel, cont));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const r = parsePairingInput(input.value);
    if (!r.ok) {
      setError(r.error);
      input.focus();
      return;
    }
    if (isCurrentVault(app, r.key)) {
      setError(ALREADY_LINKED);
      input.focus();
      return;
    }
    d.close();
    void linkDevice(app, pairHashOf(r.key));
  });
  d.body.append(form);
}

/** Scan QR code: the scanner (camera code + decoder) is a separate chunk loaded only now. */
export async function startScan(app: LinkApp): Promise<void> {
  let mod: typeof import("./qr-scan");
  try {
    mod = await import("./qr-scan");
  } catch (err) {
    console.warn("[foxpad] couldn't load the QR scanner", err);
    app.toast(
      navigator.onLine === false
        ? "Scanning needs a connection the first time. Use Paste link instead."
        : "Couldn't load the QR scanner. Use Paste link instead.",
    );
    return;
  }
  const res = await mod.scanQrCode({
    check(text) {
      const r = parsePairingInput(text);
      if (!r.ok) return "That QR code isn't a Foxpad device link.";
      if (isCurrentVault(app, r.key)) return ALREADY_LINKED;
      return null;
    },
  });
  if (!res) return;
  if (res.kind === "paste") return openPasteLink(app);
  const r = parsePairingInput(res.text);
  if (r.ok) await linkDevice(app, pairHashOf(r.key));
}

