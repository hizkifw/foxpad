/**
 * Schema-agnostic ProseMirror editing operations for Vim mode:
 * operators (`d`, `c`, `y`), line opening (`o`, `O`), pasting (`p`, `P`),
 * line joining (`J`), character replacement (`r`), and case toggling (`~`).
 */
import { Fragment, Slice, type Node as PMNode, type NodeType, type Schema } from "prosemirror-model";
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import {
  charIndexAt,
  charSizeAt,
  clampToNormalPos,
  firstNonBlankPos,
  getAllLines,
  getLineAt,
  getLineChars,
  getLineIndexAt,
} from "./motions";
import type { LineRange, OperatorName, VimRegister } from "./types";

export interface EditOutcome {
  /** Transaction to dispatch, or null for non-mutating operations like yank (`y`). */
  readonly tr: Transaction | null;
  /** Register updated by the operation, if any. */
  readonly register?: VimRegister;
  /** Whether the operation transitions into Insert mode. */
  readonly enterInsert?: boolean;
  /** Target cursor position when `tr` is null (e.g. yank snaps cursor to start of yanked range). */
  readonly cursorPos?: number;
}

/** Resolve the schema's default textblock type (typically `paragraph`). */
export function defaultBlockType(schema: Schema): NodeType {
  if (schema.nodes.paragraph) return schema.nodes.paragraph;
  const fallback = schema.topNodeType.contentMatch.defaultType;
  if (fallback && fallback.isTextblock) return fallback;
  for (const name of Object.keys(schema.nodes)) {
    const t = schema.nodes[name];
    if (t.isTextblock && !t.spec.code) return t;
  }
  return schema.topNodeType;
}

/** True if `node` is a table structural node (via `prosemirror-tables` `tableRole` spec). */
function isTableRole(node: PMNode): boolean {
  return typeof node.type.spec.tableRole === "string";
}

/**
 * Find the tightest ancestor of `line` that can be cleanly deleted without breaking
 * schema content constraints. Returns `{ kind: "delete", from, to }`, `{ kind: "clear" }`
 * (e.g. inside a table cell), or `{ kind: "reset-doc" }` (only block in the document).
 */
function findDeletableTarget(
  doc: PMNode,
  line: LineRange,
): { kind: "delete"; from: number; to: number } | { kind: "clear" } | { kind: "reset-doc" } {
  const $pos = doc.resolve(line.from);
  for (let d = $pos.depth; d >= 1; d--) {
    const node = $pos.node(d);
    const parent = $pos.node(d - 1);
    const idx = $pos.index(d - 1);
    if (isTableRole(parent)) {
      return { kind: "clear" };
    }
    if (parent.canReplace(idx, idx + 1, Fragment.empty)) {
      return { kind: "delete", from: $pos.before(d), to: $pos.after(d) };
    }
    // Keep walking up if `node` was the sole required child of `parent` (e.g. single item in a list).
    void node;
  }
  return { kind: "reset-doc" };
}

/**
 * Find the outer node representing `line` for linewise yank (e.g. the `list_item`
 * if this line is the sole paragraph of a list item, otherwise the textblock itself).
 */
function findLinewiseNodeRange(doc: PMNode, line: LineRange): { from: number; to: number } {
  const $pos = doc.resolve(line.from);
  let bestDepth = $pos.depth;
  for (let d = $pos.depth; d >= 1; d--) {
    const parent = $pos.node(d - 1);
    if (d === 1 || isTableRole(parent)) break;
    // If parent is a single-item container like `list_item`/`task_item` wrapping just this block,
    // include it when its own parent can repeat it (e.g. `bullet_list`, `task_list`).
    if (parent.childCount === 1 && d >= 2) {
      const grandParent = $pos.node(d - 2);
      const parentIdx = $pos.index(d - 2);
      if (!isTableRole(grandParent) && grandParent.canReplaceWith(parentIdx, parentIdx, parent.type)) {
        bestDepth = d - 1;
        continue;
      }
    }
    break;
  }
  return { from: $pos.before(bestDepth), to: $pos.after(bestDepth) };
}

