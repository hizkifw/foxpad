/**
 * Schema-agnostic ProseMirror document motions for Vim mode.
 *
 * Treats each `\n`-delimited line inside a code textblock and each non-code textblock
 * (paragraph, heading, list item paragraph, table cell, etc.) as a logical line.
 */
import type { Node as PMNode } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";
import type { FindKind, LineRange, MotionResult, MotionSpec } from "./types";

export interface LineChar {
  /** Start document position of this character or inline leaf node. */
  readonly pos: number;
  /** ProseMirror position size (1 for BMP/inline leaf, 2 for UTF-16 surrogate pair). */
  readonly size: number;
  /** Character string (or `"\uFFFC"` for non-text inline leaf nodes). */
  readonly ch: string;
  /** True if this entry represents an inline non-text leaf node (e.g. hard_break, image). */
  readonly isLeaf: boolean;
}

const WORD_RE = /[\p{L}\p{N}_]/u;
const SPACE_RE = /\s/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Collect all logical lines in document order. */
export function getAllLines(doc: PMNode): LineRange[] {
  const lines: LineRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const blockStart = pos + 1;
    const blockEnd = pos + node.nodeSize - 1;
    if (node.type.spec.code) {
      const text = node.textContent;
      let segStart = 0;
      for (let i = 0; i <= text.length; i++) {
        if (i === text.length || text.charCodeAt(i) === 10) {
          lines.push({
            from: blockStart + segStart,
            to: blockStart + i,
            blockStart,
            blockEnd,
            isCodeLine: true,
          });
          segStart = i + 1;
        }
      }
    } else {
      lines.push({
        from: blockStart,
        to: blockEnd,
        blockStart,
        blockEnd,
        isCodeLine: false,
      });
    }
    return false;
  });
  return lines;
}

/** Find the index of the logical line containing (or nearest to) `pos`. */
export function getLineIndexAt(lines: readonly LineRange[], pos: number): number {
  if (lines.length === 0) return -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (pos >= l.from && pos <= l.to) return i;
    if (pos < l.from) return i;
  }
  return lines.length - 1;
}

/** Get the logical line containing (or nearest to) `pos`. */
export function getLineAt(doc: PMNode, pos: number): LineRange | null {
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  if ($pos.parent.isTextblock) {
    const blockStart = $pos.start();
    const blockEnd = $pos.end();
    if ($pos.parent.type.spec.code) {
      const text = $pos.parent.textContent;
      const rel = Math.max(0, Math.min($pos.parentOffset, text.length));
      let lineStart = text.lastIndexOf("\n", rel - 1);
      lineStart = lineStart === -1 ? 0 : lineStart + 1;
      let lineEnd = text.indexOf("\n", rel);
      if (lineEnd === -1) lineEnd = text.length;
      return {
        from: blockStart + lineStart,
        to: blockStart + lineEnd,
        blockStart,
        blockEnd,
        isCodeLine: true,
      };
    }
    return { from: blockStart, to: blockEnd, blockStart, blockEnd, isCodeLine: false };
  }
  const lines = getAllLines(doc);
  const idx = getLineIndexAt(lines, pos);
  return idx >= 0 ? lines[idx] : null;
}

/** Enumerate characters and inline leaf nodes within a logical line `[line.from, line.to)`. */
export function getLineChars(doc: PMNode, line: LineRange): LineChar[] {
  if (line.from >= line.to) return [];
  const chars: LineChar[] = [];
  doc.nodesBetween(line.from, line.to, (node, pos) => {
    if (node.isText && node.text) {
      const startOff = Math.max(0, line.from - pos);
      const endOff = Math.min(node.text.length, line.to - pos);
      let i = startOff;
      while (i < endOff) {
        const code = node.text.charCodeAt(i);
        const size = i + 1 < endOff && isHighSurrogate(code) && isLowSurrogate(node.text.charCodeAt(i + 1)) ? 2 : 1;
        chars.push({ pos: pos + i, size, ch: node.text.slice(i, i + size), isLeaf: false });
        i += size;
      }
      return false;
    }
    if (node.isInline && node.isLeaf && pos >= line.from && pos + node.nodeSize <= line.to) {
      chars.push({ pos, size: node.nodeSize, ch: "\uFFFC", isLeaf: true });
      return false;
    }
    return true;
  });
  return chars;
}

