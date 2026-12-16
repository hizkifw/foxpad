/**
 * Schema-agnostic document search for Vim mode.
 *
 * Searches logical lines (the same lines `motions.ts` uses) with a JavaScript regular expression and maps
 * UTF-16 match offsets back to ProseMirror document positions, including surrogate pairs and inline leaves.
 */
import type { Node as PMNode } from "prosemirror-model";
import {
  charIndexAt,
  clampToNormalPos,
  getAllLines,
  getLineAt,
  getLineChars,
  type LineChar,
} from "./motions";
import type { VimSearchDirection } from "./types";

export interface WordAtPos {
  readonly word: string;
  readonly start: number;
}

export type SearchMatches = { readonly ok: true; readonly matches: number[] } | { readonly ok: false; readonly error: string };

const WORD_RE = /[\p{L}\p{N}_]/u;

function lineSearchText(doc: PMNode, chars: readonly LineChar[]): { text: string; positions: number[] } {
  let text = "";
  const positions: number[] = [];
  for (const c of chars) {
    const ch = c.isLeaf ? "\uFFFC" : c.ch;
    for (let i = 0; i < ch.length; i++) positions.push(c.pos);
    text += ch;
  }
  return { text, positions };
}

function isWordCharCodePoint(cp: number | undefined): boolean {
  if (cp === undefined) return false;
  return WORD_RE.test(String.fromCodePoint(cp));
}

function charBefore(text: string, index: number): number | undefined {
  if (index <= 0) return undefined;
  const prev = text.charCodeAt(index - 1);
  if (prev >= 0xdc00 && prev <= 0xdfff && index >= 2) return text.codePointAt(index - 2);
  return text.codePointAt(index - 1);
}

function hasWordBoundaries(text: string, start: number, end: number): boolean {
  return !isWordCharCodePoint(charBefore(text, start)) && !isWordCharCodePoint(text.codePointAt(end));
}

/**
 * Vim search flags: `\c` forces case-insensitive, `\C` forces case-sensitive. Otherwise searches are
 * case-insensitive by default.
 */
function parseCaseDirective(query: string): { pattern: string; caseSensitive: boolean } {
  let pattern = "";
  let directive: boolean | null = null;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (ch === "\\" && i + 1 < query.length) {
      const next = query[i + 1];
      if (next === "c" || next === "C") {
        directive = next === "C";
        i++;
        continue;
      }
      pattern += ch + next;
      i++;
      continue;
    }
    pattern += ch;
  }
  return { pattern, caseSensitive: directive === true };
}

/** Find every non-empty match of `query` in document order. */
export function findSearchMatches(
  doc: PMNode,
  query: string,
  options: { wholeWord?: boolean } = {},
): SearchMatches {
  if (!query) return { ok: true, matches: [] };
  const { pattern, caseSensitive } = parseCaseDirective(query);
  if (!pattern) return { ok: true, matches: [] };
  let re: RegExp;
  try {
    re = new RegExp(pattern, caseSensitive ? "gu" : "giu");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: reason };
  }

  const matches: number[] = [];
  const seen = new Set<number>();
  for (const line of getAllLines(doc)) {
    const chars = getLineChars(doc, line);
    if (chars.length === 0) continue;
    const { text, positions } = lineSearchText(doc, chars);
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m[0].length === 0) {
        // Avoid looping forever on zero-width patterns (e.g. `^`, `$`, `a*`).
        re.lastIndex = m.index + 1;
        continue;
      }
      const start = m.index;
      const end = start + m[0].length;
      if (options.wholeWord && !hasWordBoundaries(text, start, end)) continue;
      const pos = positions[start];
      if (pos !== undefined && !seen.has(pos)) {
        seen.add(pos);
        matches.push(pos);
      }
    }
  }
  return { ok: true, matches };
}

/** Pick the target match for a search starting at `pos`, wrapping around the document. */
export function pickSearchMatch(
  matches: readonly number[],
  pos: number,
  direction: VimSearchDirection,
  count: number,
): number | null {
  if (matches.length === 0) return null;
  const n = matches.length;
  const steps = Math.max(1, count);
  if (direction === "forward") {
    let idx = matches.findIndex((p) => p > pos);
    if (idx === -1) idx = 0;
    return matches[(idx + steps - 1) % n];
  }
  let idx = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (matches[i] < pos) {
      idx = i;
      break;
    }
  }
  if (idx === -1) idx = n - 1;
  return matches[(((idx - (steps - 1)) % n) + n) % n];
}

/** Word under (or after, when on whitespace) the cursor, used by `*` / `#`. */
export function wordAtPos(doc: PMNode, pos: number): WordAtPos | null {
  const line = getLineAt(doc, pos);
  if (!line) return null;
  const chars = getLineChars(doc, line);
  if (chars.length === 0) return null;

  let idx = charIndexAt(chars, clampToNormalPos(doc, pos));
  if (/\s/.test(chars[idx].ch)) {
    while (idx < chars.length && /\s/.test(chars[idx].ch)) idx++;
    if (idx >= chars.length) return null;
  }
  if (chars[idx].isLeaf || chars[idx].ch === "\uFFFC") return null;

  if (!WORD_RE.test(chars[idx].ch)) {
    // Punctuation runs (e.g. `++`) are searched as a literal character run.
    const ch = chars[idx].ch;
    let start = idx;
    let end = idx;
    while (start > 0 && chars[start - 1].ch === ch) start--;
    while (end + 1 < chars.length && chars[end + 1].ch === ch) end++;
    return { word: chars.slice(start, end + 1).map((c) => c.ch).join(""), start: chars[start].pos };
  }

  let start = idx;
  let end = idx;
  while (start > 0 && WORD_RE.test(chars[start - 1].ch)) start--;
  while (end + 1 < chars.length && WORD_RE.test(chars[end + 1].ch)) end++;
  return { word: chars.slice(start, end + 1).map((c) => c.ch).join(""), start: chars[start].pos };
}

/** Escape a literal string for use in a JavaScript regular expression. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
