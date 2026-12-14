/**
 * Command palette: fuzzy search over documents (title + content) and an extensible command list.
 * Open with Mod-k (outside the editor; inside it Mod-k edits links), Mod-Shift-k or Mod-p anywhere.
 *
 * Class names: fp-palette-backdrop, fp-palette, fp-palette-input, fp-palette-list, fp-palette-item,
 * fp-palette-item-active, fp-palette-kind, fp-palette-title, fp-palette-sub, fp-palette-hint, fp-palette-empty.
 */
import { ancestorPath } from "./doc-tree";
import { h, snippet, type Shell } from "./shell";

export interface PaletteCommand {
  id: string;
  title: string;
  /** Extra words that should match. */
  keywords?: string;
  /** Shortcut hint shown on the right. */
  shortcut?: string;
  /** Hide when false. */
  when?: () => boolean;
  run: () => void | Promise<void>;
}

const commands: PaletteCommand[] = [];

/** Adds (or replaces, by id) a palette command. Returns an unregister fn. */
export function registerCommand(cmd: PaletteCommand): () => void {
  const i = commands.findIndex((c) => c.id === cmd.id);
  if (i >= 0) commands[i] = cmd;
  else commands.push(cmd);
  return () => {
    const j = commands.indexOf(cmd);
    if (j >= 0) commands.splice(j, 1);
  };
}

/** Subsequence fuzzy score (higher is better), or -1 when `q` doesn't match `text`. */
export function fuzzyScore(q: string, text: string): number {
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct + (direct === 0 || /\W/.test(t[direct - 1]) ? 200 : 0);
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const k = t.indexOf(ch, ti);
    if (k < 0) return -1;
    score += k === prev + 1 ? 8 : k === 0 || /\W/.test(t[k - 1]) ? 6 : 1;
    prev = k;
    ti = k + 1;
  }
  return score;
}

interface Item {
  kind: "Doc" | "Command";
  title: string;
  sub?: string;
  shortcut?: string;
  score: number;
  run: () => void | Promise<void>;
}

export interface PaletteHandle {
  open(): void;
  close(): void;
  readonly isOpen: boolean;
}

export function createPalette(shell: Shell): PaletteHandle {
  let backdrop: HTMLElement | null = null;
  let restoreFocus: HTMLElement | null = null;

  function close() {
    if (!backdrop) return;
    backdrop.remove();
    backdrop = null;
    restoreFocus?.focus?.();
    restoreFocus = null;
  }

  function open() {
    if (backdrop) {
      backdrop.querySelector<HTMLInputElement>("input")?.select();
      return;
    }
    restoreFocus = document.activeElement as HTMLElement | null;

    const input = h("input", {
      class: "fp-palette-input",
      type: "text",
      role: "combobox",
      "aria-expanded": "true",
      "aria-controls": "fp-palette-list",
      "aria-autocomplete": "list",
      "aria-label": "Search documents and commands",
      placeholder: "Search documents and commands…",
      autocomplete: "off",
      spellcheck: "false",
    });
    const listEl = h("ul", { class: "fp-palette-list", id: "fp-palette-list", role: "listbox", "aria-label": "Results" });
    const hint = h("p", {
      class: "fp-palette-hint",
      text: "↑↓ navigate · Enter select · Esc close",
    });
    const panel = h("div", { class: "fp-palette", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" }, input, listEl, hint);
    backdrop = h("div", { class: "fp-palette-backdrop" }, panel);
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) close();
    });

    let items: Item[] = [];
    let active = 0;
    let gen = 0;

    const run = (item: Item | undefined) => {
      if (!item) return;
      restoreFocus = null; // the command decides where focus goes
      close();
      void item.run();
    };

    const paint = () => {
      listEl.replaceChildren(
        ...items.map((it, i) => {
          const li = h(
            "li",
            {
              id: `fp-palette-opt-${i}`,
              role: "option",
              class: i === active ? "fp-palette-item fp-palette-item-active" : "fp-palette-item",
              "aria-selected": i === active ? "true" : "false",
            },
            h("span", { class: "fp-palette-kind", text: it.kind === "Doc" ? "Doc" : "Cmd" }),
            h("span", { class: "fp-palette-main" }, h("span", { class: "fp-palette-title", text: it.title }), it.sub ? h("span", { class: "fp-palette-sub", text: it.sub }) : null),
            it.shortcut ? h("kbd", { class: "fp-palette-kbd", text: it.shortcut }) : null,
          );
          li.addEventListener("mousedown", (e) => e.preventDefault());
          li.addEventListener("click", () => run(it));
          li.addEventListener("mousemove", () => {
            if (active !== i) {
              active = i;
              paint();
            }
          });
          return li;
        }),
      );
      if (!items.length) listEl.append(h("li", { class: "fp-palette-empty", role: "presentation", text: "No results" }));
      input.setAttribute("aria-activedescendant", items.length ? `fp-palette-opt-${active}` : "");
      listEl.querySelector(".fp-palette-item-active")?.scrollIntoView({ block: "nearest" });
    };

    const compute = (texts: Map<string, string> | null) => {
      const q = input.value.trim().toLowerCase();
      const out: Item[] = [];
      const activeId = shell.activeDocId();
      const activeDocs = shell.vault.listDocs();
      const allDocs = shell.vault.listDocs({ includeDeleted: true });
      for (const d of activeDocs) {
        const text = texts?.get(d.id) ?? shell.texts.peek(d.id) ?? "";
        const ts = fuzzyScore(q, d.title);
        const inBody = q.length >= 2 && text.toLowerCase().includes(q);
        if (ts < 0 && !inBody) continue;
        const path = ancestorPath(d.id, activeDocs, allDocs);
        const snip = text ? snippet(text, inBody && ts < 0 ? q : "", 90) : "";
        const crumbs = path.join(" / ");
        out.push({
          kind: "Doc",
          title: d.title || "Untitled",
          sub: path.length && snip ? `${crumbs} · ${snip}` : path.length ? crumbs : snip || undefined,
          score: (ts >= 0 ? ts + 50 : 10) + (q ? 0 : d.id === activeId ? -1 : 0),
          run: () => shell.openDoc(d.id),
        });
      }
      for (const c of commands) {
        if (c.when && !c.when()) continue;
        const s = fuzzyScore(q, `${c.title} ${c.keywords ?? ""}`);
        if (s < 0) continue;
        out.push({ kind: "Command", title: c.title, shortcut: c.shortcut, score: q ? s + 40 : -1000, run: c.run });
      }
      // Empty query: recent docs first (already sorted), then commands. Otherwise by score.
      if (q) out.sort((a, b) => b.score - a.score);
      items = out.slice(0, 50);
      active = Math.min(active, Math.max(0, items.length - 1));
      paint();
    };

    const update = () => {
      active = 0;
      const myGen = ++gen;
      compute(null);
      void shell.texts.all(shell.vault.listDocs().map((d) => d.id)).then((texts) => {
        if (myGen === gen && backdrop) compute(texts);
      });
    };

    input.addEventListener("input", update);
    panel.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!items.length) return;
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        paint();
      } else if (e.key === "Enter") {
        e.preventDefault();
        run(items[active]);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === "Tab") {
        e.preventDefault(); // keep focus in the dialog
      }
    });

    document.body.append(backdrop);
    input.focus();
    update();
  }

  return {
    open,
    close,
    get isOpen() {
      return !!backdrop;
    },
  };
}
