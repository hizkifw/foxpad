/**
 * Schema-agnostic Vim text objects for the ProseMirror Vim plugin.
 *
 * Supports words (`iw`/`aw`, `iW`/`aW`), quoted strings, brackets/parentheses/braces,
 * and paragraphs (`ip`/`ap`).
 */
import type { Node as PMNode } from "prosemirror-model";
import {
  charIndexAt,
  clampToNormalPos,
  getAllLines,
  getLineAt,
  getLineChars,
  getLineIndexAt,
} from "./motions";

export interface TextObjectRange {
  /** Start document position of the object (inclusive). */
  readonly from: number;
  /** End document position of the object (exclusive). */
  readonly to: number;
  /** Whether the object should be treated linewise by operators/Visual mode. */
  readonly linewise: boolean;
}

const WORD_RE = /[\p{L}\p{N}_]/u;
const SPACE_RE = /\s/;

function charClass(ch: string, bigWord: boolean): 0 | 1 | 2 {
  if (SPACE_RE.test(ch)) return 0;
  if (bigWord) return 1;
  return WORD_RE.test(ch) ? 1 : 2;
}

function isBlankLine(doc: PMNode, line: ReturnType<typeof getAllLines>[number]): boolean {
  const chars = getLineChars(doc, line);
  return chars.every((c) => SPACE_RE.test(c.ch));
}

function resolveWord(doc: PMNode, pos: number, inner: boolean, bigWord: boolean): TextObjectRange | null {
  const line = getLineAt(doc, pos);
  if (!line) return null;
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return null;

  const idx = charIndexAt(chars, clampToNormalPos(doc, pos));
  const cls = charClass(chars[idx].ch, bigWord);
  let start = idx;
  let end = idx;

  if (cls !== 0) {
    while (start > 0 && charClass(chars[start - 1].ch, bigWord) === cls) start--;
    while (end + 1 < chars.length && charClass(chars[end + 1].ch, bigWord) === cls) end++;
    if (!inner) {
      // `aw` absorbs trailing whitespace; if there is none, absorb leading whitespace instead.
      if (end + 1 < chars.length && charClass(chars[end + 1].ch, bigWord) === 0) {
        while (end + 1 < chars.length && charClass(chars[end + 1].ch, bigWord) === 0) end++;
      } else if (start > 0 && charClass(chars[start - 1].ch, bigWord) === 0) {
        while (start > 0 && charClass(chars[start - 1].ch, bigWord) === 0) start--;
      }
    }
  } else {
    // Cursor on whitespace: select the run of whitespace.
    while (start > 0 && charClass(chars[start - 1].ch, bigWord) === 0) start--;
    while (end + 1 < chars.length && charClass(chars[end + 1].ch, bigWord) === 0) end++;
    if (!inner && end + 1 < chars.length) {
      const nextCls = charClass(chars[end + 1].ch, bigWord);
      while (end + 1 < chars.length && charClass(chars[end + 1].ch, bigWord) === nextCls) end++;
    }
  }

  return {
    from: chars[start].pos,
    to: chars[end].pos + chars[end].size,
    linewise: false,
  };
}

function resolveQuote(doc: PMNode, pos: number, inner: boolean, quote: string): TextObjectRange | null {
  const line = getLineAt(doc, pos);
  if (!line) return null;
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return null;

  const idx = charIndexAt(chars, clampToNormalPos(doc, pos));
  const quoteIndices: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i].ch !== quote) continue;
    if (i > 0 && chars[i - 1].ch === "\\") continue;
    quoteIndices.push(i);
  }

  const pairs: { open: number; close: number }[] = [];
  for (let i = 0; i + 1 < quoteIndices.length; i += 2) {
    pairs.push({ open: quoteIndices[i], close: quoteIndices[i + 1] });
  }
  if (pairs.length === 0) return null;

  let pair = pairs.find((p) => p.open <= idx && idx <= p.close);
  if (!pair) pair = pairs.find((p) => p.open > idx);
  if (!pair) return null;

  if (inner) {
    const openChar = chars[pair.open];
    const from = openChar.pos + openChar.size;
    const to = pair.close > pair.open ? chars[pair.close].pos : from;
    if (to < from) return null;
    return { from, to, linewise: false };
  }

  const closeChar = chars[pair.close];
  return {
    from: chars[pair.open].pos,
    to: closeChar.pos + closeChar.size,
    linewise: false,
  };
}

