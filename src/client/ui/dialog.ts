/**
 * Minimal accessible dialog helper (no framework).
 *
 *   const d = openDialog({ title: "Settings" });
 *   d.body.append(...);          // fill content
 *   d.onClose(() => ...);        // cleanup hooks
 *   d.close();
 *
 * Markup: div.fp-dialog-backdrop > section.fp-dialog[role=dialog][aria-modal=true]
 *           > header.fp-dialog-header (h2.fp-dialog-title + button.fp-dialog-close)
 *           > div.fp-dialog-body
 *           > footer.fp-dialog-footer (only when `actions` are used)
 * Esc and backdrop click close (unless `dismissable: false`), Tab is trapped inside, focus is restored on close.
 * Dialogs stack: Esc closes only the topmost one.
 */

export interface DialogOptions {
  title: string;
  /** Extra class(es) on the .fp-dialog element. */
  className?: string;
  /** Esc / backdrop / close button allowed (default true). */
  dismissable?: boolean;
  /** Element to focus first (default: first focusable in body, else the dialog). */
  initialFocus?: () => HTMLElement | null;
  onClose?: () => void;
}

export interface DialogHandle {
  /** The .fp-dialog element. */
  readonly el: HTMLElement;
  /** Content container. */
  readonly body: HTMLElement;
  /** Footer container for action buttons (created lazily, appended after body). */
  footer(): HTMLElement;
  close(): void;
  onClose(cb: () => void): void;
  readonly closed: boolean;
}

const stack: DialogHandle[] = [];
let idCounter = 0;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hidden && el.getClientRects().length > 0,
  );
}

/** Tiny element builder: h("button", { class: "fp-btn", type: "button" }, "Text"). */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === "text") el.textContent = String(v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function openDialog(opts: DialogOptions): DialogHandle {
  const dismissable = opts.dismissable !== false;
  const titleId = `fp-dialog-title-${++idCounter}`;
  const previouslyFocused = document.activeElement as HTMLElement | null;

  const backdrop = h("div", { class: "fp-dialog-backdrop" });
  const el = h("section", {
    class: `fp-dialog${opts.className ? ` ${opts.className}` : ""}`,
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": titleId,
    tabindex: "-1",
  });
  const header = h("header", { class: "fp-dialog-header" }, h("h2", { class: "fp-dialog-title", id: titleId, text: opts.title }));
  if (dismissable) {
    const x = h("button", { class: "fp-btn fp-dialog-close", type: "button", "aria-label": "Close", title: "Close (Esc)" }, "×");
    x.addEventListener("click", () => handle.close());
    header.append(x);
  }
  const body = h("div", { class: "fp-dialog-body" });
  el.append(header, body);
  backdrop.append(el);

  let footerEl: HTMLElement | null = null;
  const closeCbs: (() => void)[] = opts.onClose ? [opts.onClose] : [];
  let closed = false;

  const onKey = (e: KeyboardEvent) => {
    if (stack[stack.length - 1] !== handle) return;
    if (e.key === "Escape" && dismissable) {
      e.preventDefault();
      e.stopPropagation();
      handle.close();
    } else if (e.key === "Tab") {
      const items = focusables(el);
      if (!items.length) {
        e.preventDefault();
        el.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !el.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !el.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  // Backdrop click: only when both press and release happen on the backdrop (avoid closing on text-selection drags).
  let downOnBackdrop = false;
  backdrop.addEventListener("mousedown", (e) => (downOnBackdrop = e.target === backdrop));
  backdrop.addEventListener("click", (e) => {
    if (dismissable && downOnBackdrop && e.target === backdrop) handle.close();
    downOnBackdrop = false;
  });

  const handle: DialogHandle = {
    el,
    body,
    footer() {
      if (!footerEl) {
        footerEl = h("footer", { class: "fp-dialog-footer" });
        el.append(footerEl);
      }
      return footerEl;
    },
    close() {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      const i = stack.indexOf(handle);
      if (i >= 0) stack.splice(i, 1);
      for (const cb of closeCbs) {
        try {
          cb();
        } catch (err) {
          console.error(err);
        }
      }
      if (previouslyFocused && previouslyFocused.isConnected) previouslyFocused.focus();
    },
    onClose(cb) {
      closeCbs.push(cb);
    },
    get closed() {
      return closed;
    },
  };

  stack.push(handle);
  document.addEventListener("keydown", onKey, true);
  document.body.append(backdrop);
  queueMicrotask(() => {
    const target = opts.initialFocus?.() ?? focusables(body)[0] ?? el;
    target.focus();
  });
  return handle;
}

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  variant?: "primary" | "danger" | "default";
}

/**
 * Modal question with buttons. Resolves with the chosen value, or null when dismissed (Esc/backdrop/close).
 * `message` may be a string or nodes.
 */
export function choiceDialog<T extends string>(opts: {
  title: string;
  message: string | Node | (string | Node)[];
  choices: ChoiceOption<T>[];
  /** Value focused initially (default: first primary choice). */
  defaultValue?: T;
  dismissable?: boolean;
  className?: string;
}): Promise<T | null> {
  return new Promise((resolve) => {
    let result: T | null = null;
    let initial: HTMLElement | null = null;
    const d = openDialog({
      title: opts.title,
      className: opts.className,
      dismissable: opts.dismissable,
      initialFocus: () => initial,
      onClose: () => resolve(result),
    });
    const msgs = Array.isArray(opts.message) ? opts.message : [opts.message];
    for (const m of msgs) d.body.append(typeof m === "string" ? h("p", { text: m }) : m);
    const footer = d.footer();
    for (const c of opts.choices) {
      const cls = c.variant === "primary" ? "fp-btn fp-btn-primary" : c.variant === "danger" ? "fp-btn fp-btn-danger" : "fp-btn";
      const b = h("button", { class: cls, type: "button", text: c.label });
      b.addEventListener("click", () => {
        result = c.value;
        d.close();
      });
      footer.append(b);
      if (opts.defaultValue ? c.value === opts.defaultValue : !initial && c.variant === "primary") initial = b;
    }
  });
}

export function confirmDialog(opts: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  return choiceDialog({
    title: opts.title,
    message: opts.message,
    choices: [
      { value: "cancel", label: "Cancel" },
      { value: "ok", label: opts.confirmLabel ?? "OK", variant: opts.danger ? "danger" : "primary" },
    ],
    defaultValue: opts.danger ? "cancel" : "ok",
  }).then((v) => v === "ok");
}
