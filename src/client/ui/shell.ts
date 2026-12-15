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
  /** Optional deduplication key: replaces any existing visible toast with the same id in place. */
  id?: string;
  action?: ToastAction;
  /** ms before auto-dismiss (default 4000, 8000 with an action). Ignored when `persistent` is true. */
  timeout?: number;
  /** When true, toast does not auto-dismiss and stays until user clicks close or handle.dismiss() is called. */
  persistent?: boolean;
  /** Visual variant (default "default"). Adds `fp-toast-warn` or `fp-toast-error` class when set. */
  variant?: "default" | "warn" | "error";
  /** Called ONLY when the user clicks the dismiss button (not when dismissed programmatically via handle.dismiss()). */
  onDismiss?: () => void;
}

export interface ToastHandle {
  dismiss(): void;
}

/** AppContext plus shell-level actions used by the sidebar and palette. */
export interface Shell extends AppContext {
  toast(message: string, opts?: ToastOptions): ToastHandle;
  newDoc(parentId?: string | null): Promise<void>;
  moveDoc(id: string, parentId: string | null): boolean;
  openMoveDialog(id: string): void;
  importMarkdown(files?: File[]): Promise<void>;
  exportDoc(id: string): Promise<void>;
  renameDoc(id: string, title: string): void;
  deleteDoc(id: string): void;
  restoreDoc(id: string): void;
  /** "Delete forever" for a trashed doc: confirms, unpublishes (best effort), purges. Resolves true if purged. */
  purgeDoc(id: string): Promise<boolean>;
  /** Confirms, then permanently deletes every trashed doc. Resolves true if the trash was emptied. */
  emptyTrash(): Promise<boolean>;
  toggleSidebar(force?: boolean): void;
  toggleTheme(): void;
  toggleVimMode(): void;
  toggleAutoPunctuation(): void;
  toggleWordCount(): void;
  openSettings(): void;
  openPublish(id: string): void;
  openPalette(): void;
  print(): void;
  readonly texts: DocTextCache;
  /** Returns whether `id` is currently collapsed in the sidebar tree. */
  isDocCollapsed(id: string): boolean;
  /** Updates the collapsed state of `id` in the sidebar tree (persisted by the shell). */
  setDocCollapsed(id: string, collapsed: boolean): void;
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

export { ICON, svgIcon, type IconName, type IconPaths } from "./icons";

export const isMac = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
export const MOD = isMac ? "⌘" : "Ctrl+";
export const SHIFT = isMac ? "⇧" : "Shift+";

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

const MAX_TOASTS = 3;

/**
 * Returns a `toast(message, opts)` function rendering into `region`. Toasts auto-dismiss unless `persistent`;
 * a toast with an `id` replaces any visible toast with the same id in place. At most 3 toasts are kept on
 * screen: transient toasts are evicted before persistent ones.
 */
export function createToaster(region: HTMLElement): (message: string, opts?: ToastOptions) => ToastHandle {
  /** Visible toasts with an id, for in-place replacement. */
  const byId = new Map<string, HTMLElement>();
  /** Immediate (no animation, no onDismiss) removal for every toast still in the region. */
  const removers = new WeakMap<Element, () => void>();

  const evict = (el: Element) => {
    const remove = removers.get(el);
    if (remove) remove();
    else el.remove();
  };

  return (message: string, opts: ToastOptions = {}): ToastHandle => {
    const persistent = opts.persistent === true;
    const variant = opts.variant === "warn" ? " fp-toast-warn" : opts.variant === "error" ? " fp-toast-error" : "";
    const el = h(
      "div",
      {
        class: "fp-toast" + variant,
        "data-toast-id": opts.id,
        "data-persistent": persistent ? "true" : undefined,
        role: persistent && variant ? "alert" : undefined,
      },
      h("span", { text: message }),
    );
    let timer = 0;
    let closed = false;

    const forget = () => {
      closed = true;
      clearTimeout(timer);
      if (opts.id !== undefined && byId.get(opts.id) === el) byId.delete(opts.id);
    };
    const close = (byUser: boolean) => {
      if (closed) return;
      forget();
      el.classList.add("fp-toast-out");
      setTimeout(() => el.remove(), 200);
      if (byUser) opts.onDismiss?.();
    };
    removers.set(el, () => {
      forget();
      el.remove();
    });

    if (opts.action) {
      const { label, run } = opts.action;
      const btn = h("button", { type: "button", class: "fp-toast-action", text: label });
      btn.addEventListener("click", () => {
        if (!persistent) close(false);
        run();
      });
      el.append(btn);
    }
    const dismiss = h("button", { type: "button", class: "fp-toast-close", "aria-label": "Dismiss", text: "×" });
    dismiss.addEventListener("click", () => close(true));
    el.append(dismiss);

    const prev = opts.id !== undefined ? byId.get(opts.id) : undefined;
    if (prev && prev.parentNode === region) {
      prev.replaceWith(el);
      evict(prev); // already detached; just clears its timer and bookkeeping
    } else {
      region.append(el);
    }
    if (opts.id !== undefined) byId.set(opts.id, el);

    // Keep at most MAX_TOASTS on screen: drop toasts already fading out, then the oldest transient toast,
    // and only then the oldest persistent one.
    while (region.children.length > MAX_TOASTS) {
      const kids = Array.from(region.children);
      const victim =
        kids.find((c) => c !== el && c.classList.contains("fp-toast-out")) ??
        kids.find((c) => c !== el && c.getAttribute("data-persistent") !== "true") ??
        kids.find((c) => c !== el);
      if (!victim) break;
      evict(victim);
    }

    if (!persistent) {
      const ms = opts.timeout ?? (opts.action ? 8000 : 4000);
      const arm = () => {
        clearTimeout(timer);
        if (!closed) timer = window.setTimeout(() => close(false), ms);
      };
      el.addEventListener("mouseenter", () => clearTimeout(timer));
      el.addEventListener("mouseleave", arm);
      el.addEventListener("focusin", () => clearTimeout(timer));
      arm();
    }

    return { dismiss: () => close(false) };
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
