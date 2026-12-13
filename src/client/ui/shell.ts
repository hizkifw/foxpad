/**
 * App-shell plumbing shared by main.ts, the sidebar and the command palette:
 * the extended app context (`Shell`), toasts, a cached doc-text index and tiny DOM helpers.
 */
import type { AppContext } from "../app-context";
import type { Vault } from "../storage/vault";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastOptions {
  action?: ToastAction;
  /** ms before auto-dismiss (default 4000, 8000 with an action). */
  timeout?: number;
}

/** AppContext plus shell-level actions used by the sidebar and palette. */
export interface Shell extends AppContext {
  toast(message: string, opts?: ToastOptions): void;
  newDoc(): Promise<void>;
  importMarkdown(files?: File[]): Promise<void>;
  exportDoc(id: string): Promise<void>;
  renameDoc(id: string, title: string): void;
  deleteDoc(id: string): void;
  restoreDoc(id: string): void;
  toggleSidebar(force?: boolean): void;
  toggleTheme(): void;
  openSettings(): void;
  openPublish(id: string): void;
  openPalette(): void;
  print(): void;
  readonly texts: DocTextCache;
}

/* ---------------- DOM helpers ---------------- */

type Attrs = Record<string, string | boolean | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = v as string;
    else if (k === "text") el.textContent = v as string;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** 20x20 stroke icon from a path `d`. */
export function svgIcon(d: string, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("fp-icon");
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

export const ICON = {
  plus: "M10 4v12M4 10h12",
  sidebar: "M3 4h14v12H3zM8 4v12",
  gear: "M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.3l1.4 1.4M14.3 14.3l1.4 1.4M4.3 15.7l1.4-1.4M14.3 5.7l1.4-1.4",
  more: "M5 10h.01M10 10h.01M15 10h.01",
  upload: "M10 14V4M6 8l4-4 4 4M4 16h12",
  search: "M9 3a6 6 0 1 0 0 12A6 6 0 0 0 9 3zM13.5 13.5 17 17",
  trash: "M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10",
};

export const isMac = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
export const MOD = isMac ? "⌘" : "Ctrl+";

export function relativeTime(ts: number, now = Date.now()): string {
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const d = new Date(ts);
  const days = Math.round(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { dateStyle: "medium" });
}

/** Short snippet of `text` around the first occurrence of `q` (lowercase). */
export function snippet(text: string, q: string, width = 80): string {
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) return text.slice(0, width).replace(/\s+/g, " ").trim();
  const start = Math.max(0, i - Math.floor(width / 3));
  const s = text.slice(start, start + width).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + s + (start + width < text.length ? "…" : "");
}

/* ---------------- toasts ---------------- */

export function createToaster(region: HTMLElement) {
  return (message: string, opts: ToastOptions = {}) => {
    const el = h("div", { class: "fp-toast" }, h("span", { text: message }));
    let timer = 0;
    const close = () => {
      clearTimeout(timer);
      el.classList.add("fp-toast-out");
      setTimeout(() => el.remove(), 200);
    };
    if (opts.action) {
      const { label, run } = opts.action;
      const btn = h("button", { type: "button", class: "fp-toast-action", text: label });
      btn.addEventListener("click", () => {
        close();
        run();
      });
      el.append(btn);
    }
    const dismiss = h("button", { type: "button", class: "fp-toast-close", "aria-label": "Dismiss", text: "×" });
    dismiss.addEventListener("click", close);
    el.append(dismiss);
    region.append(el);
    // Keep at most 3 toasts on screen.
    while (region.children.length > 3) region.firstElementChild?.remove();
    const ms = opts.timeout ?? (opts.action ? 8000 : 4000);
    const arm = () => (timer = window.setTimeout(close, ms));
    el.addEventListener("mouseenter", () => clearTimeout(timer));
    el.addEventListener("mouseleave", arm);
    el.addEventListener("focusin", () => clearTimeout(timer));
    arm();
  };
}

/* ---------------- doc text cache (search) ---------------- */

/** Plain text of each doc, cached per doc and invalidated when the catalog's updatedAt changes. */
export class DocTextCache {
  private cache = new Map<string, { updatedAt: number; text: string }>();
  private inflight = new Map<string, Promise<string>>();

  constructor(
    private vault: Vault,
    private isActive: (id: string) => boolean,
  ) {}

  /** Cached text if fresh, else undefined. */
  peek(id: string): string | undefined {
    const meta = this.vault.getMeta(id);
    const c = this.cache.get(id);
    if (!meta || !c || c.updatedAt !== meta.updatedAt || this.isActive(id)) return undefined;
    return c.text;
  }

  get(id: string): Promise<string> {
    const fresh = this.peek(id);
    if (fresh !== undefined) return Promise.resolve(fresh);
    const pending = this.inflight.get(id);
    if (pending) return pending;
    const updatedAt = this.vault.getMeta(id)?.updatedAt ?? 0;
    const p = this.vault
      .getDocText(id)
      .catch(() => "")
      .then((text) => {
        this.cache.set(id, { updatedAt, text });
        return text;
      })
      .finally(() => this.inflight.delete(id));
    this.inflight.set(id, p);
    return p;
  }

  /** Texts for all ids (fresh), keyed by id. */
  async all(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    await Promise.all(ids.map(async (id) => out.set(id, await this.get(id))));
    return out;
  }
}
