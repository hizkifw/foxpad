/**
 * Editor plugins: input rules, keymaps, y-prosemirror binding, tables, task-item NodeView,
 * plus the editing commands shared with the toolbar.
 */
import {
  baseKeymap,
  chainCommands,
  exitCode,
  lift,
  setBlockType,
  toggleMark,
  wrapIn,
} from "prosemirror-commands";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import type { Attrs, MarkType, Node as PMNode, NodeType, ResolvedPos, Schema } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Command, type Transaction } from "prosemirror-state";
import {
  TableMap,
  addRowAfter,
  columnResizing,
  goToNextCell,
  isInTable,
  selectedRect,
  tableEditing,
} from "prosemirror-tables";
import { findWrapping } from "prosemirror-transform";
import type { EditorView, NodeView } from "prosemirror-view";
import type * as Y from "yjs";
import { redo, undo, ySyncPlugin, yUndoPlugin } from "y-prosemirror";
import { autoPunctuationPlugins } from "./auto-punctuation";
import { cleanLanguage } from "./schema";
import { FoxpadTableView, tableOverflowPlugin } from "./table-overflow";

/** Fired (bubbling, on view.dom) when the user asks to edit a link (Mod-k). detail: { view } */
export const LINK_REQUEST_EVENT = "fp:link-request";
/** Fired on `document` after every editor state update. detail: { view } */
export const EDITOR_UPDATE_EVENT = "fp:editor-update";

export function requestLinkEditor(view: EditorView): void {
  view.dom.dispatchEvent(new CustomEvent(LINK_REQUEST_EVENT, { bubbles: true, detail: { view } }));
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export const undoCmd: Command = (state) => undo(state);
export const redoCmd: Command = (state) => redo(state);

const LIST_TYPES = ["bullet_list", "ordered_list", "task_list"];

/** Innermost list ancestor of the selection start. */
export function findList(state: EditorState): { node: PMNode; pos: number; depth: number } | null {
  const $from = state.selection.$from;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (LIST_TYPES.includes(node.type.name)) return { node, pos: $from.before(d), depth: d };
  }
  return null;
}

function convertList(state: EditorState, listPos: number, list: PMNode, target: NodeType): EditorState["tr"] {
  const s = state.schema;
  const itemType = target.name === "task_list" ? s.nodes.task_item : s.nodes.list_item;
  const items: PMNode[] = [];
  list.forEach((item) => items.push(itemType.create(itemType === s.nodes.task_item ? { checked: !!item.attrs.checked } : null, item.content)));
  const attrs: Attrs = target.name === "ordered_list" ? { order: 1, tight: list.attrs.tight } : { tight: list.attrs.tight };
  const tr = state.tr.replaceWith(listPos, listPos + list.nodeSize, target.create(attrs, items));
  // Node sizes are unchanged, so the old selection positions are still valid.
  try {
    tr.setSelection(Selection.fromJSON(tr.doc, state.selection.toJSON()));
  } catch {
    /* keep mapped selection */
  }
  return tr;
}

/** Toggle a list type: lift out if already that type, convert if another list type, else wrap. */
export function toggleList(listType: NodeType): Command {
  return (state, dispatch) => {
    const found = findList(state);
    const s = state.schema;
    if (found && found.node.type === listType) {
      const itemType = listType === s.nodes.task_list ? s.nodes.task_item : s.nodes.list_item;
      return liftListItem(itemType)(state, dispatch);
    }
    if (found) {
      if (dispatch) dispatch(convertList(state, found.pos, found.node, listType).scrollIntoView());
      return true;
    }
    if (listType === s.nodes.task_list) return wrapInTaskList(false)(state, dispatch);
    return wrapInList(listType)(state, dispatch);
  };
}