/** Extract a linewise `VimRegister` covering `lines[startIdx..endIdx]`. */
function extractLinewiseRegister(doc: PMNode, lines: readonly LineRange[], startIdx: number, endIdx: number): VimRegister {
  const first = lines[startIdx];
  const last = lines[endIdx];
  const textParts: string[] = [];
  for (let i = startIdx; i <= endIdx; i++) {
    textParts.push(doc.textBetween(lines[i].from, lines[i].to, "\n", "\uFFFC"));
  }
  const text = textParts.join("\n");

  // All lines inside the same code block: keep plain code text slice.
  if (first.isCodeLine && last.isCodeLine && first.blockStart === last.blockStart) {
    const frag = text ? Fragment.from(doc.type.schema.text(text)) : Fragment.empty;
    return { slice: new Slice(frag, 0, 0), text, linewise: true };
  }

  // Collect full block nodes for each covered logical line (deduplicating code blocks).
  const nodes: PMNode[] = [];
  const seenRanges = new Set<string>();
  for (let i = startIdx; i <= endIdx; i++) {
    const l = lines[i];
    if (l.isCodeLine) {
      const codeText = doc.textBetween(l.from, l.to, "\n", "\uFFFC");
      const para = defaultBlockType(doc.type.schema).create(
        null,
        codeText ? doc.type.schema.text(codeText) : null,
      );
      nodes.push(para);
    } else {
      const r = findLinewiseNodeRange(doc, l);
      const key = `${r.from}:${r.to}`;
      if (!seenRanges.has(key)) {
        seenRanges.add(key);
        const node = doc.nodeAt(r.from);
        if (node) nodes.push(node);
      }
    }
  }
  return { slice: new Slice(Fragment.from(nodes), 0, 0), text, linewise: true };
}

/** Build a `VimRegister` from plain text (e.g. the host clipboard). */
export function registerFromText(state: EditorState, text: string): VimRegister {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized) return { slice: Slice.empty, text: "", linewise: false };
  if (!normalized.includes("\n")) {
    return {
      slice: new Slice(Fragment.from(state.schema.text(normalized)), 0, 0),
      text: normalized,
      linewise: false,
    };
  }
  const content = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = content.split("\n");
  const paraType = defaultBlockType(state.schema);
  const nodes = lines.map((line) => paraType.create(null, line ? state.schema.text(line) : null));
  return {
    slice: new Slice(Fragment.from(nodes), 0, 0),
    text: lines.join("\n"),
    linewise: true,
  };
}

/** Append `b` to `a` for uppercase named-register writes (`"Ayy`). */
export function appendRegisters(a: VimRegister, b: VimRegister): VimRegister {
  if (a.linewise !== b.linewise) return b;
  return {
    slice: new Slice(a.slice.content.append(b.slice.content), a.slice.openStart, b.slice.openEnd),
    text: a.linewise ? `${a.text}\n${b.text}` : a.text + b.text,
    linewise: a.linewise,
  };
}

/** Extract a characterwise `VimRegister` covering `[from, to)`. */
function extractCharwiseRegister(doc: PMNode, from: number, to: number): VimRegister {
  const safeFrom = Math.max(0, Math.min(from, doc.content.size));
  const safeTo = Math.max(safeFrom, Math.min(to, doc.content.size));
  return {
    slice: doc.slice(safeFrom, safeTo),
    text: doc.textBetween(safeFrom, safeTo, "\n", "\uFFFC"),
    linewise: false,
  };
}

