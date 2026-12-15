/**
 * Generic bottom status bar. Indicators register themselves with `add()`; the bar shows itself
 * automatically while at least one registered indicator wants to be visible.
 */

export type StatusBarAlign = "start" | "end";

export interface StatusBarIndicatorOptions {
  /** Unique key for the indicator (used by `get` / `remove`). */
  key: string;
  /** Element rendered in the bar. */
  el: HTMLElement;
  /** Which side of the bar to place it on (default "start"). */
  align?: StatusBarAlign;
  /** Initial visibility (default true). */
  visible?: boolean;
}

export interface StatusBarIndicator {
  readonly key: string;
  readonly el: HTMLElement;
  readonly visible: boolean;
  /** Show or hide this indicator. The bar handles its own visibility. */
  setVisible(visible: boolean): void;
  /** Remove this indicator from the bar. */
  remove(): void;
}

export interface StatusBar {
  readonly el: HTMLElement;
  /** True while the bar is shown (at least one visible indicator). */
  readonly visible: boolean;
  add(options: StatusBarIndicatorOptions): StatusBarIndicator;
  get(key: string): StatusBarIndicator | undefined;
  remove(key: string): void;
}

interface Entry {
  key: string;
  el: HTMLElement;
  align: StatusBarAlign;
  visible: boolean;
  handle?: StatusBarIndicator;
}

export function createStatusBar(mount: HTMLElement): StatusBar {
  mount.classList.add("fp-statusbar");
  mount.setAttribute("role", "group");
  mount.setAttribute("aria-label", "Status bar");
  const start = document.createElement("div");
  start.className = "fp-statusbar-group fp-statusbar-start";
  const end = document.createElement("div");
  end.className = "fp-statusbar-group fp-statusbar-end";
  mount.replaceChildren(start, end);

  const entries = new Map<string, Entry>();

  const syncVisibility = () => {
    const anyVisible = [...entries.values()].some((e) => e.visible);
    mount.hidden = !anyVisible;
  };

  const removeEntry = (entry: Entry) => {
    entry.el.remove();
    entries.delete(entry.key);
    syncVisibility();
  };

  const add = (options: StatusBarIndicatorOptions): StatusBarIndicator => {
    if (entries.has(options.key)) throw new Error(`Status bar indicator "${options.key}" is already registered`);
    const align = options.align ?? "start";
    const visible = options.visible ?? true;
    const { el } = options;
    el.classList.add("fp-statusbar-item");
    el.hidden = !visible;
    const entry: Entry = { key: options.key, el, align, visible };
    const handle: StatusBarIndicator = {
      key: options.key,
      el,
      get visible() {
        return entry.visible;
      },
      setVisible(next: boolean) {
        if (entry.visible === next) return;
        entry.visible = next;
        el.hidden = !next;
        syncVisibility();
      },
      remove() {
        if (entries.get(entry.key) === entry) removeEntry(entry);
      },
    };
    entry.handle = handle;
    entries.set(entry.key, entry);
    (align === "end" ? end : start).append(el);
    syncVisibility();
    return handle;
  };

  syncVisibility();

  return {
    el: mount,
    get visible() {
      return !mount.hidden;
    },
    add,
    get: (key) => entries.get(key)?.handle,
    remove(key) {
      const entry = entries.get(key);
      if (entry) removeEntry(entry);
    },
  };
}
