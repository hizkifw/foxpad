/**
 * Standalone ProseMirror Vim plugin (`vim(options)`).
 *
 * Implements core Vim modal editing (Normal, Insert, Visual, Visual-Line),
 * counts, motions, marks (`m`, `` ` ``, `'`), operators (`d`, `c`, `y`),
 * rich-text registers (`p`, `P`), direct edits (`x`, `X`, `s`, `S`, `r`, `o`, `O`, `J`, `~`),
 * undo/redo hooks, dot-repeat (`.`), and block-cursor / visual-line decorations.
 */
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import {
  charIndexAt,
  charSizeAt,
  charSizeBefore,
  clampToNormalPos,
  firstNonBlankPos,
  getAllLines,
  getLineAt,
  getLineChars,
  getLineIndexAt,
  resolveMotion,
  reverseFindKind,
} from "./motions";
import {
  appendRegisters,
  applyCharwiseOperator,
  applyLinewiseOperator,
  joinLines,
  openNewLine,
  pasteOverSelection,
  pasteRegister,
  registerFromText,
  replaceChars,
  toggleCaseRange,
  type EditOutcome,
} from "./operators";
import {
  backspaceBuffer,
  createCommandLine,
  createExRegistry,
  deleteBuffer,
  deleteToStartBuffer,
  deleteWordBackwardBuffer,
  ExError,
  insertBufferText,
  moveBufferCursor,
  moveBufferCursorToEnd,
  moveBufferCursorToStart,
  parseExLine,
  replaceBuffer,
  resolveExRange,
  type CommandLineBuffer,
  type ExCommandContext,
} from "./ex";
import { findSearchMatches, pickSearchMatch, wordAtPos } from "./search";
import { resolveTextObject } from "./textobjects";
import type {
  DotAction,
  FindKind,
  InsertEntry,
  InsertRecording,
  LastSearch,
  MotionSpec,
  OperatorName,
  VimInternalState,
  VimMode,
  VimOptions,
  VimPluginState,
  VimRegister,
  VimSearchDirection,
  VimSearchState,
} from "./types";

const MAX_COUNT = 10_000;
const MAX_JUMP_LIST = 200;
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead", "Process", "AltGraph"]);
const TEXT_OBJECT_KEYS = new Set(["w", "W", '"', "'", "`", "(", ")", "b", "[", "]", "{", "}", "B", "<", ">", "p"]);

export const vimPluginKey = new PluginKey<VimInternalState>("prosemirror-vim");

type VimMetaPatch = Partial<VimInternalState> & {
  /** Internal marker indicating this transaction was initiated by the Vim plugin itself. */
  readonly __vimInternal?: true;
};

function formatPending(
  st: Pick<
    VimInternalState,
    | "operator"
    | "operatorCount"
    | "countStr"
    | "prefix"
    | "awaitingChar"
    | "awaitingMark"
    | "awaitingObject"
    | "awaitingRegister"
    | "selectedRegister"
  >,
): string {
  let out = "";
  if (st.awaitingRegister) out += '"';
  else if (st.selectedRegister) out += `"${st.selectedRegister}`;
  if (st.operatorCount !== null) out += String(st.operatorCount);
  if (st.operator) out += st.operator;
  if (st.countStr) out += st.countStr;
  if (st.prefix) out += st.prefix;
  if (st.awaitingChar) out += st.awaitingChar;
  if (st.awaitingMark) out += st.awaitingMark;
  if (st.awaitingObject) out += st.awaitingObject;
  return out;
}

function withPending(st: VimInternalState): VimInternalState {
  const pending = formatPending(st);
  return pending === st.pending ? st : { ...st, pending };
}

function clearPendingFields(): Partial<VimInternalState> {
  return {
    countStr: "",
    operator: null,
    operatorCount: null,
    prefix: null,
    awaitingChar: null,
    awaitingMark: null,
    awaitingObject: null,
    awaitingRegister: false,
    selectedRegister: null,
    commandLine: null,
    search: null,
  };
}

function initialState(options: VimOptions): VimInternalState {
  const enabled = options.enabled ?? true;
  const mode: VimMode = enabled ? (options.initialMode ?? "normal") : "insert";
  return {
    enabled,
    mode,
    pending: "",
    register: null,
    marks: {},
    registers: {},
    awaitingRegister: false,
    selectedRegister: null,
    jumpList: [],
    jumpIndex: -1,
    lastVisualMode: null,
    commandLine: null,
    commandHistory: [],
    commandHistoryIndex: -1,
    countStr: "",
    operator: null,
    operatorCount: null,
    prefix: null,
    awaitingChar: null,
    awaitingMark: null,
    awaitingObject: null,
    goalColumn: null,
    lastFind: null,
    search: null,
    searchMessage: null,
    lastSearch: null,
    visualAnchor: null,
    visualHead: null,
    lastChange: null,
  };
}

function toPublicState(st: VimInternalState): VimPluginState {
  return {
    enabled: st.enabled,
    mode: st.mode,
    pending: st.pending,
    register: st.register,
    marks: st.marks,
    search: st.search,
    commandLine: st.commandLine,
    searchMessage: st.searchMessage,
  };
}

/** Map all stored mark positions through `mapping` and clamp them to valid Normal-mode positions. */
function mapMarks(
  marks: Readonly<Record<string, number>>,
  mapping: Transaction["mapping"],
  doc: EditorState["doc"],
): Readonly<Record<string, number>> {
  let changed = false;
  const next: Record<string, number> = {};
  for (const [name, pos] of Object.entries(marks)) {
    // Bias marks to the right of insertions at the same offset so they stay attached to their character.
    const mapped = clampToNormalPos(doc, mapping.map(pos, 1));
    next[name] = mapped;
    if (mapped !== pos) changed = true;
  }
  return changed ? next : marks;
}

/** Map jump-list entries through a document transaction. */
function mapJumpList(
  list: readonly number[],
  mapping: Transaction["mapping"],
  doc: EditorState["doc"],
): readonly number[] {
  let changed = false;
  const next = list.map((pos) => {
    const mapped = clampToNormalPos(doc, mapping.map(pos, 1));
    if (mapped !== pos) changed = true;
    return mapped;
  });
  return changed ? next : list;
}

/** Build a state patch recording a jump from `fromPos` to `toPos` (also updates `` '' ``). */
function makeJumpPatch(
  st: Pick<VimInternalState, "jumpList" | "jumpIndex">,
  fromPos: number,
  toPos: number,
): Partial<VimInternalState> {
  let list = [...(st.jumpList ?? [])];
  const idx = st.jumpIndex ?? -1;
  if (idx >= 0 && idx < list.length) {
    list = list.slice(0, idx + 1);
    if (list[list.length - 1] !== fromPos) list.push(fromPos);
  } else {
    list = [fromPos];
  }
  if (list[list.length - 1] !== toPos) list.push(toPos);
  let jumpIndex = list.length - 1;
  if (list.length > MAX_JUMP_LIST) {
    const drop = list.length - MAX_JUMP_LIST;
    list = list.slice(drop);
    jumpIndex -= drop;
  }
  return { jumpList: list, jumpIndex, marks: { "'": fromPos } };
}

/** Positions of the `<` and `>` marks for the active Visual selection. */
function visualMarksFor(
  doc: EditorState["doc"],
  mode: VimMode,
  anchor: number,
  head: number,
): { "<": number; ">": number } {
  const a = clampToNormalPos(doc, anchor);
  const h = clampToNormalPos(doc, head);
  if (mode === "visual-line") {
    const lines = getAllLines(doc);
    const aLine = lines[getLineIndexAt(lines, a)];
    const hLine = lines[getLineIndexAt(lines, h)];
    if (aLine && hLine) {
      const startLine = a >= h ? hLine : aLine;
      const endLine = a >= h ? aLine : hLine;
      return { "<": startLine.from, ">": endLine.to };
    }
  }
  return { "<": Math.min(a, h), ">": Math.max(a, h) };
}

/** Whether a successful motion lands like a Vim jump and should update the `''` / `` `` `` mark. */
function isJumpMotion(spec: MotionSpec): boolean {
  if (spec.kind === "mark") return true;
  if (spec.kind === "g") return spec.key === "g";
  if (spec.kind === "simple") {
    return spec.key === "G" || spec.key === "%" || spec.key === "{" || spec.key === "}";
  }
  return false;
}

function effectiveCount(st: VimInternalState): number {
  const opC = st.operatorCount ?? 1;
  const curC = st.countStr ? parseInt(st.countStr, 10) : 1;
  return Math.min(MAX_COUNT, Math.max(1, opC * curC));
}

function hasExplicitCount(st: VimInternalState): boolean {
  return st.operatorCount !== null || st.countStr.length > 0;
}

function makeVisualSelection(
  doc: EditorState["doc"],
  mode: "visual" | "visual-line",
  anchor: number,
  head: number,
): TextSelection {
  const clampedAnchor = clampToNormalPos(doc, anchor);
  const clampedHead = clampToNormalPos(doc, head);

  if (mode === "visual-line") {
    const aLine = getLineAt(doc, clampedAnchor);
    const hLine = getLineAt(doc, clampedHead);
    if (!aLine || !hLine) return TextSelection.create(doc, clampedAnchor, clampedHead);
    if (clampedHead >= clampedAnchor) {
      return TextSelection.create(doc, aLine.from, hLine.to);
    }
    return TextSelection.create(doc, aLine.to, hLine.from);
  }

  if (clampedHead >= clampedAnchor) {
    const end = clampedHead + charSizeAt(doc, clampedHead);
    return TextSelection.create(doc, clampedAnchor, Math.min(end, doc.content.size));
  }
  const anchorEnd = clampedAnchor + charSizeAt(doc, clampedAnchor);
  return TextSelection.create(doc, Math.min(anchorEnd, doc.content.size), clampedHead);
}