/** Delete a single logical line (or contiguous code-line range) inside `tr`. */
function deleteLineSpanInTr(tr: Transaction, startIdx: number, endIdx: number): void {
  const lines = getAllLines(tr.doc);
  if (startIdx < 0 || endIdx >= lines.length || startIdx > endIdx) return;

  const first = lines[startIdx];
  const last = lines[endIdx];

  // Contiguous lines inside the same code block.
  if (first.isCodeLine && last.isCodeLine && first.blockStart === last.blockStart) {
    if (first.from === first.blockStart && last.to === last.blockEnd) {
      // Whole code block selected: remove the block node itself.
      const target = findDeletableTarget(tr.doc, first);
      if (target.kind === "delete") {
        tr.delete(target.from, target.to);
      } else if (target.kind === "clear") {
        tr.delete(first.blockStart, first.blockEnd);
      } else {
        const empty = defaultBlockType(tr.doc.type.schema).createAndFill();
        if (empty) tr.replaceWith(0, tr.doc.content.size, empty);
      }
    } else if (last.to < last.blockEnd) {
      // Delete lines plus the trailing newline.
      tr.delete(first.from, last.to + 1);
    } else {
      // Deleting the final line(s) of a code block: remove preceding newline too.
      tr.delete(first.from - 1, last.to);
    }
    return;
  }

  // Delete from bottom to top so earlier positions remain valid and schema constraints always hold.
  let i = endIdx;
  while (i >= startIdx) {
    const curLines = getAllLines(tr.doc);
    if (i >= curLines.length) {
      i--;
      continue;
    }
    const line = curLines[i];
    if (line.isCodeLine) {
      // Batch contiguous lines in this same code block.
      let j = i;
      while (j - 1 >= startIdx && curLines[j - 1].isCodeLine && curLines[j - 1].blockStart === line.blockStart) {
        j--;
      }
      deleteLineSpanInTr(tr, j, i);
      i = j - 1;
      continue;
    }

    const target = findDeletableTarget(tr.doc, line);
    if (target.kind === "delete") {
      tr.delete(target.from, target.to);
    } else if (target.kind === "clear") {
      if (line.from < line.to) tr.delete(line.from, line.to);
    } else {
      const empty = defaultBlockType(tr.doc.type.schema).createAndFill();
      if (empty) tr.replaceWith(0, tr.doc.content.size, empty);
    }
    i--;
  }
}

/* -------------------------------------------------------------------------- */
/* Operators: d, c, y                                                         */
/* -------------------------------------------------------------------------- */

/** Apply a linewise operator (`dd`, `cc`, `yy`, `dj`, `V` + `d`/`c`/`y`) over `lines[startIdx..endIdx]`. */
export function applyLinewiseOperator(
  state: EditorState,
  op: OperatorName,
  startIdx: number,
  endIdx: number,
): EditOutcome {
  const lines = getAllLines(state.doc);
  if (lines.length === 0) return { tr: null };
  const s = Math.max(0, Math.min(startIdx, endIdx));
  const e = Math.min(lines.length - 1, Math.max(startIdx, endIdx));
  const register = extractLinewiseRegister(state.doc, lines, s, e);

  if (op === "y") {
    return { tr: null, register, cursorPos: firstNonBlankPos(state.doc, lines[s]) };
  }

  const tr = state.tr;

  if (op === "c") {
    // Keep the first line's block structure, delete any additional lines, clear the first line.
    if (e > s) {
      if (lines[s].isCodeLine && lines[e].isCodeLine && lines[s].blockStart === lines[e].blockStart) {
        tr.delete(lines[s].from, lines[e].to);
      } else {
        deleteLineSpanInTr(tr, s + 1, e);
        const updatedLines = getAllLines(tr.doc);
        const firstLine = updatedLines[Math.min(s, updatedLines.length - 1)];
        if (firstLine && firstLine.from < firstLine.to) {
          tr.delete(firstLine.from, firstLine.to);
        }
      }
    } else {
      const firstLine = lines[s];
      if (firstLine.from < firstLine.to) tr.delete(firstLine.from, firstLine.to);
    }
    const finalLines = getAllLines(tr.doc);
    const targetLine = finalLines[Math.min(s, finalLines.length - 1)];
    const cursorPos = targetLine ? targetLine.from : 1;
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(cursorPos, tr.doc.content.size)))).scrollIntoView();
    return { tr, register, enterInsert: true };
  }

  // Delete (`d`).
  deleteLineSpanInTr(tr, s, e);
  const afterLines = getAllLines(tr.doc);
  const targetIdx = Math.min(s, Math.max(0, afterLines.length - 1));
  const targetPos = afterLines[targetIdx] ? firstNonBlankPos(tr.doc, afterLines[targetIdx]) : 1;
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(targetPos, tr.doc.content.size)))).scrollIntoView();
  return { tr, register, enterInsert: false };
}