/** Find the character index in `chars` at or immediately following `pos`. */
export function charIndexAt(chars: readonly LineChar[], pos: number): number {
  if (chars.length === 0) return 0;
  for (let i = 0; i < chars.length; i++) {
    if (pos < chars[i].pos + chars[i].size) return i;
  }
  return chars.length - 1;
}

/** Character size at `pos` within its line (1 for BMP/leaf, 2 for surrogate pair, 0 if at/past end). */
export function charSizeAt(doc: PMNode, pos: number): number {
  const line = getLineAt(doc, pos);
  if (!line || pos < line.from || pos >= line.to) return 0;
  const chars = getLineChars(doc, line);
  for (const c of chars) {
    if (pos >= c.pos && pos < c.pos + c.size) return c.size;
  }
  return 0;
}

/** Character size immediately before `pos` within its line (0 if at line start). */
export function charSizeBefore(doc: PMNode, pos: number): number {
  const line = getLineAt(doc, pos);
  if (!line || pos <= line.from) return 0;
  const chars = getLineChars(doc, line);
  for (let i = chars.length - 1; i >= 0; i--) {
    if (chars[i].pos < pos) return pos - chars[i].pos;
  }
  return 0;
}

/** Clamp a document position to a valid Normal-mode cursor position (on the last char, never past it). */
export function clampToNormalPos(doc: PMNode, pos: number): number {
  const line = getLineAt(doc, pos);
  if (!line) return Math.max(0, Math.min(pos, doc.content.size));
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return line.from;
  if (pos <= line.from) return chars[0].pos;
  const last = chars[chars.length - 1];
  if (pos >= last.pos) return last.pos;
  return chars[charIndexAt(chars, pos)].pos;
}

/** First non-whitespace character position on `line` (or `line.from` if blank). */
export function firstNonBlankPos(doc: PMNode, line: LineRange): number {
  const chars = getLineChars(doc, line);
  for (const c of chars) {
    if (!SPACE_RE.test(c.ch)) return c.pos;
  }
  return line.from;
}

/** Position of the last character on `line` (or `line.from` if empty). */
export function lastCharPos(doc: PMNode, line: LineRange): number {
  const chars = getLineChars(doc, line);
  return chars.length ? chars[chars.length - 1].pos : line.from;
}

/** Character column index (0-based) of `pos` on `line`. */
export function columnOfPos(doc: PMNode, line: LineRange, pos: number): number {
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return 0;
  if (pos >= line.to) return chars.length;
  return charIndexAt(chars, pos);
}

/** Map a 0-based character column back to a position on `line`. */
export function posAtColumn(doc: PMNode, line: LineRange, col: number): number {
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return line.from;
  const clamped = Math.max(0, Math.min(col, chars.length - 1));
  return chars[clamped].pos;
}

function charClass(ch: string, bigWord: boolean): 0 | 1 | 2 {
  if (SPACE_RE.test(ch)) return 0;
  if (bigWord) return 1;
  return WORD_RE.test(ch) ? 1 : 2;
}

/* -------------------------------------------------------------------------- */
/* Word motions                                                               */
/* -------------------------------------------------------------------------- */