function wrapInTaskList(checked: boolean): Command {
  return (state, dispatch) => {
    const s = state.schema;
    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    const wrapping = findWrapping(range, s.nodes.task_list);
    if (!wrapping) return false;
    if (dispatch) {
      const fixed = wrapping.map((w) => (w.type === s.nodes.task_item ? { type: w.type, attrs: { checked } } : w));
      dispatch(state.tr.wrap(range, fixed).scrollIntoView());
    }
    return true;
  };
}

export function toggleBlockquote(): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d).type === state.schema.nodes.blockquote) return lift(state, dispatch);
    }
    return wrapIn(state.schema.nodes.blockquote)(state, dispatch);
  };
}

export function toggleCodeBlock(): Command {
  return (state, dispatch) => {
    const s = state.schema;
    if (state.selection.$from.parent.type === s.nodes.code_block) return setBlockType(s.nodes.paragraph)(state, dispatch);
    return setBlockType(s.nodes.code_block)(state, dispatch);
  };
}

export function setHeading(level: number): Command {
  return (state, dispatch) => {
    const s = state.schema;
    if (level === 0) return setBlockType(s.nodes.paragraph)(state, dispatch);
    return setBlockType(s.nodes.heading, { level })(state, dispatch);
  };
}

export const insertHorizontalRule: Command = (state, dispatch) => {
  const s = state.schema;
  const hr = s.nodes.horizontal_rule;
  const { $from } = state.selection;
  // Not allowed inside tables or code.
  if ($from.parent.type.spec.code || isInTable(state)) return false;
  if (dispatch) {
    let tr = state.tr;
    const parent = $from.parent;
    if (parent.isTextblock && parent.content.size === 0 && state.selection.empty) {
      // Replace the empty paragraph with the rule followed by a fresh paragraph.
      const start = $from.before();
      tr = tr.replaceWith(start, start + parent.nodeSize, [hr.create(), s.nodes.paragraph.create()]);
      tr.setSelection(TextSelection.create(tr.doc, start + 2));
    } else {
      tr = tr.replaceSelectionWith(hr.create());
      // Put the cursor in the block after the rule, creating a paragraph if there is none.
      const end = tr.selection instanceof NodeSelection ? tr.selection.to : tr.selection.from;
      const $end = tr.doc.resolve(end);
      if ($end.nodeAfter?.isTextblock) {
        tr.setSelection(TextSelection.create(tr.doc, end + 1));
      } else if ($end.parent.isTextblock) {
        tr.setSelection(TextSelection.create(tr.doc, end));
      } else {
        tr = tr.insert(end, s.nodes.paragraph.create());
        tr.setSelection(TextSelection.create(tr.doc, end + 1));
      }
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
};

export function createTable(schema: Schema, rows = 3, cols = 3): PMNode {
  const cell = (type: NodeType) => type.createAndFill()!;
  const header = schema.nodes.table_row.create(null, Array.from({ length: cols }, () => cell(schema.nodes.table_header)));
  const body = Array.from({ length: rows - 1 }, () =>
    schema.nodes.table_row.create(null, Array.from({ length: cols }, () => cell(schema.nodes.table_cell))),
  );
  return schema.nodes.table.create(null, [header, ...body]);
}

export function insertTable(rows = 3, cols = 3): Command {
  return (state, dispatch) => {
    if (isInTable(state) || state.selection.$from.parent.type.spec.code) return false;
    if (dispatch) {
      const table = createTable(state.schema, rows, cols);
      const { $from } = state.selection;
      let tr = state.tr;
      let insertPos: number;
      if ($from.parent.isTextblock && $from.parent.content.size === 0 && $from.depth > 0) {
        insertPos = $from.before();
        tr = tr.replaceWith(insertPos, insertPos + $from.parent.nodeSize, table);
      } else {
        tr = tr.replaceSelectionWith(table);
        insertPos = tr.mapping.map(state.selection.from, -1);
        // Locate the inserted table.
        const $p = tr.doc.resolve(Math.min(insertPos, tr.doc.content.size));
        insertPos = $p.nodeAfter?.type === state.schema.nodes.table ? $p.pos : findTableAfter(tr.doc, insertPos);
      }
      const tableNode = tr.doc.nodeAt(insertPos);
      const end = insertPos + (tableNode?.nodeSize ?? 0);
      if (tableNode && !tr.doc.resolve(end).nodeAfter) tr = tr.insert(end, state.schema.nodes.paragraph.create());
      // Cursor into the first cell: table > row > cell > paragraph.
      tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 4)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

function findTableAfter(doc: PMNode, from: number): number {
  let found = from;
  doc.nodesBetween(from, doc.content.size, (node, pos) => {
    if (found !== from) return false;
    if (node.type.name === "table") {
      found = pos;
      return false;
    }
    return true;
  });
  return found;
}

/** Range of a mark around a position (for editing links under the cursor). */
export function markRange($pos: ResolvedPos, type: MarkType): { from: number; to: number } | null {
  const parent = $pos.parent;
  const start = $pos.parentOffset;
  let index = parent.childAfter(start).index;
  let child = parent.maybeChild(index);
  let mark = child && type.isInSet(child.marks);
  if (!mark && start > 0) {
    const before = parent.childBefore(start);
    index = before.index;
    child = parent.maybeChild(index);
    mark = child && type.isInSet(child.marks);
  }
  if (!mark) return null;
  let startIndex = index;
  let endIndex = index + 1;
  while (startIndex > 0 && mark.isInSet(parent.child(startIndex - 1).marks)) startIndex--;
  while (endIndex < parent.childCount && mark.isInSet(parent.child(endIndex).marks)) endIndex++;
  let from = $pos.start();
  for (let i = 0; i < startIndex; i++) from += parent.child(i).nodeSize;
  let to = from;
  for (let i = startIndex; i < endIndex; i++) to += parent.child(i).nodeSize;
  return { from, to };
}

export function isMarkActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

/** Enter inside a table cell: move to the same column in the next row, adding a row at the end. */
const tableEnter: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const moveTo = (tr: Transaction) => {
    const table = tr.doc.nodeAt(rect.tableStart - 1);
    if (!table) return tr;
    const map = TableMap.get(table);
    const pos = rect.tableStart + map.positionAt(rect.bottom, rect.left, table);
    return tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1))).scrollIntoView();
  };
  if (rect.bottom >= rect.map.height) {
    if (dispatch) addRowAfter(state, (tr) => dispatch(moveTo(tr)));
    return true;
  }
  if (dispatch) dispatch(moveTo(state.tr));
  return true;
};