/** Apply a characterwise operator (`d`, `c`, `y`) over `[from, to)`. */
export function applyCharwiseOperator(
  state: EditorState,
  op: OperatorName,
  from: number,
  to: number,
): EditOutcome {
  const safeFrom = Math.max(0, Math.min(from, to));
  const safeTo = Math.min(state.doc.content.size, Math.max(from, to));

  if (safeFrom === safeTo) {
    return { tr: null, enterInsert: op === "c" };
  }

  const register = extractCharwiseRegister(state.doc, safeFrom, safeTo);

  if (op === "y") {
    return { tr: null, register, cursorPos: clampToNormalPos(state.doc, safeFrom) };
  }

  const tr = state.tr;
  const $from = tr.doc.resolve(safeFrom);
  const $to = tr.doc.resolve(safeTo);

  // If crossing table cell boundaries, clear each affected textblock slice safely instead of breaking the table.
  if (inDifferentTableCells($from, $to)) {
    const lines = getAllLines(tr.doc);
    const sIdx = getLineIndexAt(lines, safeFrom);
    const eIdx = getLineIndexAt(lines, safeTo);
    for (let i = eIdx; i >= sIdx; i--) {
      const l = lines[i];
      const delFrom = i === sIdx ? Math.max(l.from, safeFrom) : l.from;
      const delTo = i === eIdx ? Math.min(l.to, safeTo) : l.to;
      if (delFrom < delTo) tr.delete(delFrom, delTo);
    }
  } else {
    tr.delete(safeFrom, safeTo);
  }

  const mappedPos = Math.min(tr.mapping.map(safeFrom, -1), tr.doc.content.size);
  if (op === "c") {
    tr.setSelection(TextSelection.near(tr.doc.resolve(mappedPos))).scrollIntoView();
    return { tr, register, enterInsert: true };
  }

  const normalPos = clampToNormalPos(tr.doc, mappedPos);
  tr.setSelection(TextSelection.near(tr.doc.resolve(normalPos))).scrollIntoView();
  return { tr, register, enterInsert: false };
}

function inDifferentTableCells($a: ReturnType<PMNode["resolve"]>, $b: ReturnType<PMNode["resolve"]>): boolean {
  let cellA = -1;
  let cellB = -1;
  for (let d = $a.depth; d > 0; d--) {
    const role = $a.node(d).type.spec.tableRole;
    if (role === "cell" || role === "header_cell") {
      cellA = $a.before(d);
      break;
    }
  }
  for (let d = $b.depth; d > 0; d--) {
    const role = $b.node(d).type.spec.tableRole;
    if (role === "cell" || role === "header_cell") {
      cellB = $b.before(d);
      break;
    }
  }
  return cellA !== cellB;
}

/* -------------------------------------------------------------------------- */
/* Open line (o / O)                                                          */
/* -------------------------------------------------------------------------- */

/** Open a new line below (`o`) or above (`O`) the current line and place cursor inside it. */
export function openNewLine(state: EditorState, below: boolean): EditOutcome {
  const pos = state.selection.head;
  const line = getLineAt(state.doc, pos);
  if (!line) return { tr: null, enterInsert: true };

  const tr = state.tr;

  if (line.isCodeLine) {
    const insertAt = below ? line.to : line.from;
    tr.insertText("\n", insertAt, insertAt);
    const cursorPos = below ? insertAt + 1 : insertAt;
    tr.setSelection(TextSelection.create(tr.doc, cursorPos)).scrollIntoView();
    return { tr, enterInsert: true };
  }

  const $pos = state.doc.resolve(line.from);

  // If inside a repeatable item container (e.g. list_item, task_item), insert a sibling item.
  for (let d = $pos.depth; d >= 1; d--) {
    const node = $pos.node(d);
    const parent = $pos.node(d - 1);
    const idx = $pos.index(d - 1);
    if (d === 1 || isTableRole(parent) || isTableRole(node)) break;
    if (!node.isTextblock && parent.type !== state.schema.topNodeType && parent.canReplaceWith(idx, idx, node.type)) {
      const fresh = node.type.createAndFill();
      if (fresh) {
        const insertAt = below ? $pos.after(d) : $pos.before(d);
        tr.insert(insertAt, fresh);
        tr.setSelection(TextSelection.near(tr.doc.resolve(insertAt + 1), 1)).scrollIntoView();
        return { tr, enterInsert: true };
      }
    }
  }

  // Otherwise insert a fresh default block (paragraph) at the nearest container that allows it.
  const paraType = defaultBlockType(state.schema);
  for (let d = $pos.depth; d >= 1; d--) {
    const parent = $pos.node(d - 1);
    if (isTableRole(parent)) break;
    const idx = $pos.index(d - 1) + (below ? 1 : 0);
    if (parent.canReplaceWith(idx, idx, paraType)) {
      const fresh = paraType.createAndFill();
      if (fresh) {
        const insertAt = below ? $pos.after(d) : $pos.before(d);
        tr.insert(insertAt, fresh);
        tr.setSelection(TextSelection.near(tr.doc.resolve(insertAt + 1), 1)).scrollIntoView();
        return { tr, enterInsert: true };
      }
    }
  }

  // Fallback (e.g. inside a single-paragraph table cell): move to end/start and enter Insert mode.
  const fallbackPos = below ? line.to : line.from;
  tr.setSelection(TextSelection.create(tr.doc, fallbackPos)).scrollIntoView();
  return { tr, enterInsert: true };
}