interface FlatChar {
  readonly pos: number;
  readonly size: number;
  readonly ch: string;
}

function flattenDocChars(doc: PMNode): FlatChar[] {
  const out: FlatChar[] = [];
  for (const line of getAllLines(doc)) {
    for (const c of getLineChars(doc, line)) out.push({ pos: c.pos, size: c.size, ch: c.ch });
  }
  return out;
}

function resolveBracket(
  doc: PMNode,
  pos: number,
  inner: boolean,
  open: string,
  close: string,
): TextObjectRange | null {
  const chars = flattenDocChars(doc);
  if (chars.length === 0) return null;

  const stack: number[] = [];
  const pairs: { open: number; close: number }[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i].ch === open) stack.push(i);
    else if (chars[i].ch === close && stack.length > 0) {
      pairs.push({ open: stack.pop()!, close: i });
    }
  }
  if (pairs.length === 0) return null;

  // Find the tightest pair enclosing the cursor; otherwise search forward for the next pair.
  const cursor = clampToNormalPos(doc, pos);
  let target: { open: number; close: number } | null = null;
  for (const p of pairs) {
    const openPos = chars[p.open].pos;
    const closePos = chars[p.close].pos;
    if (openPos <= cursor && cursor <= closePos) {
      if (!target || openPos > chars[target.open].pos) target = p;
    }
  }
  if (!target) {
    for (const p of pairs) {
      const openPos = chars[p.open].pos;
      if (openPos >= cursor && (!target || openPos < chars[target.open].pos)) target = p;
    }
  }
  if (!target) return null;

  const openChar = chars[target.open];
  const closeChar = chars[target.close];
  if (inner) {
    const from = openChar.pos + openChar.size;
    const to = closeChar.pos;
    if (to < from) return null;
    return { from, to, linewise: false };
  }
  return {
    from: openChar.pos,
    to: closeChar.pos + closeChar.size,
    linewise: false,
  };
}

function resolveParagraph(doc: PMNode, pos: number, inner: boolean): TextObjectRange | null {
  const lines = getAllLines(doc);
  const idx = getLineIndexAt(lines, pos);
  if (idx < 0) return null;

  let start = idx;
  let end = idx;
  if (!inner) {
    if (end + 1 < lines.length && isBlankLine(doc, lines[end + 1])) {
      end++;
    } else if (start > 0 && isBlankLine(doc, lines[start - 1])) {
      start--;
    }
  }
  return {
    from: lines[start].from,
    to: lines[end].to,
    linewise: true,
  };
}

/** Resolve a Vim text object (`iw`, `a"`, `i(`, `ap`, ...) at `pos`. */
export function resolveTextObject(
  doc: PMNode,
  pos: number,
  inner: boolean,
  object: string,
): TextObjectRange | null {
  switch (object) {
    case "w":
      return resolveWord(doc, pos, inner, false);
    case "W":
      return resolveWord(doc, pos, inner, true);
    case '"':
    case "'":
    case "`":
      return resolveQuote(doc, pos, inner, object);
    case "(":
    case ")":
    case "b":
      return resolveBracket(doc, pos, inner, "(", ")");
    case "[":
    case "]":
      return resolveBracket(doc, pos, inner, "[", "]");
    case "{":
    case "}":
    case "B":
      return resolveBracket(doc, pos, inner, "{", "}");
    case "<":
    case ">":
      return resolveBracket(doc, pos, inner, "<", ">");
    case "p":
      return resolveParagraph(doc, pos, inner);
    default:
      return null;
  }
}
