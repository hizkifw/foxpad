/**
 * Minimal Google-Docs-style formatting toolbar with a link popover and contextual table controls.
 *
 * CSS class names used (for the styling agent):
 *   fp-toolbar            root element (role=toolbar)
 *   fp-tb-group           group of related controls
 *   fp-tb-sep             vertical separator between groups
 *   fp-tb-btn             toolbar button (contains an .fp-icon svg)
 *   fp-tb-select          block type picker trigger button (shows current style + chevron)
 *   fp-tb-select-label    current style label inside the trigger
 *   fp-block-menu         block type listbox (position: fixed, appended to <body>)
 *   fp-block-option       option inside the listbox; data-value = p | h1..h6; aria-selected marks current
 *   fp-block-preview      option text rendered in the style it applies
 *   fp-tb-table-group     contextual table controls group (hidden unless cursor is in a table)
 *   fp-active             button state: format active at the selection (also aria-pressed=true)
 *   fp-hidden             hidden element
 *   fp-icon               inline svg icon
 *   fp-link-popover       inline link editor (position: fixed, appended to <body>)
 *   fp-link-input         url <input> inside the popover
 *   fp-link-apply         "Apply" button
 *   fp-link-remove        "Remove" button
 *   fp-link-open          "Open" link (opens href in a new tab)
 *
 * Events consumed: LINK_REQUEST_EVENT (Mod-k in the editor) and EDITOR_UPDATE_EVENT (fired on every
 * editor state update) on `document`, so the toolbar keeps itself up to date; `update()` can also be
 * called manually (e.g. after switching documents).
 */
import { setBlockType, toggleMark } from "prosemirror-commands";
import type { EditorState, Command } from "prosemirror-state";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
} from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { redoCommand, undoCommand } from "y-prosemirror";
import {
  EDITOR_UPDATE_EVENT,
  LINK_REQUEST_EVENT,
  findList,
  insertHorizontalRule,
  insertTable,
  isMarkActive,
  markRange,
  setHeading,
  toggleBlockquote,
  toggleCodeBlock,
  toggleList,
} from "./plugins";
import { sanitizeHref, schema } from "./schema";
import { svgIcon, type IconName } from "../ui/icons";

interface ButtonSpec {
  id: string;
  title: string;
  /** Icon name from ICON (ui/icons). */
  label: IconName;
  run: Command | ((view: EditorView) => void);
  /** If true, `run` receives the view directly instead of command args. */
  viewAction?: boolean;
  active?: (state: EditorState) => boolean;
  /** Defaults to probing `run` without dispatch (for commands). */
  enabled?: (state: EditorState) => boolean;
}

const isMac = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl+";

function listActive(type: string) {
  return (state: EditorState) => findList(state)?.node.type.name === type;
}

export function normalizeHref(raw: string): string | null {
  // Inner whitespace is never valid in a URL (and would break the Markdown link): percent-encode it.
  let href = raw.trim().replace(/\s/g, (c) => (c === " " ? "%20" : encodeURIComponent(c)));
  if (!href) return null;
  if (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(href)) href = "mailto:" + href;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("/") && !href.startsWith("#")) href = "https://" + href;
  return sanitizeHref(href);
}

class LinkPopover {
  readonly el: HTMLDivElement;
  private input: HTMLInputElement;
  private openLink: HTMLAnchorElement;
  private removeBtn: HTMLButtonElement;
  private range: { from: number; to: number } | null = null;
  private view: EditorView | null = null;
  private onDocMouseDown = (e: MouseEvent) => {
    if (!this.el.contains(e.target as Node)) this.close(false);
  };