/* -------------------------------------------------------------------------- */
/* Paste (p / P)                                                              */
/* -------------------------------------------------------------------------- */

function buildLinewiseInsertFragment(
  schema: Schema,
  register: VimRegister,
  targetParent: PMNode,
  targetIdx: number,
  targetSiblingType: NodeType | null,
  count: number,
): Fragment | null {
  const repeated: PMNode[] = [];

  // Build one copy's nodes from the register slice.
  const singleNodes: PMNode[] = [];
  register.slice.content.forEach((child) => singleNodes.push(child));

  const paraType = defaultBlockType(schema);
  const textToParas = (text: string): PMNode[] =>
    text.split("\n").map((ln) => paraType.create(null, ln ? schema.text(ln) : null));

  let unit: PMNode[] | null = null;

  // 1. Direct fit (e.g. paragraph into doc/blockquote, or list_item into bullet_list).
  if (singleNodes.length > 0 && singleNodes.every((n) => n.isBlock)) {
    const frag = Fragment.from(singleNodes);
    if (targetParent.canReplace(targetIdx, targetIdx, frag)) {
      unit = singleNodes;
    }
  }

  // 2. If target expects a repeatable wrapper (like list_item / task_item), wrap each block.
  if (!unit && targetSiblingType && !targetSiblingType.isTextblock && targetParent.canReplaceWith(targetIdx, targetIdx, targetSiblingType)) {
    const sourceBlocks = singleNodes.length > 0 && singleNodes.every((n) => n.isBlock) ? singleNodes : textToParas(register.text);
    const wrapped: PMNode[] = [];
    for (const blk of sourceBlocks) {
      if (blk.type === targetSiblingType) {
        wrapped.push(blk);
      } else {
        // Unwrap another list item's content if needed, else wrap directly.
        const inner = blk.isTextblock ? blk : blk.firstChild?.isTextblock ? blk.firstChild : paraType.create(null, blk.textContent ? schema.text(blk.textContent) : null);
        const item = targetSiblingType.createAndFill(null, inner);
        if (item) wrapped.push(item);
      }
    }
    if (wrapped.length > 0 && targetParent.canReplace(targetIdx, targetIdx, Fragment.from(wrapped))) {
      unit = wrapped;
    }
  }

  // 3. Unwrap wrapper items (e.g. pasting a yanked list_item at top-level doc).
  if (!unit && singleNodes.length > 0) {
    const unwrapped: PMNode[] = [];
    for (const n of singleNodes) {
      if (n.isTextblock) {
        unwrapped.push(n);
      } else if (n.isBlock) {
        n.forEach((child) => {
          if (child.isBlock) unwrapped.push(child);
        });
      }
    }
    if (unwrapped.length > 0 && targetParent.canReplace(targetIdx, targetIdx, Fragment.from(unwrapped))) {
      unit = unwrapped;
    }
  }

  // 4. Fallback: plain text split into default paragraphs.
  if (!unit) {
    const paras = textToParas(register.text);
    if (targetParent.canReplace(targetIdx, targetIdx, Fragment.from(paras))) {
      unit = paras;
    }
  }

  if (!unit || unit.length === 0) return null;
  for (let i = 0; i < count; i++) repeated.push(...unit);
  return Fragment.from(repeated);
}