function visualRange(
  doc: EditorState["doc"],
  anchor: number,
  head: number,
): { from: number; to: number } {
  const a = clampToNormalPos(doc, anchor);
  const h = clampToNormalPos(doc, head);
  const lo = Math.min(a, h);
  const hi = Math.max(a, h);
  const hiEnd = hi + charSizeAt(doc, hi);
  return { from: lo, to: Math.min(hiEnd, doc.content.size) };
}

function createEmptyCursorDOM(): HTMLElement {
  const span = document.createElement("span");
  span.className = "ProseMirror-vim-cursor-empty";
  span.setAttribute("aria-hidden", "true");
  return span;
}

function buildDecorations(state: EditorState, vimState: VimInternalState): DecorationSet {
  if (!vimState.enabled || vimState.mode === "insert") return DecorationSet.empty;

  const doc = state.doc;
  const decos: Decoration[] = [];

  // Visual-line highlight covers full block lines (including empty ones).
  if (vimState.mode === "visual-line" && vimState.visualAnchor !== null && vimState.visualHead !== null) {
    const lines = getAllLines(doc);
    const aIdx = getLineIndexAt(lines, vimState.visualAnchor);
    const hIdx = getLineIndexAt(lines, vimState.visualHead);
    if (aIdx >= 0 && hIdx >= 0) {
      const s = Math.min(aIdx, hIdx);
      const e = Math.max(aIdx, hIdx);
      for (let i = s; i <= e; i++) {
        const l = lines[i];
        if (!l.isCodeLine) {
          decos.push(Decoration.node(l.blockStart - 1, l.blockEnd + 1, { class: "ProseMirror-vim-visual-line-block" }));
        } else if (l.from < l.to) {
          decos.push(Decoration.inline(l.from, l.to, { class: "ProseMirror-vim-visual-line-block" }));
        }
      }
    }
  }

  // Block cursor at the active head position.
  const rawHead =
    (vimState.mode === "visual" || vimState.mode === "visual-line") && vimState.visualHead !== null
      ? vimState.visualHead
      : state.selection.head;
  const line = getLineAt(doc, rawHead);
  if (line) {
    const cursorPos = clampToNormalPos(doc, rawHead);
    const chars = getLineChars(doc, line);
    const charAt = chars.find((c) => cursorPos >= c.pos && cursorPos < c.pos + c.size);
    if (charAt && !charAt.isLeaf) {
      decos.push(Decoration.inline(charAt.pos, charAt.pos + charAt.size, { class: "ProseMirror-vim-cursor" }));
    } else {
      decos.push(Decoration.widget(cursorPos, createEmptyCursorDOM, { side: 1, key: "vim-empty-cursor" }));
    }
  }

  return DecorationSet.create(doc, decos);
}

/** Read the public Vim state from an `EditorState`. */
export function getVimState(state: EditorState): VimPluginState | undefined {
  const st = vimPluginKey.getState(state);
  return st ? toPublicState(st) : undefined;
}

/** Enable or disable Vim mode on a live `EditorView` without recreating the editor. */
export function setVimEnabled(view: EditorView, enabled: boolean): void {
  const cur = vimPluginKey.getState(view.state);
  if (!cur || cur.enabled === enabled) return;
  const tr = view.state.tr;
  if (enabled) {
    const normalPos = clampToNormalPos(view.state.doc, view.state.selection.head);
    tr.setSelection(TextSelection.near(view.state.doc.resolve(normalPos)));
  }
  const patch: VimMetaPatch = {
    __vimInternal: true,
    enabled,
    mode: enabled ? "normal" : "insert",
    ...clearPendingFields(),
    searchMessage: null,
    goalColumn: null,
    visualAnchor: null,
    visualHead: null,
  };
  view.dispatch(tr.setMeta(vimPluginKey, patch));
}

/** Programmatically switch Vim mode on a live `EditorView` (no-op if Vim is disabled). */
export function setVimMode(view: EditorView, mode: VimMode): void {
  const cur = vimPluginKey.getState(view.state);
  if (!cur || !cur.enabled || cur.mode === mode) return;
  const doc = view.state.doc;
  const head = clampToNormalPos(doc, view.state.selection.head);
  const tr = view.state.tr;
  let patch: VimMetaPatch;

  if (mode === "visual" || mode === "visual-line") {
    tr.setSelection(makeVisualSelection(doc, mode, head, head));
    patch = {
      __vimInternal: true,
      mode,
      ...clearPendingFields(),
      searchMessage: null,
      visualAnchor: head,
      visualHead: head,
    };
  } else if (mode === "normal") {
    tr.setSelection(TextSelection.near(doc.resolve(head)));
    patch = {
      __vimInternal: true,
      mode: "normal",
      ...clearPendingFields(),
      searchMessage: null,
      visualAnchor: null,
      visualHead: null,
    };
  } else {
    patch = {
      __vimInternal: true,
      mode: "insert",
      ...clearPendingFields(),
      searchMessage: null,
      visualAnchor: null,
      visualHead: null,
    };
  }
  view.dispatch(tr.setMeta(vimPluginKey, patch));
}

/* -------------------------------------------------------------------------- */
/* Plugin factory                                                             */
/* -------------------------------------------------------------------------- */

