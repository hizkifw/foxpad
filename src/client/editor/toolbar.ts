/**
 * Minimal Google-Docs-style formatting toolbar with a link popover and contextual table controls.
 *
 * CSS class names used (for the styling agent):
 *   fp-toolbar            root element (role=toolbar)
 *   fp-tb-group           group of related controls
 *   fp-tb-sep             vertical separator between groups
 *   fp-tb-btn             toolbar button (contains an .fp-icon svg)
 *   fp-tb-select          block type <select>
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

  // Block type select
  const select = doc.createElement("select");
  select.className = "fp-tb-select";
  select.title = "Text style";
  select.setAttribute("aria-label", "Text style");
  const options: [string, string][] = [
    ["", "—"],
    ["p", "Normal text"],
    ["h1", "Heading 1"],
    ["h2", "Heading 2"],
    ["h3", "Heading 3"],
    ["h4", "Heading 4"],
    ["h5", "Heading 5"],
    ["h6", "Heading 6"],
  ];
  for (const [value, label] of options) {
    const o = doc.createElement("option");
    o.value = value;
    o.textContent = label;
    if (!value) {
      o.disabled = true;
      o.hidden = true;
    }
    select.appendChild(o);
  }
  select.addEventListener("change", () => {
    const view = getView();
    if (!view || !select.value) return;
    const level = select.value === "p" ? 0 : +select.value.slice(1);
    setHeading(level)(view.state, view.dispatch, view);
    view.focus();
    update();
  });
  const blockGroup = doc.createElement("div");
  blockGroup.className = "fp-tb-group";
  blockGroup.appendChild(select);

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
    select.value = value;
    select.disabled = !state || (value === "" && !setBlockType(n.paragraph)(state));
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
      root.remove();
    },
  };
}