/** Paste `register` after (`p`) or before (`P`) the cursor `count` times. */
export function pasteRegister(state: EditorState, register: VimRegister, after: boolean, count: number): EditOutcome {
  const pos = clampToNormalPos(state.doc, state.selection.head);
  const line = getLineAt(state.doc, pos);
  if (!line) return { tr: null };

  const tr = state.tr;

  if (register.linewise) {
    // Inside code block: insert plain lines with newlines.
    if (line.isCodeLine) {
      const block = Array.from({ length: count }, () => register.text).join("\n");
      const insertAt = after ? line.to : line.from;
      const inserted = after ? `\n${block}` : `${block}\n`;
      tr.insertText(inserted, insertAt, insertAt);
      const firstNewLinePos = after ? insertAt + 1 : insertAt;
      const targetLine = getLineAt(tr.doc, firstNewLinePos);
      const land = targetLine ? firstNonBlankPos(tr.doc, targetLine) : firstNewLinePos;
      tr.setSelection(TextSelection.create(tr.doc, land)).scrollIntoView();
      return { tr };
    }

    const $pos = state.doc.resolve(line.from);

    // Try repeatable wrapper container first (list_item / task_item), then nearest block container.
    for (let d = $pos.depth; d >= 1; d--) {
      const node = $pos.node(d);
      const parent = $pos.node(d - 1);
      if (isTableRole(parent)) break;
      const idx = $pos.index(d - 1) + (after ? 1 : 0);
      const frag = buildLinewiseInsertFragment(
        state.schema,
        register,
        parent,
        idx,
        !node.isTextblock && !isTableRole(node) ? node.type : null,
        count,
      );
      if (frag) {
        const insertAt = after ? $pos.after(d) : $pos.before(d);
        tr.insert(insertAt, frag);
        const insertedLine = getLineAt(tr.doc, Math.min(insertAt + 1, tr.doc.content.size));
        const land = insertedLine ? firstNonBlankPos(tr.doc, insertedLine) : insertAt;
        tr.setSelection(TextSelection.near(tr.doc.resolve(land), 1)).scrollIntoView();
        return { tr };
      }
    }

    // Table cell fallback: insert plain text inline.
    const insertAt = after ? line.to : line.from;
    const text = Array.from({ length: count }, () => register.text).join(" ");
    tr.insertText(text, insertAt, insertAt);
    tr.setSelection(TextSelection.create(tr.doc, clampToNormalPos(tr.doc, insertAt))).scrollIntoView();
    return { tr };
  }

  // Characterwise paste.
  const step = after && pos < line.to ? charSizeAt(state.doc, pos) : 0;
  let insertAt = pos + step;
  const startInsert = insertAt;

  if (line.isCodeLine) {
    const text = register.text.repeat(count);
    tr.insertText(text, insertAt, insertAt);
    const endPos = startInsert + text.length;
    const land = text.length > 0 ? clampToNormalPos(tr.doc, Math.max(startInsert, endPos - 1)) : startInsert;
    tr.setSelection(TextSelection.create(tr.doc, land)).scrollIntoView();
    return { tr };
  }

  for (let i = 0; i < count; i++) {
    const beforeSize = tr.doc.content.size;
    tr.replace(insertAt, insertAt, register.slice);
    insertAt += tr.doc.content.size - beforeSize;
  }

  const land = insertAt > startInsert ? clampToNormalPos(tr.doc, insertAt - 1) : clampToNormalPos(tr.doc, startInsert);
  tr.setSelection(TextSelection.near(tr.doc.resolve(land))).scrollIntoView();
  return { tr };
}