function moveWordForward(
  doc: PMNode,
  pos: number,
  count: number,
  bigWord: boolean,
  forOperator: boolean,
  forChange: boolean,
): MotionResult {
  const lines = getAllLines(doc);
  let lineIdx = getLineIndexAt(lines, pos);
  if (lineIdx < 0) return { pos, inclusive: false, linewise: false };

  // Special case: Vim `cw` / `cW` on a non-whitespace char behaves like `ce` / `cE`.
  if (forChange) {
    const startLine = lines[lineIdx];
    const startChars = getLineChars(doc, startLine);
    if (startChars.length > 0) {
      const startIdx = charIndexAt(startChars, pos);
      if (charClass(startChars[startIdx].ch, bigWord) !== 0) {
        if (count === 1) {
          return moveWordEnd(doc, pos, 1, bigWord);
        }
        // For c{n}w (n > 1): advance n-1 words, then go to end of that word.
        const pre = moveWordForward(doc, pos, count - 1, bigWord, false, false);
        const preLine = getLineAt(doc, pre.pos);
        const preChars = preLine ? getLineChars(doc, preLine) : [];
        if (preChars.length > 0) {
          const preIdx = charIndexAt(preChars, pre.pos);
          if (charClass(preChars[preIdx].ch, bigWord) !== 0) {
            return moveWordEnd(doc, pre.pos, 1, bigWord);
          }
        }
        return { pos: pre.pos, inclusive: false, linewise: false };
      }
    }
  }

  let curPos = clampToNormalPos(doc, pos);

  for (let step = 0; step < count; step++) {
    const isLast = step === count - 1;
    const line = lines[lineIdx];
    const chars = getLineChars(doc, line);

    if (chars.length === 0) {
      if (lineIdx + 1 < lines.length) {
        lineIdx++;
        curPos = firstNonBlankPos(doc, lines[lineIdx]);
      }
      continue;
    }

    let i = charIndexAt(chars, curPos);
    const startCls = charClass(chars[i].ch, bigWord);

    // Skip current word/punctuation run.
    if (startCls !== 0) {
      while (i < chars.length && charClass(chars[i].ch, bigWord) === startCls) i++;
    }
    // Skip trailing whitespace on this line.
    while (i < chars.length && charClass(chars[i].ch, bigWord) === 0) i++;

    if (i < chars.length) {
      curPos = chars[i].pos;
    } else if (forOperator && isLast) {
      // Vim operator `dw` on the last word of a line stops at end-of-line instead of eating the next line.
      return { pos: line.to, inclusive: false, linewise: false };
    } else if (lineIdx + 1 < lines.length) {
      lineIdx++;
      const nextLine = lines[lineIdx];
      const nextChars = getLineChars(doc, nextLine);
      if (nextChars.length === 0) {
        curPos = nextLine.from;
      } else {
        let j = 0;
        while (j < nextChars.length && charClass(nextChars[j].ch, bigWord) === 0) j++;
        curPos = j < nextChars.length ? nextChars[j].pos : nextLine.from;
      }
    } else {
      // End of document.
      return forOperator
        ? { pos: line.to, inclusive: false, linewise: false }
        : { pos: chars[chars.length - 1].pos, inclusive: false, linewise: false };
    }
  }

  return { pos: curPos, inclusive: false, linewise: false };
}

function moveWordBackward(doc: PMNode, pos: number, count: number, bigWord: boolean): MotionResult {
  const lines = getAllLines(doc);
  let lineIdx = getLineIndexAt(lines, pos);
  if (lineIdx < 0) return { pos, inclusive: false, linewise: false };

  let curPos = clampToNormalPos(doc, pos);

  for (let step = 0; step < count; step++) {
    let line = lines[lineIdx];
    let chars = getLineChars(doc, line);
    let i = chars.length === 0 ? -1 : charIndexAt(chars, curPos) - 1;

    // Move across preceding lines while skipping whitespace.
    while (true) {
      while (i >= 0 && charClass(chars[i].ch, bigWord) === 0) i--;
      if (i >= 0) break;
      if (lineIdx === 0) {
        curPos = lines[0].from;
        return { pos: curPos, inclusive: false, linewise: false };
      }
      lineIdx--;
      line = lines[lineIdx];
      chars = getLineChars(doc, line);
      if (chars.length === 0) {
        curPos = line.from;
        break;
      }
      i = chars.length - 1;
    }

    if (chars.length === 0) continue;
    const cls = charClass(chars[i].ch, bigWord);
    while (i > 0 && charClass(chars[i - 1].ch, bigWord) === cls) i--;
    curPos = chars[i].pos;
  }

  return { pos: curPos, inclusive: false, linewise: false };
}