/** Enter on a paragraph that reads "```lang": turn it into a code block. */
const fenceEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== state.schema.nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
  const m = /^```([^\s`]*)$/.exec($from.parent.textContent);
  if (!m) return false;
  if (dispatch) {
    const start = $from.before();
    const tr = state.tr.replaceWith(
      start,
      start + $from.parent.nodeSize,
      state.schema.nodes.code_block.create({ language: cleanLanguage(m[1]) }),
    );
    tr.setSelection(TextSelection.create(tr.doc, start + 1));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// ---------------------------------------------------------------------------------------------
// Input rules
// ---------------------------------------------------------------------------------------------

function markInputRule(regexp: RegExp, markType: MarkType, markerLen: number): InputRule {
  return new InputRule(regexp, (state, match, start, end) => {
    const inner = match[1];
    if (!inner) return null;
    const $start = state.doc.resolve(start);
    if (!$start.parent.type.allowsMarkType(markType)) return null;
    const full = match[0];
    // Text in the doc covers [start, end); the final typed character is not inserted yet.
    const innerStart = start + full.length - markerLen - inner.length;
    const innerEnd = innerStart + inner.length;
    const markerStart = innerStart - markerLen;
    // Don't apply over existing code.
    if (state.doc.rangeHasMark(innerStart, innerEnd, state.schema.marks.code) && markType !== state.schema.marks.code) return null;
    const tr = state.tr;
    if (end > innerEnd) tr.delete(innerEnd, end);
    tr.delete(markerStart, innerStart);
    tr.addMark(markerStart, markerStart + inner.length, markType.create());
    tr.removeStoredMark(markType);
    return tr;
  });
}

function taskInputRule(schema: Schema): InputRule {
  return new InputRule(/^\s*\[([ xX]?)\]\s$/, (state, match, start, end) => {
    const checked = /x/i.test(match[1]);
    const $start = state.doc.resolve(start);
    const para = $start.parent;
    if (para.type !== schema.nodes.paragraph) return null;
    const itemDepth = $start.depth - 1;
    const item = $start.node(itemDepth);
    // Typed "[ ] " at the start of a bullet list item: convert the whole list to a task list.
    if (item && item.type === schema.nodes.list_item && $start.index(itemDepth) === 0) {
      const list = $start.node(itemDepth - 1);
      if (list.type !== schema.nodes.bullet_list) return null;
      const listPos = $start.before(itemDepth - 1);
      const itemIndex = $start.index(itemDepth - 1);
      const tr = state.tr.delete(start, end);
      const cursor = tr.selection.from;
      const newList = tr.doc.nodeAt(listPos)!;
      const items: PMNode[] = [];
      newList.forEach((li, _o, i) =>
        items.push(schema.nodes.task_item.create({ checked: i === itemIndex ? checked : false }, li.content)),
      );
      tr.replaceWith(listPos, listPos + newList.nodeSize, schema.nodes.task_list.create({ tight: list.attrs.tight }, items));
      tr.setSelection(TextSelection.create(tr.doc, cursor));
      return tr;
    }
    // Otherwise wrap the paragraph in a new task list.
    const tr = state.tr.delete(start, end);
    const $pos = tr.doc.resolve(start);
    const range = $pos.blockRange();
    if (!range) return null;
    const wrapping = findWrapping(range, schema.nodes.task_list);
    if (!wrapping) return null;
    tr.wrap(
      range,
      wrapping.map((w) => (w.type === schema.nodes.task_item ? { type: w.type, attrs: { checked } } : w)),
    );
    return tr;
  });
}

function hrInputRule(schema: Schema): InputRule {
  return new InputRule(/^(?:---|___|\*\*\*)$/, (state, _match, start) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== schema.nodes.paragraph || $start.depth === 0) return null;
    const from = $start.before();
    const to = $start.after();
    const tr = state.tr.replaceWith(from, to, [schema.nodes.horizontal_rule.create(), schema.nodes.paragraph.create()]);
    tr.setSelection(TextSelection.create(tr.doc, from + 2));
    return tr;
  });
}