/** Replace a visual selection `[from, to)` with `register` and return the replaced content as the new register. */
export function pasteOverSelection(
  state: EditorState,
  from: number,
  to: number,
  linewiseSelection: boolean,
  register: VimRegister,
): EditOutcome {
  if (linewiseSelection) {
    const lines = getAllLines(state.doc);
    const sIdx = getLineIndexAt(lines, from);
    const eIdx = getLineIndexAt(lines, to);
    if (!register.linewise) {
      // Replacing whole line(s) with a charwise register: keep first line block, replace its content.
      const cleared = applyLinewiseOperator(state, "c", sIdx, eIdx);
      if (!cleared.tr) return { tr: null };
      const intermediate = state.apply(cleared.tr);
      const pasted = pasteRegister(intermediate, register, false, 1);
      if (pasted.tr) {
        for (const step of pasted.tr.steps) cleared.tr.step(step);
        cleared.tr.setSelection(TextSelection.fromJSON(cleared.tr.doc, pasted.tr.selection.toJSON())).scrollIntoView();
      }
      return { tr: cleared.tr, register: cleared.register };
    }
    const deleted = applyLinewiseOperator(state, "d", sIdx, eIdx);
    if (!deleted.tr) return { tr: null };
    const intermediate = state.apply(deleted.tr);
    const afterLines = getAllLines(intermediate.doc);
    const pasteAfter = sIdx >= afterLines.length;
    const pasted = pasteRegister(intermediate, register, pasteAfter, 1);
    if (!pasted.tr) return { tr: deleted.tr, register: deleted.register };
    for (const step of pasted.tr.steps) deleted.tr.step(step);
    deleted.tr.setSelection(TextSelection.fromJSON(deleted.tr.doc, pasted.tr.selection.toJSON())).scrollIntoView();
    return { tr: deleted.tr, register: deleted.register };
  }

  const replaced = extractCharwiseRegister(state.doc, from, to);
  const tr = state.tr;
  const line = getLineAt(state.doc, from);
  if (line?.isCodeLine) {
    tr.insertText(register.text, from, to);
    const endPos = from + register.text.length;
    const land = register.text.length > 0 ? clampToNormalPos(tr.doc, endPos - 1) : clampToNormalPos(tr.doc, from);
    tr.setSelection(TextSelection.create(tr.doc, land)).scrollIntoView();
    return { tr, register: replaced };
  }

  const beforeSize = tr.doc.content.size;
  tr.delete(from, to);
  const afterDelSize = tr.doc.content.size;
  const insertAt = Math.min(from, afterDelSize);
  tr.replace(insertAt, insertAt, register.slice);
  const insertedLen = tr.doc.content.size - afterDelSize;
  void beforeSize;
  const land = insertedLen > 0 ? clampToNormalPos(tr.doc, insertAt + insertedLen - 1) : clampToNormalPos(tr.doc, insertAt);
  tr.setSelection(TextSelection.near(tr.doc.resolve(land))).scrollIntoView();
  return { tr, register: replaced };
}

/* -------------------------------------------------------------------------- */
/* Replace (r), Join (J), Toggle case (~)                                     */
/* -------------------------------------------------------------------------- */

/** Replace `count` characters starting at `pos` on the current line with `char`. */
export function replaceChars(state: EditorState, pos: number, char: string, count: number): EditOutcome {
  const line = getLineAt(state.doc, pos);
  if (!line) return { tr: null };
  const chars = getLineChars(state.doc, line);
  if (chars.length === 0) return { tr: null };

  const curPos = clampToNormalPos(state.doc, pos);
  const idx = charIndexAt(chars, curPos);
  if (idx + count > chars.length) return { tr: null };

  const from = chars[idx].pos;
  const last = chars[idx + count - 1];
  const to = last.pos + last.size;

  const tr = state.tr;
  // Preserve marks from the first replaced character when not in a code block.
  if (line.isCodeLine) {
    tr.insertText(char.repeat(count), from, to);
  } else {
    const marks = state.doc.resolve(from + 1).marks();
    const textNode = state.schema.text(char.repeat(count), marks);
    tr.replaceWith(from, to, textNode);
  }

  const land = from + char.length * (count - 1);
  tr.setSelection(TextSelection.create(tr.doc, clampToNormalPos(tr.doc, land))).scrollIntoView();
  return { tr };
}