function moveWordEnd(doc: PMNode, pos: number, count: number, bigWord: boolean): MotionResult {
  const lines = getAllLines(doc);
  let lineIdx = getLineIndexAt(lines, pos);
  if (lineIdx < 0) return { pos, inclusive: true, linewise: false };

  let curPos = clampToNormalPos(doc, pos);

  for (let step = 0; step < count; step++) {
    let line = lines[lineIdx];
    let chars = getLineChars(doc, line);
    let i = chars.length === 0 ? 0 : charIndexAt(chars, curPos) + 1;

    while (true) {
      while (i < chars.length && charClass(chars[i].ch, bigWord) === 0) i++;
      if (i < chars.length) break;
      if (lineIdx + 1 >= lines.length) {
        curPos = chars.length ? chars[chars.length - 1].pos : line.from;
        return { pos: curPos, inclusive: true, linewise: false };
      }
      lineIdx++;
      line = lines[lineIdx];
      chars = getLineChars(doc, line);
      i = 0;
    }

    const cls = charClass(chars[i].ch, bigWord);
    while (i + 1 < chars.length && charClass(chars[i + 1].ch, bigWord) === cls) i++;
    curPos = chars[i].pos;
  }

  return { pos: curPos, inclusive: true, linewise: false };
}

function moveWordEndBackward(doc: PMNode, pos: number, count: number, bigWord: boolean): MotionResult {
  const lines = getAllLines(doc);
  let lineIdx = getLineIndexAt(lines, pos);
  if (lineIdx < 0) return { pos, inclusive: true, linewise: false };

  let curPos = clampToNormalPos(doc, pos);

  for (let step = 0; step < count; step++) {
    let line = lines[lineIdx];
    let chars = getLineChars(doc, line);
    let i = chars.length === 0 ? -1 : charIndexAt(chars, curPos);

    if (i >= 0) {
      const cls = charClass(chars[i].ch, bigWord);
      if (cls !== 0) {
        while (i >= 0 && charClass(chars[i].ch, bigWord) === cls) i--;
      }
    }

    while (true) {
      while (i >= 0 && charClass(chars[i].ch, bigWord) === 0) i--;
      if (i >= 0) break;
      if (lineIdx === 0) {
        return { pos: lines[0].from, inclusive: true, linewise: false };
      }
      lineIdx--;
      line = lines[lineIdx];
      chars = getLineChars(doc, line);
      i = chars.length - 1;
    }

    curPos = chars[i].pos;
  }

  return { pos: curPos, inclusive: true, linewise: false };
}

/* -------------------------------------------------------------------------- */
/* Inline find (f / F / t / T)                                                */
/* -------------------------------------------------------------------------- */

function findCharOnLine(doc: PMNode, pos: number, kind: FindKind, target: string, count: number): MotionResult | null {
  const line = getLineAt(doc, pos);
  if (!line) return null;
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return null;

  const startIdx = charIndexAt(chars, clampToNormalPos(doc, pos));
  const forward = kind === "f" || kind === "t";
  let found = -1;
  let hits = 0;

  if (forward) {
    for (let i = startIdx + 1; i < chars.length; i++) {
      if (chars[i].ch === target) {
        hits++;
        if (hits === count) {
          found = i;
          break;
        }
      }
    }
    if (found < 0) return null;
    const landIdx = kind === "t" ? found - 1 : found;
    if (landIdx < 0) return null;
    return { pos: chars[landIdx].pos, inclusive: true, linewise: false };
  } else {
    for (let i = startIdx - 1; i >= 0; i--) {
      if (chars[i].ch === target) {
        hits++;
        if (hits === count) {
          found = i;
          break;
        }
      }
    }
    if (found < 0) return null;
    const landIdx = kind === "T" ? found + 1 : found;
    if (landIdx >= chars.length) return null;
    return { pos: chars[landIdx].pos, inclusive: false, linewise: false };
  }
}