  constructor(private doc: Document) {
    const el = doc.createElement("div");
    el.className = "fp-link-popover fp-hidden";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Edit link");
    const input = doc.createElement("input");
    input.type = "url";
    input.className = "fp-link-input";
    input.placeholder = "Paste or enter a URL";
    input.setAttribute("aria-label", "Link URL");
    input.spellcheck = false;
    const apply = doc.createElement("button");
    apply.type = "button";
    apply.className = "fp-link-apply";
    apply.textContent = "Apply";
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.className = "fp-link-remove";
    remove.textContent = "Remove";
    const open = doc.createElement("a");
    open.className = "fp-link-open";
    open.textContent = "Open";
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    el.append(input, apply, remove, open);

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.apply();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.close(true);
      }
    });
    input.addEventListener("input", () => this.syncOpen());
    apply.addEventListener("click", () => this.apply());
    remove.addEventListener("click", () => this.remove());
    this.el = el;
    this.input = input;
    this.openLink = open;
    this.removeBtn = remove;
    doc.body.appendChild(el);
  }

  get isOpen(): boolean {
    return !this.el.classList.contains("fp-hidden");
  }

  open(view: EditorView): void {
    const state = view.state;
    const linkType = schema.marks.link;
    const { from, to, empty, $from } = state.selection;
    let range: { from: number; to: number } | null = empty ? markRange($from, linkType) : { from, to };
    if (!range) range = { from, to };
    let href = "";
    state.doc.nodesBetween(range.from, Math.max(range.to, range.from + 1), (node) => {
      const mark = linkType.isInSet(node.marks);
      if (mark && !href) href = mark.attrs.href as string;
      return !href;
    });
    if (!href && empty) {
      const mark = linkType.isInSet(state.storedMarks || $from.marks());
      if (mark) href = mark.attrs.href as string;
    }
    this.view = view;
    this.range = range;
    this.input.value = href;
    this.removeBtn.disabled = !href;
    this.syncOpen();
    this.el.classList.remove("fp-hidden");
    this.position(view, range.from);
    this.doc.addEventListener("mousedown", this.onDocMouseDown, true);
    this.input.focus();
    this.input.select();
  }

  private syncOpen(): void {
    const href = normalizeHref(this.input.value);
    if (href) {
      this.openLink.href = href;
      this.openLink.classList.remove("fp-hidden");
    } else {
      this.openLink.removeAttribute("href");
      this.openLink.classList.add("fp-hidden");
    }
  }

  private position(view: EditorView, pos: number): void {
    let left = 0;
    let top = 0;
    try {
      const c = view.coordsAtPos(Math.min(pos, view.state.doc.content.size));
      left = c.left;
      top = c.bottom + 6;
    } catch {
      const r = view.dom.getBoundingClientRect();
      left = r.left;
      top = r.top;
    }
    const win = this.doc.defaultView;
    const width = this.el.offsetWidth || 320;
    if (win) left = Math.max(8, Math.min(left, win.innerWidth - width - 8));
    this.el.style.position = "fixed";
    this.el.style.left = `${Math.round(left)}px`;
    this.el.style.top = `${Math.round(top)}px`;
  }

  private clampedRange(view: EditorView): { from: number; to: number } | null {
    if (!this.range) return null;
    const size = view.state.doc.content.size;
    return { from: Math.min(this.range.from, size), to: Math.min(this.range.to, size) };
  }

  apply(): void {
    const view = this.view;
    if (!view) return this.close(false);
    const href = normalizeHref(this.input.value);
    if (!href) return this.remove();
    const range = this.clampedRange(view);
    if (!range) return this.close(true);
    const link = schema.marks.link.create({ href, title: null });
    let tr = view.state.tr;
    if (range.from === range.to) {
      tr = tr.insert(range.from, schema.text(href, [link]));
    } else {
      tr = tr.removeMark(range.from, range.to, schema.marks.link).addMark(range.from, range.to, link);
    }
    view.dispatch(tr.scrollIntoView());
    this.close(true);
  }

  remove(): void {
    const view = this.view;
    const range = view && this.clampedRange(view);
    if (view && range && range.from !== range.to) {
      view.dispatch(view.state.tr.removeMark(range.from, range.to, schema.marks.link));
    }
    this.close(true);
  }

  close(refocus: boolean): void {
    if (!this.isOpen) return;
    this.el.classList.add("fp-hidden");
    this.doc.removeEventListener("mousedown", this.onDocMouseDown, true);
    const view = this.view;
    this.view = null;
    this.range = null;
    if (refocus && view && !view.isDestroyed) view.focus();
  }

  destroy(): void {
    this.close(false);
    this.el.remove();
  }
}

const BLOCK_TYPES: readonly (readonly [string, string])[] = [
  ["p", "Normal text"],
  ["h1", "Heading 1"],
  ["h2", "Heading 2"],
  ["h3", "Heading 3"],
  ["h4", "Heading 4"],
  ["h5", "Heading 5"],
  ["h6", "Heading 6"],
];

/** Toolbar dropdown for paragraph/heading level whose options are rendered in their own style. */
class BlockTypePicker {
  readonly trigger: HTMLButtonElement;
  private label: HTMLSpanElement;
  private menu: HTMLDivElement;
  private options: HTMLDivElement[] = [];
  private value = "";
  private active = 0;
  private onDocMouseDown = (e: MouseEvent) => {
    const t = e.target as Node;
    if (!this.menu.contains(t) && !this.trigger.contains(t)) this.close(false);
  };
  private onViewportChange = (e: Event) => {
    if (e.target instanceof Node && this.menu.contains(e.target)) return; // the menu's own scroll
    this.close(false);
  };