/** Join `count` lines starting from the current line (`J` and `2J` join 2 lines, `3J` joins 3). */
export function joinLines(state: EditorState, count: number): EditOutcome {
  const joins = count <= 2 ? 1 : count - 1;
  const tr = state.tr;
  let cursorPos = clampToNormalPos(state.doc, state.selection.head);
  let didJoin = false;

  for (let step = 0; step < joins; step++) {
    const lines = getAllLines(tr.doc);
    const idx = getLineIndexAt(lines, cursorPos);
    if (idx < 0 || idx + 1 >= lines.length) break;

    const cur = lines[idx];
    const next = lines[idx + 1];

    // Inside the same code block: replace `\n` + leading whitespace with a single space.
    if (cur.isCodeLine && next.isCodeLine && cur.blockStart === next.blockStart) {
      const nextText = tr.doc.textBetween(next.from, next.to);
      const leadLen = nextText.length - nextText.trimStart().length;
      const curText = tr.doc.textBetween(cur.from, cur.to);
      const needsSpace = curText.length > 0 && !/\s$/.test(curText) && nextText.trimStart().length > 0;
      const joinPos = cur.to;
      tr.replaceWith(
        cur.to,
        next.from + leadLen,
        needsSpace ? tr.doc.type.schema.text(" ") : Fragment.empty,
      );
      cursorPos = clampToNormalPos(tr.doc, joinPos);
      didJoin = true;
      continue;
    }

    // Cannot join across table cells.
    if (inDifferentTableCells(tr.doc.resolve(cur.from), tr.doc.resolve(next.from))) break;

    // Extract `next` inline content with leading whitespace trimmed.
    const nextChars = getLineChars(tr.doc, next);
    let firstNonWs = 0;
    while (firstNonWs < nextChars.length && /\s/.test(nextChars[firstNonWs].ch)) firstNonWs++;
    const contentFrom = firstNonWs < nextChars.length ? nextChars[firstNonWs].pos : next.to;
    const nextSlice = contentFrom < next.to ? tr.doc.slice(contentFrom, next.to) : Slice.empty;
    const hasNextContent = contentFrom < next.to;

    const curText = tr.doc.textBetween(cur.from, cur.to, "", "\uFFFC");
    const needsSpace = curText.length > 0 && !/\s$/.test(curText) && hasNextContent;
    const joinPos = cur.to;

    // Delete `next` first (at higher doc offset so `cur.to` stays exact).
    deleteLineSpanInTr(tr, idx + 1, idx + 1);

    if (cur.isCodeLine) {
      const plain = nextSlice.content.textBetween(0, nextSlice.content.size, "", "\uFFFC");
      const toInsert = (needsSpace ? " " : "") + plain;
      if (toInsert) tr.insertText(toInsert, joinPos, joinPos);
    } else {
      if (needsSpace) tr.insertText(" ", joinPos, joinPos);
      if (hasNextContent) {
        const insertAt = joinPos + (needsSpace ? 1 : 0);
        tr.replace(insertAt, insertAt, nextSlice);
      }
    }

    cursorPos = clampToNormalPos(tr.doc, joinPos);
    didJoin = true;
  }

  if (!didJoin) return { tr: null };
  tr.setSelection(TextSelection.near(tr.doc.resolve(cursorPos))).scrollIntoView();
  return { tr };
}

/** Toggle uppercase/lowercase of characters in `[from, to)`, preserving marks. */
export function toggleCaseRange(state: EditorState, from: number, to: number, advanceCursor: boolean): EditOutcome {
  const safeFrom = Math.max(0, Math.min(from, to));
  const safeTo = Math.min(state.doc.content.size, Math.max(from, to));
  if (safeFrom >= safeTo) return { tr: null };

  const tr = state.tr;
  let changed = false;

  // Collect text spans to update (so we don't mutate during traversal).
  const edits: { pos: number; end: number; text: string; marks: PMNode["marks"]; isCode: boolean }[] = [];
  state.doc.nodesBetween(safeFrom, safeTo, (node, pos) => {
    if (!node.isText || !node.text) return true;
    const startOff = Math.max(0, safeFrom - pos);
    const endOff = Math.min(node.text.length, safeTo - pos);
    const orig = node.text.slice(startOff, endOff);
    let flipped = "";
    for (const ch of orig) {
      const up = ch.toUpperCase();
      const lo = ch.toLowerCase();
      flipped += ch === up && up !== lo ? lo : up;
    }
    if (flipped !== orig) {
      const $p = state.doc.resolve(pos + startOff);
      edits.push({
        pos: pos + startOff,
        end: pos + endOff,
        text: flipped,
        marks: node.marks,
        isCode: !!$p.parent.type.spec.code,
      });
    }
    return false;
  });

  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i];
    if (e.isCode) {
      tr.insertText(e.text, e.pos, e.end);
    } else {
      tr.replaceWith(e.pos, e.end, state.schema.text(e.text, e.marks));
    }
    changed = true;
  }

  if (!changed && !advanceCursor) return { tr: null };
  const target = advanceCursor ? clampToNormalPos(tr.doc, safeTo) : clampToNormalPos(tr.doc, safeFrom);
  tr.setSelection(TextSelection.near(tr.doc.resolve(target))).scrollIntoView();
  return { tr };
}