export function reverseFindKind(kind: FindKind): FindKind {
  switch (kind) {
    case "f":
      return "F";
    case "F":
      return "f";
    case "t":
      return "T";
    case "T":
      return "t";
  }
}

/* -------------------------------------------------------------------------- */
/* Bracket matching (%)                                                       */
/* -------------------------------------------------------------------------- */

const OPEN_TO_CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSE_TO_OPEN: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function matchBracket(doc: PMNode, pos: number): MotionResult | null {
  const lines = getAllLines(doc);
  const lineIdx = getLineIndexAt(lines, pos);
  if (lineIdx < 0) return null;

  const line = lines[lineIdx];
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return null;

  const startIdx = charIndexAt(chars, clampToNormalPos(doc, pos));
  // Vim's `%` searches forward on the current line for the first bracket if cursor isn't on one.
  let bracketIdx = -1;
  for (let i = startIdx; i < chars.length; i++) {
    if (OPEN_TO_CLOSE[chars[i].ch] || CLOSE_TO_OPEN[chars[i].ch]) {
      bracketIdx = i;
      break;
    }
  }
  if (bracketIdx < 0) return null;

  const ch = chars[bracketIdx].ch;
  const openTarget = OPEN_TO_CLOSE[ch];
  if (openTarget) {
    let depth = 1;
    for (let li = lineIdx; li < lines.length; li++) {
      const lc = li === lineIdx ? chars : getLineChars(doc, lines[li]);
      const start = li === lineIdx ? bracketIdx + 1 : 0;
      for (let i = start; i < lc.length; i++) {
        if (lc[i].ch === ch) depth++;
        else if (lc[i].ch === openTarget) {
          depth--;
          if (depth === 0) return { pos: lc[i].pos, inclusive: true, linewise: false };
        }
      }
    }
    return null;
  }

  const closeTarget = CLOSE_TO_OPEN[ch];
  if (closeTarget) {
    let depth = 1;
    for (let li = lineIdx; li >= 0; li--) {
      const lc = li === lineIdx ? chars : getLineChars(doc, lines[li]);
      const start = li === lineIdx ? bracketIdx - 1 : lc.length - 1;
      for (let i = start; i >= 0; i--) {
        if (lc[i].ch === ch) depth++;
        else if (lc[i].ch === closeTarget) {
          depth--;
          if (depth === 0) return { pos: lc[i].pos, inclusive: true, linewise: false };
        }
      }
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Visual wrapped line motions (gj / gk)                                      */
/* -------------------------------------------------------------------------- */

function moveVisualWrappedLine(
  doc: PMNode,
  view: EditorView | null,
  pos: number,
  delta: 1 | -1,
  count: number,
  goalColumn: number | null,
): MotionResult {
  if (view && typeof view.coordsAtPos === "function") {
    try {
      const curPos = clampToNormalPos(doc, pos);
      const rect = view.coordsAtPos(curPos);
      if (rect && (rect.bottom > rect.top || rect.left > 0 || rect.top > 0)) {
        const line = getLineAt(doc, curPos);
        if (line) {
          const chars = getLineChars(doc, line);
          const idx = charIndexAt(chars, curPos);
          const targetLeft = rect.left;
          const lineHeight = Math.max(8, rect.bottom - rect.top);
          // Group characters of this logical line into visual rows by vertical midpoint.
          const rows: { top: number; indices: number[] }[] = [];
          for (let i = 0; i < chars.length; i++) {
            const r = view.coordsAtPos(chars[i].pos);
            const mid = (r.top + r.bottom) / 2;
            const prev = rows[rows.length - 1];
            if (!prev || Math.abs(mid - prev.top) > lineHeight * 0.5) {
              rows.push({ top: mid, indices: [i] });
            } else {
              prev.indices.push(i);
            }
          }
          const curRowIdx = rows.findIndex((row) => row.indices.includes(idx));
          const targetRowIdx = curRowIdx + delta * count;
          if (curRowIdx >= 0 && targetRowIdx >= 0 && targetRowIdx < rows.length) {
            let bestIdx = rows[targetRowIdx].indices[0];
            let bestDist = Infinity;
            for (const ci of rows[targetRowIdx].indices) {
              const r = view.coordsAtPos(chars[ci].pos);
              const dist = Math.abs(r.left - targetLeft);
              if (dist < bestDist) {
                bestDist = dist;
                bestIdx = ci;
              }
            }
            return { pos: chars[bestIdx].pos, inclusive: false, linewise: false, goalColumn: undefined };
          }
        }
      }
    } catch {
      /* fall back to logical line motion */
    }
  }
  return moveVertical(doc, pos, delta * count, goalColumn);
}

/* -------------------------------------------------------------------------- */
/* Vertical & paragraph motions                                               */
/* -------------------------------------------------------------------------- */

function moveVertical(doc: PMNode, pos: number, delta: number, goalColumn: number | null): MotionResult {
  const lines = getAllLines(doc);
  const idx = getLineIndexAt(lines, pos);
  if (idx < 0) return { pos, inclusive: false, linewise: true };
  const curLine = lines[idx];
  const col = goalColumn ?? columnOfPos(doc, curLine, clampToNormalPos(doc, pos));
  const nextIdx = Math.max(0, Math.min(lines.length - 1, idx + delta));
  const nextLine = lines[nextIdx];
  const nextPos = col === Infinity ? lastCharPos(doc, nextLine) : posAtColumn(doc, nextLine, col);
  return { pos: nextPos, inclusive: false, linewise: true, goalColumn: col };
}

function moveParagraph(doc: PMNode, pos: number, forward: boolean, count: number): MotionResult {
  const lines = getAllLines(doc);
  let idx = getLineIndexAt(lines, pos);
  if (idx < 0) return { pos, inclusive: false, linewise: true };

  const isBlank = (i: number) => getLineChars(doc, lines[i]).every((c) => SPACE_RE.test(c.ch));

  for (let step = 0; step < count; step++) {
    if (forward) {
      if (idx >= lines.length - 1) break;
      let i = idx + 1;
      // If starting inside code lines or blank lines, jump to next blank line or next non-code block boundary.
      if (lines[idx].isCodeLine) {
        while (i < lines.length && isBlank(i)) i++;
        while (i < lines.length && !isBlank(i) && lines[i].blockStart === lines[idx].blockStart) i++;
        idx = Math.min(lines.length - 1, i);
      } else {
        // ProseMirror blocks are already paragraphs/headings/items; advance to next blank line or next block.
        while (i < lines.length && isBlank(i)) i++;
        if (i < lines.length && i > idx + 1) {
          idx = i;
        } else {
          // Jump to next empty line if one exists, otherwise next block.
          let nextBlank = -1;
          for (let j = idx + 1; j < lines.length; j++) {
            if (isBlank(j)) {
              nextBlank = j;
              break;
            }
          }
          idx = nextBlank >= 0 ? nextBlank : Math.min(lines.length - 1, idx + 1);
        }
      }
    } else {
      if (idx <= 0) break;
      let i = idx - 1;
      if (lines[idx].isCodeLine) {
        while (i > 0 && isBlank(i)) i--;
        while (i > 0 && !isBlank(i) && lines[i].blockStart === lines[idx].blockStart) i--;
        idx = Math.max(0, i);
      } else {
        let prevBlank = -1;
        for (let j = idx - 1; j >= 0; j--) {
          if (isBlank(j)) {
            prevBlank = j;
            break;
          }
        }
        idx = prevBlank >= 0 ? prevBlank : Math.max(0, idx - 1);
      }
    }
  }

  return { pos: lines[idx].from, inclusive: false, linewise: true };
}

/* -------------------------------------------------------------------------- */
/* Unified motion resolver                                                    */
/* -------------------------------------------------------------------------- */

export interface ResolveMotionOptions {
  /** Whether the motion is being resolved as the target of an operator (`d`, `c`, `y`). */
  forOperator?: boolean;
  /** Whether the active operator is `c` (enables Vim's `cw` -> `ce` behavior). */
  forChange?: boolean;
  /** Whether a numeric count was explicitly provided by the user (matters for `G` vs `5G`, `gg` vs `5gg`). */
  hasExplicitCount?: boolean;
  /** Current mark positions keyed by mark name. */
  marks?: Readonly<Record<string, number>>;
}

export function resolveMotion(
  doc: PMNode,
  view: EditorView | null,
  pos: number,
  spec: MotionSpec,
  count: number,
  goalColumn: number | null,
  opts: ResolveMotionOptions = {},
): MotionResult | null {
  const line = getLineAt(doc, pos);
  if (!line) return null;
  const curPos = clampToNormalPos(doc, pos);
  const forOperator = !!opts.forOperator;
  const forChange = !!opts.forChange;

  if (spec.kind === "find") {
    return findCharOnLine(doc, curPos, spec.findKind, spec.char, count);
  }

  if (spec.kind === "mark") {
    const raw = opts.marks?.[spec.mark];
    if (raw === undefined) return null;
    const safe = Math.max(0, Math.min(doc.content.size, raw));
    if (spec.linewise) {
      const targetLine = getLineAt(doc, safe);
      if (!targetLine) return null;
      return { pos: firstNonBlankPos(doc, targetLine), inclusive: false, linewise: true };
    }
    return { pos: clampToNormalPos(doc, safe), inclusive: false, linewise: false };
  }

  if (spec.kind === "g") {
    switch (spec.key) {
      case "g": {
        const lines = getAllLines(doc);
        if (lines.length === 0) return null;
        const targetIdx = opts.hasExplicitCount ? Math.max(0, Math.min(lines.length - 1, count - 1)) : 0;
        return { pos: firstNonBlankPos(doc, lines[targetIdx]), inclusive: false, linewise: true };
      }
      case "e":
        return moveWordEndBackward(doc, curPos, count, false);
      case "E":
        return moveWordEndBackward(doc, curPos, count, true);
      case "j":
        return moveVisualWrappedLine(doc, view, curPos, 1, count, goalColumn);
      case "k":
        return moveVisualWrappedLine(doc, view, curPos, -1, count, goalColumn);
      default:
        return null;
    }
  }

  if (spec.kind === "textobject") return null;

  switch (spec.key) {
    case "h":
    case "ArrowLeft": {
      const chars = getLineChars(doc, line);
      if (chars.length === 0) return { pos: line.from, inclusive: false, linewise: false };
      const idx = Math.max(0, charIndexAt(chars, curPos) - count);
      return { pos: chars[idx].pos, inclusive: false, linewise: false };
    }
    case "l":
    case "ArrowRight": {
      const chars = getLineChars(doc, line);
      if (chars.length === 0) return { pos: line.from, inclusive: false, linewise: false };
      const curIdx = charIndexAt(chars, curPos);
      if (forOperator && curIdx + count >= chars.length) {
        return { pos: line.to, inclusive: false, linewise: false };
      }
      const idx = Math.min(chars.length - 1, curIdx + count);
      return { pos: chars[idx].pos, inclusive: false, linewise: false };
    }
    case " ": {
      const lines = getAllLines(doc);
      let li = getLineIndexAt(lines, curPos);
      let p = curPos;
      for (let step = 0; step < count; step++) {
        const l = lines[li];
        const chars = getLineChars(doc, l);
        const idx = chars.length ? charIndexAt(chars, p) : -1;
        if (idx >= 0 && idx + 1 < chars.length) {
          p = chars[idx + 1].pos;
        } else if (li + 1 < lines.length) {
          li++;
          p = lines[li].from;
        } else {
          break;
        }
      }
      return { pos: p, inclusive: false, linewise: false };
    }
    case "Backspace": {
      const lines = getAllLines(doc);
      let li = getLineIndexAt(lines, curPos);
      let p = curPos;
      for (let step = 0; step < count; step++) {
        const l = lines[li];
        const chars = getLineChars(doc, l);
        const idx = chars.length ? charIndexAt(chars, p) : 0;
        if (idx > 0) {
          p = chars[idx - 1].pos;
        } else if (li > 0) {
          li--;
          p = lastCharPos(doc, lines[li]);
        } else {
          break;
        }
      }
      return { pos: p, inclusive: false, linewise: false };
    }
    case "j":
    case "ArrowDown":
      return moveVertical(doc, curPos, count, goalColumn);
    case "k":
    case "ArrowUp":
      return moveVertical(doc, curPos, -count, goalColumn);
    case "0":
    case "Home":
      return { pos: line.from, inclusive: false, linewise: false };
    case "^":
      return { pos: firstNonBlankPos(doc, line), inclusive: false, linewise: false };
    case "$":
    case "End": {
      const lines = getAllLines(doc);
      const idx = getLineIndexAt(lines, curPos);
      const targetLine = lines[Math.min(lines.length - 1, idx + count - 1)];
      const targetPos = forOperator ? targetLine.to : lastCharPos(doc, targetLine);
      return { pos: targetPos, inclusive: !forOperator, linewise: false, goalColumn: Infinity };
    }
    case "w":
      return moveWordForward(doc, curPos, count, false, forOperator, forChange);
    case "W":
      return moveWordForward(doc, curPos, count, true, forOperator, forChange);
    case "b":
      return moveWordBackward(doc, curPos, count, false);
    case "B":
      return moveWordBackward(doc, curPos, count, true);
    case "e":
      return moveWordEnd(doc, curPos, count, false);
    case "E":
      return moveWordEnd(doc, curPos, count, true);
    case "G": {
      const lines = getAllLines(doc);
      if (lines.length === 0) return null;
      const targetIdx = opts.hasExplicitCount
        ? Math.max(0, Math.min(lines.length - 1, count - 1))
        : lines.length - 1;
      return { pos: firstNonBlankPos(doc, lines[targetIdx]), inclusive: false, linewise: true };
    }
    case "{":
      return moveParagraph(doc, curPos, false, count);
    case "}":
      return moveParagraph(doc, curPos, true, count);
    case "%":
      return matchBracket(doc, curPos);
    case "+":
    case "Enter": {
      const lines = getAllLines(doc);
      const idx = getLineIndexAt(lines, curPos);
      const nextIdx = Math.min(lines.length - 1, idx + count);
      return { pos: firstNonBlankPos(doc, lines[nextIdx]), inclusive: false, linewise: true };
    }
    case "-": {
      const lines = getAllLines(doc);
      const idx = getLineIndexAt(lines, curPos);
      const prevIdx = Math.max(0, idx - count);
      return { pos: firstNonBlankPos(doc, lines[prevIdx]), inclusive: false, linewise: true };
    }
    case "Ctrl-d": {
      const jump = opts.hasExplicitCount ? count : 12;
      return moveVertical(doc, curPos, jump, goalColumn);
    }
    case "Ctrl-u": {
      const jump = opts.hasExplicitCount ? count : 12;
      return moveVertical(doc, curPos, -jump, goalColumn);
    }
    default:
      return null;
  }
}