  constructor(
    private doc: Document,
    private onPick: (value: string) => void,
    private onCancel: () => void,
  ) {
    const trigger = doc.createElement("button");
    trigger.type = "button";
    trigger.className = "fp-tb-select";
    trigger.title = "Text style";
    trigger.setAttribute("aria-label", "Text style");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const label = doc.createElement("span");
    label.className = "fp-tb-select-label";
    const chevron = svgIcon("chevron", 14, doc);
    chevron.classList.add("fp-tb-select-chevron");
    trigger.append(label, chevron);

    const menu = doc.createElement("div");
    menu.className = "fp-block-menu fp-hidden";
    menu.id = `fp-block-menu-${Math.random().toString(36).slice(2, 8)}`;
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-label", "Text style");
    menu.tabIndex = -1;
    trigger.setAttribute("aria-controls", menu.id);
    BLOCK_TYPES.forEach(([value, text], i) => {
      const o = doc.createElement("div");
      o.className = "fp-block-option";
      o.id = `${menu.id}-${value}`;
      o.dataset.value = value;
      o.setAttribute("role", "option");
      o.setAttribute("aria-selected", "false");
      const preview = doc.createElement("span");
      preview.className = `fp-block-preview fp-block-preview-${value}`;
      preview.textContent = text;
      o.appendChild(preview);
      o.addEventListener("mousedown", (e) => e.preventDefault()); // keep editor selection
      o.addEventListener("mousemove", () => this.setActive(i));
      o.addEventListener("click", () => this.pick(value));
      menu.appendChild(o);
      this.options.push(o);
    });

    trigger.addEventListener("mousedown", (e) => e.preventDefault()); // keep editor focus/selection
    trigger.addEventListener("click", () => (this.isOpen ? this.close(true) : this.open(false)));
    trigger.addEventListener("keydown", (e) => {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        this.open(true, e.key === "ArrowUp" ? -1 : 0);
      }
    });
    menu.addEventListener("keydown", (e) => this.onKey(e));

    this.trigger = trigger;
    this.label = label;
    this.menu = menu;
    this.setValue("");
    doc.body.appendChild(menu);
  }

  get isOpen(): boolean {
    return !this.menu.classList.contains("fp-hidden");
  }

  setValue(value: string): void {
    this.value = value;
    const entry = BLOCK_TYPES.find(([v]) => v === value);
    this.label.textContent = entry ? entry[1] : "—";
    this.trigger.dataset.value = value;
    for (const o of this.options) o.setAttribute("aria-selected", o.dataset.value === value ? "true" : "false");
  }

  setDisabled(disabled: boolean): void {
    this.trigger.disabled = disabled;
    if (disabled) this.close(false);
  }

  private open(focusMenu: boolean, start = 0): void {
    if (this.trigger.disabled || this.isOpen) return;
    const current = this.options.findIndex((o) => o.dataset.value === this.value);
    this.setActive(current >= 0 ? current : start < 0 ? this.options.length - 1 : 0);
    this.menu.classList.remove("fp-hidden");
    this.trigger.setAttribute("aria-expanded", "true");
    this.position();
    this.doc.addEventListener("mousedown", this.onDocMouseDown, true);
    const win = this.doc.defaultView;
    win?.addEventListener("resize", this.onViewportChange);
    win?.addEventListener("scroll", this.onViewportChange, true);
    if (focusMenu) this.menu.focus();
  }

  private position(): void {
    const r = this.trigger.getBoundingClientRect();
    const win = this.doc.defaultView;
    const width = this.menu.offsetWidth || 220;
    const height = this.menu.offsetHeight || 300;
    let left = r.left;
    let top = r.bottom + 4;
    if (win) {
      left = Math.max(8, Math.min(left, win.innerWidth - width - 8));
      if (top + height > win.innerHeight - 8 && r.top - height - 4 >= 8) top = r.top - height - 4;
    }
    this.menu.style.left = `${Math.round(left)}px`;
    this.menu.style.top = `${Math.round(top)}px`;
  }

  private setActive(i: number): void {
    this.active = (i + this.options.length) % this.options.length;
    this.options.forEach((o, j) => o.classList.toggle("fp-active", j === this.active));
    this.menu.setAttribute("aria-activedescendant", this.options[this.active].id);
    this.options[this.active].scrollIntoView?.({ block: "nearest" });
  }

  private onKey(e: KeyboardEvent): void {
    const keys: Record<string, () => void> = {
      ArrowDown: () => this.setActive(this.active + 1),
      ArrowUp: () => this.setActive(this.active - 1),
      Home: () => this.setActive(0),
      End: () => this.setActive(this.options.length - 1),
      Enter: () => this.pick(this.options[this.active].dataset.value!),
      " ": () => this.pick(this.options[this.active].dataset.value!),
      Escape: () => this.close(true),
      Tab: () => this.close(true),
    };
    const digit = /^[0-6]$/.test(e.key) ? +e.key : -1;
    if (digit >= 0) {
      e.preventDefault();
      this.pick(BLOCK_TYPES[digit][0]);
    } else if (keys[e.key]) {
      e.preventDefault();
      keys[e.key]();
    }
  }

  private pick(value: string): void {
    this.close(false);
    this.onPick(value);
  }

  close(refocus: boolean): void {
    if (!this.isOpen) return;
    this.menu.classList.add("fp-hidden");
    this.trigger.setAttribute("aria-expanded", "false");
    this.doc.removeEventListener("mousedown", this.onDocMouseDown, true);
    const win = this.doc.defaultView;
    win?.removeEventListener("resize", this.onViewportChange);
    win?.removeEventListener("scroll", this.onViewportChange, true);
    if (refocus) this.onCancel();
  }

  destroy(): void {
    this.close(false);
    this.menu.remove();
  }
}