export function vim(options: VimOptions = {}): Plugin<VimInternalState> {
  const isMac = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
  const exRegistry = createExRegistry(options.exCommands);
  let activeRecording: InsertRecording | null = null;

  function mirrorClipboard(text: string): void {
    if (!text || !options.clipboard?.writeText) return;
    try {
      const res = options.clipboard.writeText(text);
      if (res && typeof (res as Promise<void>).catch === "function") {
        void (res as Promise<void>).catch(() => undefined);
      }
    } catch {
      /* ignore clipboard errors */
    }
  }

  function resolveRegisterForPaste(
    view: EditorView,
    st: VimInternalState,
    target: string,
    onAsync: (reg: ReturnType<typeof registerFromText>) => void,
  ):
    | { readonly kind: "register"; readonly reg: NonNullable<VimInternalState["register"]> }
    | { readonly kind: "pending" }
    | { readonly kind: "missing" } {
    if (target === "_") return { kind: "missing" };
    if (target === "+" || target === "*") {
      const reader = options.clipboard?.readText;
      if (reader) {
        let value: string | Promise<string> | undefined;
        try {
          value = reader();
        } catch {
          value = undefined;
        }
        if (typeof value === "string") {
          const reg = registerFromText(view.state, value);
          if (reg.text) return { kind: "register", reg };
        } else if (value && typeof (value as Promise<string>).then === "function") {
          void (value as Promise<string>).then(
            (text) => {
              if (typeof text !== "string" || !text) return;
              if ((view as unknown as { isDestroyed?: boolean }).isDestroyed) return;
              if (!vimPluginKey.getState(view.state)) return;
              const reg = registerFromText(view.state, text);
              if (reg.text) onAsync(reg);
            },
            () => undefined,
          );
          return { kind: "pending" };
        }
      }
    }
    const cached = !target || target === '"' ? st.register : st.registers?.[target] ?? null;
    return cached ? { kind: "register", reg: cached } : { kind: "missing" };
  }

  function dispatchPatch(view: EditorView, tr: Transaction | null, patch: Partial<VimInternalState>): void {
    const tx = tr ?? view.state.tr;
    // Selection/state-only transactions (motions, modes, prompts, post-undo cleanup) must not enter
    // y-prosemirror's undo history: a sync transaction after undo would immediately clear the redo stack.
    if (!tx.docChanged && tx.getMeta("addToHistory") === undefined) tx.setMeta("addToHistory", false);
    const keepsMessage = Object.prototype.hasOwnProperty.call(patch, "searchMessage");
    const fullPatch: VimMetaPatch = {
      ...(keepsMessage ? {} : { searchMessage: null }),
      ...patch,
      __vimInternal: true,
    };
    view.dispatch(tx.setMeta(vimPluginKey, fullPatch));
  }

  function finishInsertRecording(st: VimInternalState): DotAction | null {
    const rec = activeRecording;
    activeRecording = null;
    if (!rec) return st.lastChange;
    const { baseAction, insertedText } = rec;
    if (baseAction.kind === "operator-motion") {
      return { ...baseAction, insertedText };
    }
    if (baseAction.kind === "operator-line") {
      return { ...baseAction, insertedText };
    }
    return { ...baseAction, insertedText };
  }

  function exitToNormal(view: EditorView, st: VimInternalState): void {
    const doc = view.state.doc;
    const tr = view.state.tr;

    if (st.mode === "insert") {
      // Vim steps left 1 char when leaving Insert mode unless already at line start.
      const pos = view.state.selection.head;
      const line = getLineAt(doc, pos);
      let nextPos = pos;
      if (line && pos > line.from) {
        nextPos = pos - charSizeBefore(doc, pos);
      }
      nextPos = clampToNormalPos(doc, nextPos);
      tr.setSelection(TextSelection.near(doc.resolve(nextPos))).scrollIntoView();
      const lastChange = finishInsertRecording(st);
      dispatchPatch(view, tr, {
        mode: "normal",
        ...clearPendingFields(),
        goalColumn: null,
        visualAnchor: null,
        visualHead: null,
        marks: { "^": clampToNormalPos(doc, pos) },
        lastChange,
      });
      return;
    }

    activeRecording = null;

    if (st.mode === "visual" || st.mode === "visual-line") {
      const land = clampToNormalPos(doc, st.visualHead ?? view.state.selection.head);
      const anchor = st.visualAnchor ?? view.state.selection.anchor;
      const marks = visualMarksFor(doc, st.mode, anchor, st.visualHead ?? view.state.selection.head);
      tr.setSelection(TextSelection.near(doc.resolve(land))).scrollIntoView();
      dispatchPatch(view, tr, {
        mode: "normal",
        lastVisualMode: st.mode,
        ...clearPendingFields(),
        goalColumn: null,
        visualAnchor: null,
        visualHead: null,
        marks,
      });
      return;
    }

    // Already in Normal mode: just clear pending state.
    if (st.pending) {
      dispatchPatch(view, null, { ...clearPendingFields() });
    }
  }

  function applyOutcome(
    view: EditorView,
    st: VimInternalState,
    outcome: EditOutcome,
    opts: {
      mirrorYank?: boolean;
      lastChange?: DotAction | null;
      recording?: InsertRecording | null;
      registerTarget?: string;
    } = {},
  ): void {
    let registerPatch: Partial<VimInternalState> = {};
    if (outcome.register) {
      const target = opts.registerTarget ?? st.selectedRegister ?? '"';
      if (target !== "_") {
        const reg = outcome.register;
        const registers: Record<string, VimRegister> = { ...(st.registers ?? {}) };
        if (opts.mirrorYank) registers["0"] = reg;
        else registers["-"] = reg;
        if (target === "+" || target === "*") {
          registers[target] = reg;
          mirrorClipboard(reg.text);
        } else {
          if (/^[a-zA-Z]$/.test(target)) {
            const lower = target.toLowerCase();
            if (target === lower) registers[lower] = reg;
            else registers[lower] = registers[lower] ? appendRegisters(registers[lower], reg) : reg;
          } else if (target !== '"') {
            registers[target] = reg;
          }
          if (opts.mirrorYank) mirrorClipboard(reg.text);
        }
        registerPatch = { register: reg, registers };
      }
    }
    let tr = outcome.tr;
    if (!tr && outcome.cursorPos !== undefined) {
      tr = view.state.tr
        .setSelection(TextSelection.near(view.state.doc.resolve(clampToNormalPos(view.state.doc, outcome.cursorPos))))
        .scrollIntoView();
    }
    const nextMode: VimMode = outcome.enterInsert ? "insert" : "normal";
    activeRecording = outcome.enterInsert ? (opts.recording ?? null) : null;
    let markPatch: Readonly<Record<string, number>> | undefined;
    if (
      (st.mode === "visual" || st.mode === "visual-line") &&
      st.visualAnchor !== null &&
      st.visualHead !== null
    ) {
      const oldMarks = visualMarksFor(view.state.doc, st.mode, st.visualAnchor, st.visualHead);
      if (tr && tr.docChanged) {
        const newDoc = tr.doc;
        markPatch = {
          "<": clampToNormalPos(newDoc, Math.min(tr.mapping.map(oldMarks["<"], -1), newDoc.content.size)),
          ">": clampToNormalPos(newDoc, Math.min(tr.mapping.map(oldMarks[">"], -1), newDoc.content.size)),
        };
      } else {
        markPatch = oldMarks;
      }
    }
    const patch: Partial<VimInternalState> = {
      mode: nextMode,
      ...(st.mode === "visual" || st.mode === "visual-line" ? { lastVisualMode: st.mode } : {}),
      ...clearPendingFields(),
      goalColumn: null,
      visualAnchor: null,
      visualHead: null,
      ...(markPatch ? { marks: markPatch } : {}),
      ...registerPatch,
      ...(opts.lastChange !== undefined
        ? { lastChange: opts.lastChange }
        : !outcome.enterInsert
          ? { lastChange: st.lastChange }
          : {}),
    };
    dispatchPatch(view, tr, patch);
  }

  function runOperatorWithMotion(
    view: EditorView,
    st: VimInternalState,
    op: OperatorName,
    spec: MotionSpec,
    count: number,
    explicitCount: boolean,
    recordDot: boolean,
  ): boolean {
    if (op !== "y" && !view.editable) return true;
    const doc = view.state.doc;
    const curPos = clampToNormalPos(doc, view.state.selection.head);

    let outcome: EditOutcome;
    if (spec.kind === "textobject") {
      const range = resolveTextObject(doc, curPos, spec.inner, spec.object);
      if (!range) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      if (range.linewise) {
        const lines = getAllLines(doc);
        const startIdx = getLineIndexAt(lines, range.from);
        const endIdx = getLineIndexAt(lines, range.to);
        outcome = applyLinewiseOperator(view.state, op, startIdx, endIdx);
      } else {
        outcome = applyCharwiseOperator(view.state, op, range.from, range.to);
      }
    } else {
      const result = resolveMotion(doc, view, curPos, spec, count, st.goalColumn, {
        forOperator: true,
        forChange: op === "c",
        hasExplicitCount: explicitCount,
        marks: st.marks,
      });
      if (!result) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }

      if (result.linewise) {
        const lines = getAllLines(doc);
        const startIdx = getLineIndexAt(lines, curPos);
        const endIdx = getLineIndexAt(lines, result.pos);
        outcome = applyLinewiseOperator(view.state, op, startIdx, endIdx);
      } else {
        let from = Math.min(curPos, result.pos);
        let to = Math.max(curPos, result.pos);
        if (result.inclusive) {
          if (result.pos >= curPos) {
            to = Math.min(doc.content.size, to + charSizeAt(doc, to));
          } else {
            // Backward inclusive motion (e.g. `ge`, `%` backwards): include char under starting cursor too.
            to = Math.min(doc.content.size, to + charSizeAt(doc, to));
          }
        }
        outcome = applyCharwiseOperator(view.state, op, from, to);
      }
    }

    const lastChange: DotAction | undefined =
      recordDot && op === "d" ? { kind: "operator-motion", op: "d", motion: spec, count } : undefined;
    const recording: InsertRecording | null =
      recordDot && op === "c"
        ? { baseAction: { kind: "operator-motion", op: "c", motion: spec, count }, insertedText: "" }
        : null;

    applyOutcome(view, st, outcome, {
      mirrorYank: op === "y",
      lastChange,
      recording,
    });
    return true;
  }

  function runLinewiseOperatorCmd(
    view: EditorView,
    st: VimInternalState,
    op: OperatorName,
    count: number,
    recordDot: boolean,
  ): boolean {
    if (op !== "y" && !view.editable) return true;
    const lines = getAllLines(view.state.doc);
    const startIdx = getLineIndexAt(lines, view.state.selection.head);
    if (startIdx < 0) return true;
    const endIdx = Math.min(lines.length - 1, startIdx + count - 1);
    const outcome = applyLinewiseOperator(view.state, op, startIdx, endIdx);
    const lastChange: DotAction | undefined =
      recordDot && op === "d" ? { kind: "operator-line", op: "d", count } : undefined;
    const recording: InsertRecording | null =
      recordDot && op === "c"
        ? { baseAction: { kind: "operator-line", op: "c", count }, insertedText: "" }
        : null;
    applyOutcome(view, st, outcome, {
      mirrorYank: op === "y",
      lastChange,
      recording,
    });
    return true;
  }

  function runInsertEntry(
    view: EditorView,
    st: VimInternalState,
    entry: InsertEntry,
    count: number,
    recordDot: boolean,
  ): boolean {
    if (!view.editable) return true;
    const doc = view.state.doc;
    const pos = clampToNormalPos(doc, view.state.selection.head);
    const line = getLineAt(doc, pos);
    if (!line) return true;

    const recording: InsertRecording | null = recordDot
      ? { baseAction: { kind: "insert", entry, count }, insertedText: "" }
      : null;

    switch (entry) {
      case "i": {
        activeRecording = recording;
        const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(pos))).scrollIntoView();
        dispatchPatch(view, tr, { mode: "insert", ...clearPendingFields(), goalColumn: null });
        return true;
      }
      case "I": {
        activeRecording = recording;
        const target = firstNonBlankPos(doc, line);
        const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(target))).scrollIntoView();
        dispatchPatch(view, tr, { mode: "insert", ...clearPendingFields(), goalColumn: null });
        return true;
      }
      case "a": {
        activeRecording = recording;
        const step = pos < line.to ? charSizeAt(doc, pos) : 0;
        const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(pos + step))).scrollIntoView();
        dispatchPatch(view, tr, { mode: "insert", ...clearPendingFields(), goalColumn: null });
        return true;
      }
      case "A": {
        activeRecording = recording;
        const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(line.to))).scrollIntoView();
        dispatchPatch(view, tr, { mode: "insert", ...clearPendingFields(), goalColumn: null });
        return true;
      }
      case "o":
      case "O": {
        const outcome = openNewLine(view.state, entry === "o");
        applyOutcome(view, st, outcome, { recording });
        return true;
      }
      case "s": {
        const chars = getLineChars(doc, line);
        if (chars.length === 0) {
          activeRecording = recording;
          dispatchPatch(view, null, { mode: "insert", ...clearPendingFields(), goalColumn: null });
          return true;
        }
        const idx = charIndexAt(chars, pos);
        const endIdx = Math.min(chars.length - 1, idx + count - 1);
        const outcome = applyCharwiseOperator(view.state, "c", chars[idx].pos, chars[endIdx].pos + chars[endIdx].size);
        applyOutcome(view, st, outcome, { recording });
        return true;
      }
      case "S": {
        const lines = getAllLines(doc);
        const startIdx = getLineIndexAt(lines, pos);
        const endIdx = Math.min(lines.length - 1, startIdx + count - 1);
        const outcome = applyLinewiseOperator(view.state, "c", startIdx, endIdx);
        applyOutcome(view, st, outcome, { recording });
        return true;
      }
      case "C": {
        const lines = getAllLines(doc);
        const startIdx = getLineIndexAt(lines, pos);
        const endIdx = Math.min(lines.length - 1, startIdx + count - 1);
        const outcome = applyCharwiseOperator(view.state, "c", pos, lines[endIdx].to);
        applyOutcome(view, st, outcome, { recording });
        return true;
      }
    }
  }

  function runNormalEdit(
    view: EditorView,
    st: VimInternalState,
    cmd: "x" | "X" | "p" | "P" | "J" | "~",
    count: number,
    recordDot: boolean,
  ): boolean {
    if (!view.editable) return true;
    const doc = view.state.doc;
    const pos = clampToNormalPos(doc, view.state.selection.head);
    const line = getLineAt(doc, pos);
    if (!line) return true;

    const lastChange: DotAction | undefined = recordDot ? { kind: "normal-edit", cmd, count } : undefined;

    switch (cmd) {
      case "x": {
        const chars = getLineChars(doc, line);
        if (chars.length === 0) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        const idx = charIndexAt(chars, pos);
        const endIdx = Math.min(chars.length - 1, idx + count - 1);
        const outcome = applyCharwiseOperator(view.state, "d", chars[idx].pos, chars[endIdx].pos + chars[endIdx].size);
        applyOutcome(view, st, outcome, { lastChange });
        return true;
      }
      case "X": {
        const chars = getLineChars(doc, line);
        if (chars.length === 0) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        const idx = charIndexAt(chars, pos);
        if (idx === 0) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        const startIdx = Math.max(0, idx - count);
        const outcome = applyCharwiseOperator(view.state, "d", chars[startIdx].pos, chars[idx].pos);
        applyOutcome(view, st, outcome, { lastChange });
        return true;
      }
      case "p":
      case "P": {
        const target = st.selectedRegister ?? '"';
        const resolved = resolveRegisterForPaste(view, st, target, (reg) => {
          const latest = vimPluginKey.getState(view.state);
          if (!latest) return;
          const outcome = pasteRegister(view.state, reg, cmd === "p", count);
          applyOutcome(view, latest, outcome, {});
        });
        if (resolved.kind === "pending") {
          dispatchPatch(view, null, { awaitingRegister: false, selectedRegister: null });
          return true;
        }
        if (resolved.kind === "missing") {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        const outcome = pasteRegister(view.state, resolved.reg, cmd === "p", count);
        applyOutcome(view, st, outcome, { lastChange });
        return true;
      }
      case "J": {
        const outcome = joinLines(view.state, count);
        applyOutcome(view, st, outcome, { lastChange });
        return true;
      }
      case "~": {
        const chars = getLineChars(doc, line);
        if (chars.length === 0) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        const idx = charIndexAt(chars, pos);
        const endIdx = Math.min(chars.length - 1, idx + count - 1);
        const outcome = toggleCaseRange(view.state, chars[idx].pos, chars[endIdx].pos + chars[endIdx].size, true);
        applyOutcome(view, st, outcome, { lastChange });
        return true;
      }
    }
  }

  function replayInsertedText(view: EditorView, text: string): void {
    if (!text) return;
    const segments = text.split("\n");
    for (let i = 0; i < segments.length; i++) {
      if (segments[i]) {
        const { from, to } = view.state.selection;
        view.dispatch(view.state.tr.insertText(segments[i], from, to).scrollIntoView());
      }
      if (i + 1 < segments.length) {
        const outcome = openNewLine(view.state, true);
        if (outcome.tr) view.dispatch(outcome.tr);
      }
    }
  }

  function replayDot(view: EditorView, st: VimInternalState, overrideCount: number | null): boolean {
    if (!view.editable || !st.lastChange) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    const action = st.lastChange;
    const count = overrideCount ?? action.count;

    switch (action.kind) {
      case "normal-edit":
        return runNormalEdit(view, st, action.cmd, count, false);
      case "replace": {
        const outcome = replaceChars(view.state, view.state.selection.head, action.char, count);
        applyOutcome(view, st, outcome, { lastChange: st.lastChange });
        return true;
      }
      case "operator-line": {
        runLinewiseOperatorCmd(view, st, action.op, count, false);
        if (action.op === "c") {
          replayInsertedText(view, action.insertedText ?? "");
          const latest = vimPluginKey.getState(view.state);
          if (latest) exitToNormal(view, { ...latest, lastChange: st.lastChange });
        }
        return true;
      }
      case "operator-motion": {
        runOperatorWithMotion(view, st, action.op, action.motion, count, count > 1, false);
        if (action.op === "c") {
          replayInsertedText(view, action.insertedText ?? "");
          const latest = vimPluginKey.getState(view.state);
          if (latest) exitToNormal(view, { ...latest, lastChange: st.lastChange });
        }
        return true;
      }
      case "insert": {
        runInsertEntry(view, st, action.entry, count, false);
        replayInsertedText(view, action.insertedText);
        const latest = vimPluginKey.getState(view.state);
        if (latest) exitToNormal(view, { ...latest, lastChange: st.lastChange });
        return true;
      }
    }
  }

  function applyMotion(
    view: EditorView,
    st: VimInternalState,
    spec: MotionSpec,
    count: number,
    explicitCount: boolean,
  ): boolean {
    if (st.operator) {
      return runOperatorWithMotion(view, st, st.operator, spec, count, explicitCount, true);
    }

    const doc = view.state.doc;
    const basePos =
      (st.mode === "visual" || st.mode === "visual-line") && st.visualHead !== null
        ? st.visualHead
        : view.state.selection.head;

    if (spec.kind === "textobject") {
      if (st.mode !== "visual" && st.mode !== "visual-line") {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const range = resolveTextObject(doc, clampToNormalPos(doc, basePos), spec.inner, spec.object);
      if (!range) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      if (range.linewise) {
        const lines = getAllLines(doc);
        const sIdx = getLineIndexAt(lines, range.from);
        const eIdx = getLineIndexAt(lines, range.to);
        const anchor = lines[sIdx] ? lines[sIdx].from : range.from;
        const head = lines[eIdx] ? clampToNormalPos(doc, lines[eIdx].to) : range.to;
        const sel = makeVisualSelection(doc, "visual-line", anchor, head);
        dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
          mode: "visual-line",
          ...clearPendingFields(),
          goalColumn: null,
          visualAnchor: anchor,
          visualHead: head,
        });
        return true;
      }
      const anchor = clampToNormalPos(doc, range.from);
      const head = clampToNormalPos(doc, range.to > range.from ? range.to - 1 : range.from);
      const sel = makeVisualSelection(doc, "visual", anchor, head);
      dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
        mode: "visual",
        ...clearPendingFields(),
        goalColumn: null,
        visualAnchor: anchor,
        visualHead: head,
      });
      return true;
    }

    const result = resolveMotion(doc, view, basePos, spec, count, st.goalColumn, {
      forOperator: false,
      forChange: false,
      hasExplicitCount: explicitCount,
      marks: st.marks,
    });

    if (!result) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    const targetPos = clampToNormalPos(doc, result.pos);
    const nextGoal = result.goalColumn !== undefined ? result.goalColumn : null;
    const jumpMarks = isJumpMotion(spec)
      ? makeJumpPatch(st, clampToNormalPos(doc, basePos), targetPos)
      : {};

    if (st.mode === "visual" || st.mode === "visual-line") {
      const anchor = st.visualAnchor ?? clampToNormalPos(doc, view.state.selection.anchor);
      const sel = makeVisualSelection(doc, st.mode, anchor, targetPos);
      const tr = view.state.tr.setSelection(sel).scrollIntoView();
      dispatchPatch(view, tr, {
        ...clearPendingFields(),
        goalColumn: nextGoal,
        visualAnchor: anchor,
        visualHead: targetPos,
        ...jumpMarks,
      });
      return true;
    }

    const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(targetPos))).scrollIntoView();
    dispatchPatch(view, tr, {
      ...clearPendingFields(),
      goalColumn: nextGoal,
      ...jumpMarks,
    });
    return true;
  }

  function applySearch(
    view: EditorView,
    st: VimInternalState,
    search: LastSearch,
    count: number,
    opts: { saveLast?: boolean; fromPos?: number } = {},
  ): boolean {
    const doc = view.state.doc;
    const visual = st.mode === "visual" || st.mode === "visual-line";
    const rawBase =
      opts.fromPos ??
      (visual && st.visualHead !== null ? st.visualHead : view.state.selection.head);
    const basePos = clampToNormalPos(doc, rawBase);

    const result = findSearchMatches(doc, search.query, { wholeWord: search.wholeWord });
    if (!result.ok) {
      dispatchPatch(view, null, {
        ...clearPendingFields(),
        searchMessage: `Invalid pattern: ${search.query}`,
      });
      return true;
    }
    if (result.matches.length === 0) {
      dispatchPatch(view, null, {
        ...clearPendingFields(),
        ...(opts.saveLast ? { lastSearch: search } : {}),
        searchMessage: `Pattern not found: ${search.query}`,
      });
      return true;
    }

    const target = pickSearchMatch(result.matches, basePos, search.direction, count);
    if (target === null) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    const jumpFrom = clampToNormalPos(
      doc,
      visual && st.visualHead !== null ? st.visualHead : view.state.selection.head,
    );
    const patch: Partial<VimInternalState> = {
      ...clearPendingFields(),
      goalColumn: null,
      ...makeJumpPatch(st, jumpFrom, clampToNormalPos(doc, target)),
      ...(opts.saveLast ? { lastSearch: search } : {}),
    };

    if (visual) {
      const anchor = st.visualAnchor ?? clampToNormalPos(doc, view.state.selection.anchor);
      const sel = makeVisualSelection(doc, st.mode as "visual" | "visual-line", anchor, target);
      const tr = view.state.tr.setSelection(sel).scrollIntoView();
      dispatchPatch(view, tr, { ...patch, visualAnchor: anchor, visualHead: target });
      return true;
    }

    const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(target))).scrollIntoView();
    dispatchPatch(view, tr, patch);
    return true;
  }

  function startSearchPrompt(view: EditorView, direction: VimSearchDirection): boolean {
    dispatchPatch(view, null, {
      ...clearPendingFields(),
      goalColumn: null,
      search: { direction, query: "" },
    });
    return true;
  }

  function searchWordUnderCursor(
    view: EditorView,
    st: VimInternalState,
    direction: VimSearchDirection,
    wholeWord: boolean,
    count: number,
  ): boolean {
    const doc = view.state.doc;
    const visual = st.mode === "visual" || st.mode === "visual-line";
    const raw = visual && st.visualHead !== null ? st.visualHead : view.state.selection.head;
    const info = wordAtPos(doc, raw);
    if (!info) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    return applySearch(
      view,
      st,
      { direction, query: info.word, ...(wholeWord ? { wholeWord: true } : {}) },
      count,
      { saveLast: true, fromPos: info.start },
    );
  }

  function handleSearchPrompt(view: EditorView, st: VimInternalState, event: KeyboardEvent): boolean {
    const prompt = st.search;
    if (!prompt) return false;
    const key = event.key;
    const isEscape = key === "Escape" || (event.ctrlKey && !event.altKey && !event.metaKey && key === "[");
    const isCtrlC = event.ctrlKey && !event.altKey && !event.metaKey && key.toLowerCase() === "c";
    if (isEscape || isCtrlC) {
      event.preventDefault();
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    if (key === "Enter") {
      event.preventDefault();
      const typed = prompt.query;
      const query = typed || st.lastSearch?.query || "";
      if (!query) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const search: LastSearch = typed
        ? { direction: prompt.direction, query: typed }
        : { direction: prompt.direction, query, ...(st.lastSearch?.wholeWord ? { wholeWord: true } : {}) };
      return applySearch(view, st, search, 1, { saveLast: true });
    }
    if (key === "Backspace") {
      event.preventDefault();
      const chars = Array.from(prompt.query);
      chars.pop();
      dispatchPatch(view, null, { search: { direction: prompt.direction, query: chars.join("") } });
      return true;
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey && key.toLowerCase() === "u") {
      event.preventDefault();
      dispatchPatch(view, null, { search: { direction: prompt.direction, query: "" } });
      return true;
    }
    if (event.metaKey || event.altKey || event.ctrlKey) return false;
    if (key.length === 1) {
      event.preventDefault();
      dispatchPatch(view, null, { search: { direction: prompt.direction, query: prompt.query + key } });
      return true;
    }
    // Swallow other keys while the command-line prompt is open.
    event.preventDefault();
    return true;
  }

  function startExPrompt(view: EditorView, st: VimInternalState): boolean {
    let initial = "";
    if (st.mode === "visual" || st.mode === "visual-line") {
      const doc = view.state.doc;
      const anchor = st.visualAnchor ?? clampToNormalPos(doc, view.state.selection.anchor);
      const head = st.visualHead ?? clampToNormalPos(doc, view.state.selection.head);
      const marks = visualMarksFor(doc, st.mode, anchor, head);
      const land = clampToNormalPos(doc, head);
      initial = "'<,'>";
      const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(land))).scrollIntoView();
      dispatchPatch(view, tr, {
        mode: "normal",
        lastVisualMode: st.mode,
        ...clearPendingFields(),
        goalColumn: null,
        visualAnchor: null,
        visualHead: null,
        marks,
        commandHistoryIndex: -1,
        commandLine: { kind: "ex", ...createCommandLine(initial) },
      });
      return true;
    }
    dispatchPatch(view, null, {
      ...clearPendingFields(),
      commandHistoryIndex: -1,
      commandLine: { kind: "ex", ...createCommandLine(initial) },
    });
    return true;
  }

  function handleExPrompt(view: EditorView, st: VimInternalState, event: KeyboardEvent): boolean {
    const prompt = st.commandLine;
    if (!prompt) return false;
    const key = event.key;
    const isEscape = key === "Escape" || (event.ctrlKey && !event.altKey && !event.metaKey && key === "[");
    const isCtrlC = event.ctrlKey && !event.altKey && !event.metaKey && key.toLowerCase() === "c";
    if (isEscape || isCtrlC) {
      event.preventDefault();
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    if (key === "Enter") {
      event.preventDefault();
      const trimmed = prompt.text.trim();
      const history = st.commandHistory ?? [];
      const nextHistory =
        trimmed && history[history.length - 1] !== trimmed ? [...history, trimmed].slice(-100) : history;
      dispatchPatch(view, null, {
        ...clearPendingFields(),
        commandLine: null,
        commandHistory: nextHistory,
        commandHistoryIndex: -1,
      });
      return executeExText(view, prompt.text);
    }

    const buffer: CommandLineBuffer = { text: prompt.text, cursor: prompt.cursor };
    const setBuffer = (next: CommandLineBuffer, historyIndex = st.commandHistoryIndex): boolean => {
      event.preventDefault();
      dispatchPatch(view, null, {
        commandLine: { kind: "ex", text: next.text, cursor: next.cursor },
        commandHistoryIndex: historyIndex,
      });
      return true;
    };

    if (key === "Backspace" || (event.ctrlKey && !event.altKey && !event.metaKey && key.toLowerCase() === "h")) {
      return setBuffer(backspaceBuffer(buffer));
    }
    if (key === "Delete") return setBuffer(deleteBuffer(buffer));
    if (key === "ArrowLeft") return setBuffer(moveBufferCursor(buffer, -1));
    if (key === "ArrowRight") return setBuffer(moveBufferCursor(buffer, 1));
    if (key === "Home") return setBuffer(moveBufferCursorToStart(buffer));
    if (key === "End") return setBuffer(moveBufferCursorToEnd(buffer));
    if (key === "ArrowUp" || key === "ArrowDown") {
      event.preventDefault();
      const history = st.commandHistory ?? [];
      if (history.length === 0) return true;
      const current = st.commandHistoryIndex;
      if (key === "ArrowUp") {
        const target = current < 0 ? history.length - 1 : Math.max(0, current - 1);
        return setBuffer(replaceBuffer(buffer, history[target]), target);
      }
      if (current < 0) return true;
      const target = current + 1;
      if (target >= history.length) return setBuffer(createCommandLine(""), -1);
      return setBuffer(replaceBuffer(buffer, history[target]), target);
    }

    if (event.ctrlKey && !event.altKey && !event.metaKey) {
      const lower = key.toLowerCase();
      if (lower === "u") return setBuffer(deleteToStartBuffer(buffer));
      if (lower === "w") return setBuffer(deleteWordBackwardBuffer(buffer));
      if (lower === "a") return setBuffer(moveBufferCursorToStart(buffer));
      if (lower === "e") return setBuffer(moveBufferCursorToEnd(buffer));
      // Swallow other Ctrl chords so host/browser shortcuts (Ctrl-R, Ctrl-Z, ...) don't fire behind the prompt.
      event.preventDefault();
      return true;
    }
    if (event.metaKey || event.altKey) {
      event.preventDefault();
      return true;
    }
    if (key.length === 1) return setBuffer(insertBufferText(buffer, key));
    event.preventDefault();
    return true;
  }

  function executeExText(view: EditorView, rawText: string): boolean {
    const latest = vimPluginKey.getState(view.state);
    if (!latest) return true;

    let parsed;
    try {
      parsed = parseExLine(rawText);
    } catch (err) {
      if (err instanceof ExError) {
        dispatchPatch(view, null, { searchMessage: err.message });
        return true;
      }
      throw err;
    }
    if (!parsed) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    const doc = view.state.doc;
    const currentPos = clampToNormalPos(doc, view.state.selection.head);
    let range;
    try {
      range = resolveExRange(parsed.range, {
        doc,
        marks: latest.marks,
        lastSearch: latest.lastSearch,
        currentPos,
      });
    } catch (err) {
      if (err instanceof ExError) {
        dispatchPatch(view, null, { searchMessage: err.message });
        return true;
      }
      throw err;
    }

    if (!parsed.name) {
      const lines = getAllLines(doc);
      const targetLine = lines[range.endIndex] ?? lines[range.startIndex];
      if (!targetLine) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const targetPos = firstNonBlankPos(doc, targetLine);
      const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(targetPos))).scrollIntoView();
      dispatchPatch(view, tr, {
        ...clearPendingFields(),
        goalColumn: null,
        ...makeJumpPatch(latest, currentPos, targetPos),
      });
      return true;
    }

    let contextMessage: string | null | undefined;
    const ctx: ExCommandContext = {
      view,
      range,
      bang: parsed.bang,
      args: parsed.args,
      marks: latest.marks,
      lastSearch: latest.lastSearch,
      message: (text) => {
        contextMessage = text;
      },
      applyOutcome: (outcome, opts) => {
        if (outcome.tr?.docChanged && !view.editable) return;
        const current = vimPluginKey.getState(view.state) ?? latest;
        applyOutcome(view, current, outcome, opts ?? {});
      },
      dispatch: (tr, patch) => {
        if (tr.docChanged && !view.editable) return;
        dispatchPatch(view, tr, patch ?? {});
      },
      setLastSearch: (search) => {
        dispatchPatch(view, null, { lastSearch: search });
      },
      getRegister: (name) => {
        const key = /^[A-Z]$/.test(name) ? name.toLowerCase() : name;
        const current = vimPluginKey.getState(view.state) ?? latest;
        if (key === "_") return null;
        if (key === '"') return current.register;
        return current.registers?.[key] ?? null;
      },
    };

    const result = exRegistry.execute(parsed.name, ctx);
    if (!result.ok) {
      dispatchPatch(view, null, { searchMessage: result.error });
    } else if (result.message !== undefined) {
      dispatchPatch(view, null, { searchMessage: result.message });
    } else if (contextMessage !== undefined) {
      dispatchPatch(view, null, { searchMessage: contextMessage });
    }
    return true;
  }

  function reselectVisual(view: EditorView, st: VimInternalState): boolean {
    const doc = view.state.doc;
    const startRaw = st.marks["<"];
    const endRaw = st.marks[">"];
    if (startRaw === undefined || endRaw === undefined) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    const mode = st.lastVisualMode ?? "visual";
    const anchor = clampToNormalPos(doc, startRaw);
    const head = clampToNormalPos(doc, endRaw);
    const sel = makeVisualSelection(doc, mode, anchor, head);
    dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
      mode,
      ...clearPendingFields(),
      goalColumn: null,
      visualAnchor: anchor,
      visualHead: head,
    });
    return true;
  }

  function navigateJump(view: EditorView, st: VimInternalState, delta: 1 | -1): boolean {
    const doc = view.state.doc;
    const list = st.jumpList ?? [];
    let idx = st.jumpIndex ?? -1;
    if (list.length === 0 || idx < 0 || idx >= list.length) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    const current = clampToNormalPos(doc, view.state.selection.head);
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= list.length) {
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }
    // Remember where the cursor actually is at the current history entry so Ctrl-i/Ctrl-o can return to it.
    const nextList = [...list];
    nextList[idx] = current;
    const target = clampToNormalPos(doc, nextList[targetIdx]);
    const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(target))).scrollIntoView();
    dispatchPatch(view, tr, {
      ...clearPendingFields(),
      goalColumn: null,
      jumpList: nextList,
      jumpIndex: targetIdx,
      marks: { "'": current },
    });
    return true;
  }

  function handleVisualKey(view: EditorView, st: VimInternalState, key: string): boolean {
    const doc = view.state.doc;
    const anchor = st.visualAnchor ?? clampToNormalPos(doc, view.state.selection.anchor);
    const head = st.visualHead ?? clampToNormalPos(doc, view.state.selection.head);
    const linewise = st.mode === "visual-line";

    // Switch / toggle Visual modes.
    if (key === "v") {
      if (st.mode === "visual") {
        exitToNormal(view, st);
      } else {
        const sel = makeVisualSelection(doc, "visual", anchor, head);
        dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
          mode: "visual",
          ...clearPendingFields(),
          visualAnchor: anchor,
          visualHead: head,
        });
      }
      return true;
    }
    if (key === "V") {
      if (st.mode === "visual-line") {
        exitToNormal(view, st);
      } else {
        const sel = makeVisualSelection(doc, "visual-line", anchor, head);
        dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
          mode: "visual-line",
          ...clearPendingFields(),
          visualAnchor: anchor,
          visualHead: head,
        });
      }
      return true;
    }

    // Swap anchor and head (`o` / `O`).
    if (key === "o" || key === "O") {
      const sel = makeVisualSelection(doc, st.mode as "visual" | "visual-line", head, anchor);
      dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
        ...clearPendingFields(),
        visualAnchor: head,
        visualHead: anchor,
      });
      return true;
    }

    // Operators over Visual selection.
    if (key === "d" || key === "x" || key === "c" || key === "s" || key === "y") {
      const op: OperatorName = key === "y" ? "y" : key === "c" || key === "s" ? "c" : "d";
      if (op !== "y" && !view.editable) return true;
      let outcome: EditOutcome;
      if (linewise) {
        const lines = getAllLines(doc);
        const sIdx = getLineIndexAt(lines, anchor);
        const eIdx = getLineIndexAt(lines, head);
        outcome = applyLinewiseOperator(view.state, op, sIdx, eIdx);
      } else {
        const r = visualRange(doc, anchor, head);
        outcome = applyCharwiseOperator(view.state, op, r.from, r.to);
      }
      applyOutcome(view, st, outcome, { mirrorYank: op === "y" });
      return true;
    }

    if (key === "p" || key === "P") {
      const target = st.selectedRegister ?? '"';
      if (!view.editable || target === "_") {
        exitToNormal(view, st);
        return true;
      }
      const resolved = resolveRegisterForPaste(view, st, target, (reg) => {
        const latest = vimPluginKey.getState(view.state);
        if (!latest || (latest.mode !== "visual" && latest.mode !== "visual-line")) return;
        const doc2 = view.state.doc;
        const anchor2 = latest.visualAnchor ?? clampToNormalPos(doc2, view.state.selection.anchor);
        const head2 = latest.visualHead ?? clampToNormalPos(doc2, view.state.selection.head);
        const r2 = visualRange(doc2, anchor2, head2);
        const outcome = pasteOverSelection(view.state, r2.from, r2.to, latest.mode === "visual-line", reg);
        applyOutcome(view, latest, outcome);
      });
      if (resolved.kind === "pending") {
        dispatchPatch(view, null, { awaitingRegister: false, selectedRegister: null });
        return true;
      }
      if (resolved.kind === "missing") {
        exitToNormal(view, st);
        return true;
      }
      const r = visualRange(doc, anchor, head);
      const outcome = pasteOverSelection(view.state, r.from, r.to, linewise, resolved.reg);
      applyOutcome(view, st, outcome, { registerTarget: '"' });
      return true;
    }

    if (key === "~") {
      if (!view.editable) return true;
      let from: number;
      let to: number;
      if (linewise) {
        const lines = getAllLines(doc);
        const sIdx = Math.min(getLineIndexAt(lines, anchor), getLineIndexAt(lines, head));
        const eIdx = Math.max(getLineIndexAt(lines, anchor), getLineIndexAt(lines, head));
        from = lines[sIdx].from;
        to = lines[eIdx].to;
      } else {
        const r = visualRange(doc, anchor, head);
        from = r.from;
        to = r.to;
      }
      const outcome = toggleCaseRange(view.state, from, to, false);
      applyOutcome(view, st, outcome);
      return true;
    }

    if (key === "J") {
      if (!view.editable) return true;
      const lines = getAllLines(doc);
      const sIdx = Math.min(getLineIndexAt(lines, anchor), getLineIndexAt(lines, head));
      const eIdx = Math.max(getLineIndexAt(lines, anchor), getLineIndexAt(lines, head));
      const startPos = lines[sIdx].from;
      const trSelect = view.state.tr.setSelection(TextSelection.near(doc.resolve(startPos)));
      const intermediate = view.state.apply(trSelect);
      const outcome = joinLines(intermediate, Math.max(2, eIdx - sIdx + 1));
      if (outcome.tr) {
        for (const step of outcome.tr.steps) trSelect.step(step);
        trSelect.setSelection(TextSelection.fromJSON(trSelect.doc, outcome.tr.selection.toJSON())).scrollIntoView();
        applyOutcome(view, st, { tr: trSelect });
      } else {
        exitToNormal(view, st);
      }
      return true;
    }

    return false;
  }

  function handleKeyDown(view: EditorView, event: KeyboardEvent): boolean {
    const st = vimPluginKey.getState(view.state);
    if (!st || !st.enabled) return false;

    // Never interfere with IME composition or standalone modifier presses.
    if (event.isComposing || view.composing || event.keyCode === 229 || MODIFIER_KEYS.has(event.key)) {
      return false;
    }

    if (options.shouldIgnoreKey?.(event, toPublicState(st))) {
      return false;
    }

    // Active `:` Ex command-line prompt captures all input until Enter / Escape.
    if (st.commandLine) {
      return handleExPrompt(view, st, event);
    }

    // Active `/` or `?` command-line prompt captures all input until Enter / Escape.
    if (st.search) {
      return handleSearchPrompt(view, st, event);
    }

    const key = event.key;
    const isEscape = key === "Escape" || (event.ctrlKey && !event.altKey && !event.metaKey && key === "[");
    const isCtrlC = event.ctrlKey && !event.altKey && !event.metaKey && key.toLowerCase() === "c";

    /* ---------- Insert mode ---------- */
    if (st.mode === "insert") {
      if (isEscape || isCtrlC) {
        event.preventDefault();
        exitToNormal(view, st);
        return true;
      }
      // Track Backspace / Enter for `.` repeat recording without blocking ProseMirror's default behavior.
      if (activeRecording && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (key === "Backspace" && activeRecording.insertedText.length > 0) {
          activeRecording.insertedText = activeRecording.insertedText.slice(0, -1);
        } else if (key === "Enter") {
          activeRecording.insertedText += "\n";
        }
      }
      return false;
    }

    /* ---------- Normal & Visual modes ---------- */

    // Escape / Ctrl-[ always returns to Normal mode and clears pending input.
    if (isEscape) {
      event.preventDefault();
      exitToNormal(view, st);
      return true;
    }

    if (isCtrlC) {
      // On non-Mac, allow Ctrl-C in Visual mode to copy via browser clipboard.
      if (!isMac && (st.mode === "visual" || st.mode === "visual-line")) {
        return false;
      }
      event.preventDefault();
      exitToNormal(view, st);
      return true;
    }

    // Let Cmd/Alt shortcuts pass through to the host / ProseMirror.
    if (event.metaKey || event.altKey) return false;

    // Specific Ctrl bindings handled by Vim in Normal/Visual modes.
    if (event.ctrlKey) {
      const lower = key.toLowerCase();
      if (lower === "r" && st.mode === "normal") {
        event.preventDefault();
        if (view.editable && options.redo) {
          const count = effectiveCount(st);
          for (let i = 0; i < count; i++) {
            if (!options.redo(view.state, view.dispatch, view)) break;
          }
          const latest = vimPluginKey.getState(view.state);
          if (latest) {
            const clamped = clampToNormalPos(view.state.doc, view.state.selection.head);
            dispatchPatch(
              view,
              view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(clamped))).scrollIntoView(),
              { ...clearPendingFields() },
            );
          }
        }
        return true;
      }
      if (lower === "d" || lower === "u") {
        event.preventDefault();
        return applyMotion(
          view,
          st,
          { kind: "simple", key: lower === "d" ? "Ctrl-d" : "Ctrl-u" },
          effectiveCount(st),
          hasExplicitCount(st),
        );
      }
      if ((lower === "o" || lower === "i") && st.mode === "normal") {
        event.preventDefault();
        return navigateJump(view, st, lower === "o" ? -1 : 1);
      }
      // Let all other Ctrl+* shortcuts (Ctrl-b, Ctrl-k, Ctrl-s, Ctrl-p, etc.) pass through.
      return false;
    }

    // Ignore non-Vim special keys like Tab, F1..F12, PageUp/PageDown (let browser/ProseMirror handle).
    if (key.length > 1 && !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter", "Backspace"].includes(key)) {
      return false;
    }

    // Awaiting single character for `f`/`F`/`t`/`T` or `r`.
    if (st.awaitingChar) {
      event.preventDefault();
      if (key.length !== 1) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const awaiting = st.awaitingChar;
      const count = effectiveCount(st);
      if (awaiting === "r") {
        if (!view.editable) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        const outcome = replaceChars(view.state, view.state.selection.head, key, count);
        applyOutcome(view, st, outcome, { lastChange: { kind: "replace", char: key, count } });
        return true;
      }
      // Inline find motion (`f`/`F`/`t`/`T`).
      const spec: MotionSpec = { kind: "find", findKind: awaiting, char: key };
      const nextSt: VimInternalState = { ...st, lastFind: { kind: awaiting, char: key } };
      // Persist `lastFind` before/alongside motion dispatch.
      dispatchPatch(view, null, { lastFind: { kind: awaiting, char: key } });
      const latest = vimPluginKey.getState(view.state) ?? nextSt;
      return applyMotion(view, latest, spec, count, hasExplicitCount(st));
    }

    // Awaiting a mark name for `m`, `` ` ``, or `'`.
    if (st.awaitingMark) {
      event.preventDefault();
      if (key.length !== 1) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const awaiting = st.awaitingMark;
      if (awaiting === "m") {
        if (/^[a-zA-Z]$/.test(key)) {
          const doc = view.state.doc;
          const visual = st.mode === "visual" || st.mode === "visual-line";
          const raw = visual && st.visualHead !== null ? st.visualHead : view.state.selection.head;
          const pos = clampToNormalPos(doc, raw);
          dispatchPatch(view, null, { ...clearPendingFields(), marks: { [key]: pos } });
        } else {
          dispatchPatch(view, null, { ...clearPendingFields() });
        }
        return true;
      }
      return applyMotion(
        view,
        st,
        { kind: "mark", mark: key === "`" ? "'" : key, linewise: awaiting === "'" },
        effectiveCount(st),
        hasExplicitCount(st),
      );
    }

    // Awaiting the object character for a text object (`iw`, `a"`, `i(`, ...).
    if (st.awaitingObject) {
      event.preventDefault();
      if (key.length !== 1 || !TEXT_OBJECT_KEYS.has(key)) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      return applyMotion(
        view,
        st,
        { kind: "textobject", inner: st.awaitingObject === "i", object: key },
        effectiveCount(st),
        hasExplicitCount(st),
      );
    }

    // Awaiting a register name after `"`.
    if (st.awaitingRegister) {
      event.preventDefault();
      if (key.length !== 1 || !/^[a-zA-Z0-9"+\-*_]$/.test(key)) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      dispatchPatch(view, null, { awaitingRegister: false, selectedRegister: key });
      return true;
    }

    // Prefix `g` commands (`gg`, `ge`, `gE`, `gj`, `gk`, `g*`, `g#`).
    if (st.prefix === "g") {
      event.preventDefault();
      if (key === "g" || key === "e" || key === "E" || key === "j" || key === "k") {
        return applyMotion(view, st, { kind: "g", key }, effectiveCount(st), hasExplicitCount(st));
      }
      if (key === "v") {
        if (st.operator) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        return reselectVisual(view, st);
      }
      if (key === "*" || key === "#") {
        if (st.operator) {
          dispatchPatch(view, null, { ...clearPendingFields() });
          return true;
        }
        return searchWordUnderCursor(
          view,
          st,
          key === "*" ? "forward" : "backward",
          false,
          effectiveCount(st),
        );
      }
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    // Start forward (`/`) or backward (`?`) command-line search.
    if (!event.ctrlKey && (key === "/" || key === "?")) {
      event.preventDefault();
      return startSearchPrompt(view, key === "/" ? "forward" : "backward");
    }

    // Start `:` Ex command-line prompt.
    if (!event.ctrlKey && key === ":") {
      event.preventDefault();
      if (st.operator) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      return startExPrompt(view, st);
    }

    // Numeric count accumulation (`1`-`9`, or `0` when already accumulating a count).
    if (/^[1-9]$/.test(key) || (key === "0" && st.countStr.length > 0)) {
      event.preventDefault();
      const nextCount = (st.countStr + key).slice(0, 4);
      dispatchPatch(view, null, { countStr: nextCount });
      return true;
    }

    // `g` prefix start.
    if (key === "g") {
      event.preventDefault();
      dispatchPatch(view, null, { prefix: "g" });
      return true;
    }

    // Inline character find start (`f`, `F`, `t`, `T`).
    if (key === "f" || key === "F" || key === "t" || key === "T") {
      event.preventDefault();
      dispatchPatch(view, null, { awaitingChar: key as FindKind });
      return true;
    }

    // Repeat last find (`;` and `,`).
    if (key === ";" || key === ",") {
      event.preventDefault();
      if (!st.lastFind) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const kind = key === ";" ? st.lastFind.kind : reverseFindKind(st.lastFind.kind);
      return applyMotion(
        view,
        st,
        { kind: "find", findKind: kind, char: st.lastFind.char },
        effectiveCount(st),
        hasExplicitCount(st),
      );
    }

    // Motions (shared across Normal, Operator-pending, Visual, and Visual-Line).
    const SIMPLE_MOTIONS = new Set([
      "h",
      "j",
      "k",
      "l",
      "ArrowLeft",
      "ArrowDown",
      "ArrowUp",
      "ArrowRight",
      "0",
      "Home",
      "^",
      "$",
      "End",
      "w",
      "W",
      "b",
      "B",
      "e",
      "E",
      "G",
      "{",
      "}",
      "%",
      "+",
      "-",
      "Enter",
      " ",
      "Backspace",
    ]);

    if (SIMPLE_MOTIONS.has(key)) {
      event.preventDefault();
      return applyMotion(view, st, { kind: "simple", key }, effectiveCount(st), hasExplicitCount(st));
    }

    // Search repeat (`n`, `N`) and word search (`*`, `#`).
    if (key === "n" || key === "N") {
      event.preventDefault();
      if (st.operator) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const last = st.lastSearch;
      if (!last) {
        dispatchPatch(view, null, { ...clearPendingFields(), searchMessage: "No previous search pattern" });
        return true;
      }
      const direction: VimSearchDirection =
        key === "n" ? last.direction : last.direction === "forward" ? "backward" : "forward";
      return applySearch(
        view,
        st,
        { direction, query: last.query, ...(last.wholeWord ? { wholeWord: true } : {}) },
        effectiveCount(st),
      );
    }
    if (key === "*" || key === "#") {
      event.preventDefault();
      if (st.operator) {
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      return searchWordUnderCursor(
        view,
        st,
        key === "*" ? "forward" : "backward",
        true,
        effectiveCount(st),
      );
    }

    // Set a mark (`m{a-zA-Z}`) or start a mark jump (`` ` `` / `'`), shared with Visual and Operator-pending modes.
    if (key === "m" && !st.operator) {
      event.preventDefault();
      dispatchPatch(view, null, { ...clearPendingFields(), awaitingMark: "m" });
      return true;
    }
    if (key === "`" || key === "'") {
      event.preventDefault();
      dispatchPatch(view, null, { awaitingMark: key });
      return true;
    }
    if (key === '"') {
      event.preventDefault();
      dispatchPatch(view, null, { awaitingRegister: true });
      return true;
    }
    if (
      (st.operator || st.mode === "visual" || st.mode === "visual-line") &&
      (key === "i" || key === "a")
    ) {
      event.preventDefault();
      dispatchPatch(view, null, { awaitingObject: key });
      return true;
    }

    // Visual & Visual-Line specific keys.
    if (st.mode === "visual" || st.mode === "visual-line") {
      event.preventDefault();
      if (handleVisualKey(view, st, key)) return true;
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    /* ---------- Normal-mode only commands ---------- */

    // Operators (`d`, `c`, `y`) & doubled linewise operators (`dd`, `cc`, `yy`).
    if (key === "d" || key === "c" || key === "y") {
      event.preventDefault();
      const op = key as OperatorName;
      if (st.operator === op) {
        return runLinewiseOperatorCmd(view, st, op, effectiveCount(st), true);
      }
      if (st.operator) {
        // Mismatched second operator (e.g. `dc`): cancel pending.
        dispatchPatch(view, null, { ...clearPendingFields() });
        return true;
      }
      const preCount = st.countStr ? parseInt(st.countStr, 10) : null;
      dispatchPatch(view, null, { operator: op, operatorCount: preCount, countStr: "" });
      return true;
    }

    // If an operator was pending and we got a non-motion key, cancel pending.
    if (st.operator) {
      event.preventDefault();
      dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    // Line-end shorthand operators: `D` (`d$`), `C` (`c$`), `Y` (`yy`).
    if (key === "D") {
      event.preventDefault();
      return runOperatorWithMotion(view, st, "d", { kind: "simple", key: "$" }, effectiveCount(st), hasExplicitCount(st), true);
    }
    if (key === "C") {
      event.preventDefault();
      return runInsertEntry(view, st, "C", effectiveCount(st), true);
    }
    if (key === "Y") {
      event.preventDefault();
      return runLinewiseOperatorCmd(view, st, "y", effectiveCount(st), false);
    }

    // Insert-mode entries (`i`, `I`, `a`, `A`, `o`, `O`, `s`, `S`).
    if (key === "i" || key === "I" || key === "a" || key === "A" || key === "o" || key === "O" || key === "s" || key === "S") {
      event.preventDefault();
      return runInsertEntry(view, st, key as InsertEntry, effectiveCount(st), true);
    }

    // Replace char (`r`).
    if (key === "r") {
      event.preventDefault();
      if (!view.editable) return true;
      dispatchPatch(view, null, { awaitingChar: "r" });
      return true;
    }

    // Direct Normal-mode edits (`x`, `X`, `p`, `P`, `J`, `~`).
    if (key === "x" || key === "X" || key === "p" || key === "P" || key === "J" || key === "~") {
      event.preventDefault();
      return runNormalEdit(view, st, key, effectiveCount(st), true);
    }

    // Undo (`u`).
    if (key === "u") {
      event.preventDefault();
      if (view.editable && options.undo) {
        const count = effectiveCount(st);
        for (let i = 0; i < count; i++) {
          if (!options.undo(view.state, view.dispatch, view)) break;
        }
        const clamped = clampToNormalPos(view.state.doc, view.state.selection.head);
        dispatchPatch(
          view,
          view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(clamped))).scrollIntoView(),
          { ...clearPendingFields() },
        );
      }
      return true;
    }

    // Dot repeat (`.`).
    if (key === ".") {
      event.preventDefault();
      const override = hasExplicitCount(st) ? effectiveCount(st) : null;
      return replayDot(view, st, override);
    }

    // Enter Visual / Visual-Line mode (`v`, `V`).
    if (key === "v" || key === "V") {
      event.preventDefault();
      const mode: "visual" | "visual-line" = key === "v" ? "visual" : "visual-line";
      const pos = clampToNormalPos(view.state.doc, view.state.selection.head);
      const sel = makeVisualSelection(view.state.doc, mode, pos, pos);
      dispatchPatch(view, view.state.tr.setSelection(sel).scrollIntoView(), {
        mode,
        ...clearPendingFields(),
        goalColumn: null,
        visualAnchor: pos,
        visualHead: pos,
      });
      return true;
    }

    // Swallow all unhandled printable single-char keys in Normal mode so text is never accidentally inserted.
    if (key.length === 1) {
      event.preventDefault();
      if (st.pending) dispatchPatch(view, null, { ...clearPendingFields() });
      return true;
    }

    return false;
  }

  return new Plugin<VimInternalState>({
    key: vimPluginKey,

    state: {
      init(): VimInternalState {
        return initialState(options);
      },

      apply(tr, value, oldState, newState): VimInternalState {
        const meta = tr.getMeta(vimPluginKey) as VimMetaPatch | undefined;
        let next = value;

        // Keep marks and the jump list anchored across edits (including collaborative changes and undo/redo).
        if (tr.docChanged) {
          let marks = mapMarks(next.marks, tr.mapping, newState.doc);
          if (meta?.__vimInternal) {
            const dotPos = clampToNormalPos(newState.doc, tr.mapping.map(oldState.selection.head, -1));
            marks = { ...marks, ".": dotPos };
          }
          if (marks !== next.marks) next = { ...next, marks };
          const mappedJumps = mapJumpList(next.jumpList ?? [], tr.mapping, newState.doc);
          if (mappedJumps !== next.jumpList) next = { ...next, jumpList: mappedJumps };
        }

        if (meta) {
          const { __vimInternal: _, marks: metaMarks, ...rest } = meta;
          next = withPending({
            ...next,
            ...rest,
            ...(metaMarks ? { marks: { ...next.marks, ...metaMarks } } : {}),
          });
          return next;
        }

        if (!next.enabled) return next;

        // Map Visual anchors across external document mutations (e.g. collaborative remote edits).
        if (tr.docChanged && (next.mode === "visual" || next.mode === "visual-line")) {
          const mappedAnchor =
            next.visualAnchor !== null ? clampToNormalPos(newState.doc, tr.mapping.map(next.visualAnchor)) : null;
          const mappedHead =
            next.visualHead !== null ? clampToNormalPos(newState.doc, tr.mapping.map(next.visualHead)) : null;
          next = { ...next, visualAnchor: mappedAnchor, visualHead: mappedHead };
        }

        // Sync with external selection changes (e.g. mouse click or drag selection).
        if (tr.selectionSet) {
          const sel = newState.selection;
          if (next.mode === "normal") {
            if (!sel.empty && sel instanceof TextSelection) {
              // Mouse drag in Normal mode enters Visual mode naturally.
              const a = clampToNormalPos(newState.doc, sel.from);
              const hRaw = Math.max(sel.from, sel.to - 1);
              const h = clampToNormalPos(newState.doc, hRaw);
              next = withPending({
                ...next,
                mode: "visual",
                ...clearPendingFields(),
                goalColumn: null,
                visualAnchor: sel.anchor <= sel.head ? a : h,
                visualHead: sel.anchor <= sel.head ? h : a,
              });
            } else {
              next = { ...next, goalColumn: null };
            }
          } else if (next.mode === "visual" || next.mode === "visual-line") {
            if (sel.empty) {
              // Clicking outside selection returns to Normal mode.
              next = withPending({
                ...next,
                mode: "normal",
                ...clearPendingFields(),
                goalColumn: null,
                visualAnchor: null,
                visualHead: null,
              });
            } else if (sel instanceof TextSelection && !tr.docChanged) {
              const a = clampToNormalPos(newState.doc, sel.from);
              const h = clampToNormalPos(newState.doc, Math.max(sel.from, sel.to - 1));
              next = {
                ...next,
                visualAnchor: sel.anchor <= sel.head ? a : h,
                visualHead: sel.anchor <= sel.head ? h : a,
              };
            }
          }
        }

        return next;
      },
    },

    props: {
      attributes(state): Record<string, string> {
        const st = vimPluginKey.getState(state);
        if (!st || !st.enabled) return {};
        return {
          class: `ProseMirror-vim-active ProseMirror-vim-${st.mode}`,
          "data-vim-mode": st.mode,
        };
      },

      decorations(state) {
        const st = vimPluginKey.getState(state);
        if (!st) return DecorationSet.empty;
        return buildDecorations(state, st);
      },

      handleKeyDown,

      handleTextInput(view, _from, _to, text) {
        const st = vimPluginKey.getState(view.state);
        if (!st || !st.enabled) return false;
        if (st.mode !== "insert") return true;
        if (activeRecording && text) {
          activeRecording.insertedText += text;
        }
        return false;
      },
    },

    view(editorView) {
      let prev = vimPluginKey.getState(editorView.state);
      if (prev && options.onStateChange) {
        options.onStateChange(toPublicState(prev), editorView);
      }
      return {
        update(view) {
          const cur = vimPluginKey.getState(view.state);
          if (!cur) return;
          if (!cur.enabled || cur.mode !== "insert") activeRecording = null;
          const searchChanged =
            prev?.search?.direction !== cur.search?.direction ||
            prev?.search?.query !== cur.search?.query ||
            prev?.searchMessage !== cur.searchMessage;
          const commandLineChanged =
            prev?.commandLine?.kind !== cur.commandLine?.kind ||
            prev?.commandLine?.text !== cur.commandLine?.text ||
            prev?.commandLine?.cursor !== cur.commandLine?.cursor;
          if (
            options.onStateChange &&
            (!prev ||
              prev.enabled !== cur.enabled ||
              prev.mode !== cur.mode ||
              prev.pending !== cur.pending ||
              prev.marks !== cur.marks ||
              searchChanged ||
              commandLineChanged)
          ) {
            options.onStateChange(toPublicState(cur), view);
          }
          prev = cur;
        },
        destroy() {
          activeRecording = null;
        },
      };
    },
  });
}