export function buildInputRules(schema: Schema): Plugin {
  const n = schema.nodes;
  const m = schema.marks;
  const rules: InputRule[] = [
    textblockTypeInputRule(/^(#{1,6})\s$/, n.heading, (match) => ({ level: match[1].length })),
    wrappingInputRule(/^\s*>\s$/, n.blockquote),
    wrappingInputRule(/^\s*([-+*])\s$/, n.bullet_list),
    wrappingInputRule(
      /^(\d+)\.\s$/,
      n.ordered_list,
      (match) => ({ order: +match[1] }),
      (match, node) => node.childCount + node.attrs.order === +match[1],
    ),
    taskInputRule(schema),
    textblockTypeInputRule(/^```([^\s`]*)\s$/, n.code_block, (match) => ({ language: cleanLanguage(match[1]) })),
    hrInputRule(schema),
    markInputRule(/\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, m.strong, 2),
    markInputRule(/__([^_\s](?:[^_]*[^_\s])?)__$/, m.strong, 2),
    markInputRule(/(?:^|[^*])\*([^*\s](?:[^*]*[^*\s])?)\*$/, m.em, 1),
    markInputRule(/(?:^|[^_\w])_([^_\s](?:[^_]*[^_\s])?)_$/, m.em, 1),
    markInputRule(/~~([^~\s](?:[^~]*[^~\s])?)~~$/, m.strike, 2),
    markInputRule(/`([^`]+)`$/, m.code, 1),
  ];
  return inputRules({ rules });
}

// ---------------------------------------------------------------------------------------------
// Keymaps
// ---------------------------------------------------------------------------------------------

export function buildKeymaps(schema: Schema): Plugin[] {
  const n = schema.nodes;
  const m = schema.marks;
  const mac = typeof navigator !== "undefined" ? /Mac|iP(hone|[oa]d)/.test(navigator.platform) : false;

  const keys: Record<string, Command> = {
    "Mod-z": undoCmd,
    "Mod-Shift-z": redoCmd,
    "Backspace": undoInputRule,
    "Mod-b": toggleMark(m.strong),
    "Mod-i": toggleMark(m.em),
    "Mod-Shift-x": toggleMark(m.strike),
    "Mod-e": toggleMark(m.code),
    "Mod-k": (_state, dispatch, view) => {
      if (dispatch && view) requestLinkEditor(view);
      return true;
    },
    "Mod-Alt-0": setHeading(0),
    "Mod-Shift-7": toggleList(n.ordered_list),
    "Mod-Shift-8": toggleList(n.bullet_list),
    "Mod-Shift-9": toggleList(n.task_list),
    "Mod-Shift-.": toggleBlockquote(),
    "Mod-Enter": exitCode,
    "Shift-Enter": chainCommands(exitCode, (state, dispatch) => {
      if (dispatch) dispatch(state.tr.replaceSelectionWith(n.hard_break.create()).scrollIntoView());
      return true;
    }),
  };
  if (!mac) keys["Mod-y"] = redoCmd;
  for (let i = 1; i <= 6; i++) keys[`Mod-Alt-${i}`] = setHeading(i);

  const tableKeys: Record<string, Command> = {
    Tab: goToNextCell(1),
    "Shift-Tab": goToNextCell(-1),
    Enter: tableEnter,
  };

  const listKeys: Record<string, Command> = {
    Enter: chainCommands(splitListItem(n.list_item), splitListItem(n.task_item, { checked: false }), fenceEnter),
    Tab: chainCommands(sinkListItem(n.list_item), sinkListItem(n.task_item)),
    "Shift-Tab": chainCommands(liftListItem(n.list_item), liftListItem(n.task_item)),
    "Mod-]": chainCommands(sinkListItem(n.list_item), sinkListItem(n.task_item)),
    "Mod-[": chainCommands(liftListItem(n.list_item), liftListItem(n.task_item)),
  };

  return [keymap(keys), keymap(tableKeys), keymap(listKeys), keymap(baseKeymap)];
}

// ---------------------------------------------------------------------------------------------
// Task item NodeView
// ---------------------------------------------------------------------------------------------

export class TaskItemView implements NodeView {
  dom: HTMLLIElement;
  contentDOM: HTMLDivElement;
  private checkbox: HTMLInputElement;

  constructor(
    private node: PMNode,
    private view: EditorView,
    private getPos: () => number | undefined,
  ) {
    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement("li");
    this.dom.className = "fp-task-item";
    this.dom.setAttribute("data-type", "task-item");
    const box = doc.createElement("span");
    box.className = "fp-task-checkbox";
    box.contentEditable = "false";
    this.checkbox = doc.createElement("input");
    this.checkbox.type = "checkbox";
    this.checkbox.tabIndex = -1;
    this.checkbox.setAttribute("aria-label", "Toggle task");
    this.checkbox.addEventListener("mousedown", (e) => e.preventDefault());
    this.checkbox.addEventListener("click", (e) => {
      e.preventDefault();
      this.toggle();
      // preventDefault() makes the browser restore the box's pre-click state *after* dispatch (and after
      // microtasks), which would undo the sync done by update(); re-sync once the event is fully done.
      setTimeout(() => this.sync(), 0);
    });
    box.appendChild(this.checkbox);
    this.contentDOM = doc.createElement("div");
    this.contentDOM.className = "fp-task-content";
    this.dom.append(box, this.contentDOM);
    this.sync();
  }

  private sync(): void {
    const checked = !!this.node.attrs.checked;
    this.checkbox.checked = checked;
    this.dom.setAttribute("data-checked", checked ? "true" : "false");
    this.dom.classList.toggle("fp-checked", checked);
  }

  private toggle(): void {
    if (!this.view.editable) return;
    const pos = this.getPos();
    if (pos == null) return;
    const node = this.view.state.doc.nodeAt(pos);
    if (!node || node.type.name !== "task_item") return;
    this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: !node.attrs.checked }));
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    // The browser may have toggled the box itself; re-sync after the event loop.
    setTimeout(() => this.sync(), 0);
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target === this.checkbox;
  }

  ignoreMutation(mutation: MutationRecord | { type: "selection"; target: Node }): boolean {
    if (mutation.type === "selection") return false;
    return !this.contentDOM.contains(mutation.target);
  }
}

// ---------------------------------------------------------------------------------------------
// Code block NodeView (editable language label)
// ---------------------------------------------------------------------------------------------

export class CodeBlockView implements NodeView {
  dom: HTMLDivElement;
  contentDOM: HTMLElement;
  private pre: HTMLPreElement;
  private input: HTMLInputElement;
  private editing = false;

  constructor(
    private node: PMNode,
    private view: EditorView,
    private getPos: () => number | undefined,
  ) {
    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement("div");
    this.dom.className = "fp-code-wrap";

    this.pre = doc.createElement("pre");
    this.pre.className = "fp-code-block";
    this.contentDOM = doc.createElement("code");
    this.pre.appendChild(this.contentDOM);

    this.input = doc.createElement("input");
    this.input.type = "text";
    this.input.className = "fp-code-lang";
    this.input.placeholder = "plain text";
    this.input.setAttribute("aria-label", "Code block language");
    this.input.spellcheck = false;
    this.input.autocomplete = "off";

    this.input.addEventListener("focus", () => {
      if (!this.view.editable) {
        this.input.blur();
        return;
      }
      this.editing = true;
      this.input.select();
    });
    this.input.addEventListener("input", () => this.autosize());
    this.input.addEventListener("blur", () => {
      if (!this.editing) return;
      this.editing = false;
      this.commit();
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.editing = false;
        this.commit();
        this.focusCode();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.editing = false;
        this.syncInput();
        this.focusCode();
      }
    });

    this.dom.append(this.pre, this.input);
    this.sync();
  }

  private sync(): void {
    const lang = (this.node.attrs.language as string | null) || null;
    if (lang) {
      this.pre.setAttribute("data-language", lang);
      this.contentDOM.className = `language-${lang}`;
    } else {
      this.pre.removeAttribute("data-language");
      this.contentDOM.className = "";
    }
    this.dom.classList.toggle("fp-has-lang", !!lang);
    this.input.readOnly = !this.view.editable;
    if (!this.editing) this.syncInput();
  }

  private syncInput(): void {
    this.input.value = (this.node.attrs.language as string | null) ?? "";
    this.autosize();
  }

  private autosize(): void {
    const len = (this.input.value || this.input.placeholder).length;
    this.input.size = Math.max(2, Math.min(len, 24));
  }

  private commit(): void {
    if (!this.view.editable) return;
    const pos = this.getPos();
    if (pos == null) return;
    const node = this.view.state.doc.nodeAt(pos);
    if (!node || node.type !== this.node.type) return;
    const next = cleanLanguage(this.input.value);
    if ((node.attrs.language ?? null) !== next) {
      this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, language: next }));
    }
    this.syncInput();
  }

  private focusCode(): void {
    const pos = this.getPos();
    if (pos != null) {
      const target = Math.min(pos + 1, this.view.state.doc.content.size);
      this.view.dispatch(this.view.state.tr.setSelection(TextSelection.near(this.view.state.doc.resolve(target))));
    }
    this.view.focus();
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target === this.input;
  }

  ignoreMutation(mutation: MutationRecord | { type: "selection"; target: Node }): boolean {
    if (mutation.type === "selection") return false;
    return !this.contentDOM.contains(mutation.target);
  }
}

// ---------------------------------------------------------------------------------------------
// Trailing paragraph (prevents getting trapped inside a trailing code block / table / quote / hr)
// ---------------------------------------------------------------------------------------------

const TRAILING_TRAP_TYPES = new Set(["code_block", "table", "blockquote", "horizontal_rule"]);
const trailingParagraphKey = new PluginKey("fp-trailing-paragraph");

export function trailingParagraphPlugin(schema: Schema): Plugin {
  const needsTrailing = (doc: PMNode): boolean => {
    const last = doc.lastChild;
    return !!last && TRAILING_TRAP_TYPES.has(last.type.name);
  };
  return new Plugin({
    key: trailingParagraphKey,
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      if (!needsTrailing(newState.doc)) return null;
      return newState.tr
        .insert(newState.doc.content.size, schema.nodes.paragraph.create())
        .setMeta("addToHistory", false);
    },
    view(editorView) {
      queueMicrotask(() => {
        if (editorView.isDestroyed || !editorView.editable) return;
        if (!needsTrailing(editorView.state.doc)) return;
        editorView.dispatch(
          editorView.state.tr
            .insert(editorView.state.doc.content.size, schema.nodes.paragraph.create())
            .setMeta("addToHistory", false),
        );
      });
      return {};
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------------------------

const updateEventKey = new PluginKey("fp-update-event");

function updateEventPlugin(): Plugin {
  return new Plugin({
    key: updateEventKey,
    view: (view) => {
      const fire = () =>
        view.dom.ownerDocument.dispatchEvent(new CustomEvent(EDITOR_UPDATE_EVENT, { detail: { view } }));
      queueMicrotask(fire);
      return {
        update: fire,
      };
    },
  });
}

export function nodeViewsPlugin(): Plugin {
  return new Plugin({
    props: {
      nodeViews: {
        task_item: (node, view, getPos) => new TaskItemView(node, view, getPos),
        code_block: (node, view, getPos) => new CodeBlockView(node, view, getPos),
      },
    },
  });
}

/**
 * All editor plugins. `fragment` is the Y.XmlFragment the editor is bound to; pass null for a
 * standalone (non-collaborative) editor, in which case undo/redo bindings are inert.
 * `autoPunctuation` sets the initial state of Auto Punctuation Formatting (off by default).
 */
export function buildPlugins(
  schema: Schema,
  fragment: Y.XmlFragment | null,
  vimPlugin?: Plugin | null,
  autoPunctuation = false,
): Plugin[] {
  const plugins: Plugin[] = [];
  if (fragment) plugins.push(ySyncPlugin(fragment), yUndoPlugin());
  if (vimPlugin) plugins.push(vimPlugin);
  plugins.push(
    buildInputRules(schema),
    ...autoPunctuationPlugins(autoPunctuation),
    ...buildKeymaps(schema),
    dropCursor({ class: "fp-dropcursor" }),
    gapCursor(),
    columnResizing({ cellMinWidth: 48, View: FoxpadTableView }),
    tableEditing(),
    tableOverflowPlugin(),
    nodeViewsPlugin(),
    trailingParagraphPlugin(schema),
    updateEventPlugin(),
  );
  return plugins;
}