/** Renders the minimal formatting toolbar into `mount`, tracking `view` state. Includes link popover & table controls. */
export function createToolbar(mount: HTMLElement, getView: () => EditorView | null): { update(): void; destroy(): void } {
  const doc = mount.ownerDocument;
  const root = doc.createElement("div");
  root.className = "fp-toolbar";
  root.setAttribute("role", "toolbar");
  root.setAttribute("aria-label", "Formatting");

  const popover = new LinkPopover(doc);
  const n = schema.nodes;
  const m = schema.marks;

  const buttons: { spec: ButtonSpec; el: HTMLButtonElement }[] = [];

  const run = (spec: ButtonSpec) => {
    const view = getView();
    if (!view) return;
    if (spec.viewAction) (spec.run as (v: EditorView) => void)(view);
    else {
      (spec.run as Command)(view.state, view.dispatch, view);
      view.focus();
    }
    update();
  };

  const group = (...specs: ButtonSpec[]) => {
    const g = doc.createElement("div");
    g.className = "fp-tb-group";
    for (const spec of specs) {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "fp-tb-btn";
      b.title = spec.title;
      b.setAttribute("aria-label", spec.title);
      b.dataset.cmd = spec.id;
      b.appendChild(svgIcon(spec.label, 18, doc));
      if (spec.active) b.setAttribute("aria-pressed", "false");
      b.addEventListener("mousedown", (e) => e.preventDefault()); // keep editor focus/selection
      b.addEventListener("click", () => run(spec));
      g.appendChild(b);
      buttons.push({ spec, el: b });
    }
    return g;
  };

  const sep = () => {
    const s = doc.createElement("span");
    s.className = "fp-tb-sep";
    s.setAttribute("aria-hidden", "true");
    return s;
  };

  // Block type picker: a custom listbox so each option previews its own style.
  const blockPicker = new BlockTypePicker(doc, (value) => {
    const view = getView();
    if (!view) return;
    setHeading(value === "p" ? 0 : +value.slice(1))(view.state, view.dispatch, view);
    view.focus();
    update();
  }, () => {
    const view = getView();
    if (view && !view.isDestroyed) view.focus();
  });
  const blockGroup = doc.createElement("div");
  blockGroup.className = "fp-tb-group";
  blockGroup.appendChild(blockPicker.trigger);

  const markBtn = (id: string, title: string, label: IconName, mark: typeof m.strong): ButtonSpec => ({
    id,
    title,
    label,
    run: toggleMark(mark),
    active: (s) => isMarkActive(s, mark),
  });

  root.append(
    group(
      { id: "undo", title: `Undo (${MOD}Z)`, label: "undo", run: undoCommand },
      { id: "redo", title: `Redo (${MOD}${isMac ? "⇧Z" : "Y"})`, label: "redo", run: redoCommand },
    ),
    sep(),
    blockGroup,
    sep(),
    group(
      markBtn("bold", `Bold (${MOD}B)`, "bold", m.strong),
      markBtn("italic", `Italic (${MOD}I)`, "italic", m.em),
      markBtn("strike", `Strikethrough (${MOD}${isMac ? "⇧X" : "Shift+X"})`, "strike", m.strike),
      markBtn("code", `Inline code (${MOD}E)`, "code", m.code),
      {
        id: "link",
        title: `Link (${MOD}K)`,
        label: "link",
        viewAction: true,
        run: (view: EditorView) => popover.open(view),
        active: (s) => isMarkActive(s, m.link) || !!markRange(s.selection.$from, m.link),
        enabled: (s) => !s.selection.$from.parent.type.spec.code,
      },
    ),
    sep(),
    group(
      { id: "bullet", title: `Bulleted list (${MOD}${isMac ? "⇧8" : "Shift+8"})`, label: "bullet", run: toggleList(n.bullet_list), active: listActive("bullet_list") },
      { id: "ordered", title: `Numbered list (${MOD}${isMac ? "⇧7" : "Shift+7"})`, label: "ordered", run: toggleList(n.ordered_list), active: listActive("ordered_list") },
      { id: "task", title: `Checklist (${MOD}${isMac ? "⇧9" : "Shift+9"})`, label: "task", run: toggleList(n.task_list), active: listActive("task_list") },
    ),
    sep(),
    group(
      {
        id: "quote",
        title: "Quote",
        label: "quote",
        run: toggleBlockquote(),
        active: (s) => {
          const $f = s.selection.$from;
          for (let d = $f.depth; d > 0; d--) if ($f.node(d).type === n.blockquote) return true;
          return false;
        },
      },
      {
        id: "codeblock",
        title: "Code block",
        label: "codeblock",
        run: toggleCodeBlock(),
        active: (s) => s.selection.$from.parent.type === n.code_block,
      },
      { id: "hr", title: "Horizontal line", label: "hr", run: insertHorizontalRule },
      { id: "table", title: "Insert table", label: "table", run: insertTable(3, 3) },
    ),
  );

  const tableGroup = group(
    { id: "row-before", title: "Insert row above", label: "rowBefore", run: addRowBefore },
    { id: "row-after", title: "Insert row below", label: "rowAfter", run: addRowAfter },
    { id: "col-before", title: "Insert column left", label: "colBefore", run: addColumnBefore },
    { id: "col-after", title: "Insert column right", label: "colAfter", run: addColumnAfter },
    { id: "del-row", title: "Delete row", label: "delRow", run: deleteRow },
    { id: "del-col", title: "Delete column", label: "delCol", run: deleteColumn },
    { id: "del-table", title: "Delete table", label: "delTable", run: deleteTable },
  );
  tableGroup.classList.add("fp-tb-table-group", "fp-hidden");
  const tableSep = sep();
  tableSep.classList.add("fp-hidden");
  root.append(tableSep, tableGroup);
  mount.appendChild(root);

  function update(): void {
    const view = getView();
    const state = view?.state;
    for (const { spec, el } of buttons) {
      let enabled = false;
      let active = false;
      if (state && view?.editable !== false) {
        try {
          enabled = spec.enabled ? spec.enabled(state) : spec.viewAction ? true : !!(spec.run as Command)(state);
          active = spec.active ? spec.active(state) : false;
        } catch {
          enabled = false;
        }
      }
      el.disabled = !enabled && !active;
      el.classList.toggle("fp-active", active);
      if (spec.active) el.setAttribute("aria-pressed", active ? "true" : "false");
    }
    const inTable = !!state && isInTable(state);
    tableGroup.classList.toggle("fp-hidden", !inTable);
    tableSep.classList.toggle("fp-hidden", !inTable);

    let value = "";
    if (state) {
      const parent = state.selection.$from.parent;
      if (parent.type === n.paragraph) value = "p";
      else if (parent.type === n.heading) value = `h${parent.attrs.level}`;
    }
    blockPicker.setValue(value);
    blockPicker.setDisabled(!state || view?.editable === false || (value === "" && !setBlockType(n.paragraph)(state)));
  }

  const onEditorUpdate = (e: Event) => {
    const view = getView();
    const detail = (e as CustomEvent<{ view?: EditorView }>).detail;
    if (!detail?.view || detail.view === view) update();
  };
  const onLinkRequest = (e: Event) => {
    const view = getView();
    const detail = (e as CustomEvent<{ view?: EditorView }>).detail;
    if (view && (!detail?.view || detail.view === view)) popover.open(view);
  };
  doc.addEventListener(EDITOR_UPDATE_EVENT, onEditorUpdate);
  doc.addEventListener(LINK_REQUEST_EVENT, onLinkRequest);
  update();

  return {
    update,
    destroy() {
      doc.removeEventListener(EDITOR_UPDATE_EVENT, onEditorUpdate);
      doc.removeEventListener(LINK_REQUEST_EVENT, onLinkRequest);
      popover.destroy();
      blockPicker.destroy();
      root.remove();
    },
  };
}
