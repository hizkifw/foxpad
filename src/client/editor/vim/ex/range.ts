/**
 * Resolve parsed Ex ranges (`%`, `2,4`, `.+1`, `'a`, `/pat/`, ...) against the current ProseMirror
 * document's logical lines. All returned indices are 0-based and inclusive.
 */
import type { Node as PMNode } from "prosemirror-model";
import { clampToNormalPos, getAllLines, getLineIndexAt } from "../motions";
import { findSearchMatches } from "../search";
import type { LineRange } from "../types";
import { ExError, type ExAddress, type ExLineRange, type ExRange, type ExRangeContext } from "./types";

function validateLineIndex(index: number, lineCount: number): number {
  if (!Number.isFinite(index) || index < 0 || index >= lineCount) {
    throw new ExError("E16: Invalid range");
  }
  return index;
}

function resolveSearchLine(
  pattern: string,
  direction: "forward" | "backward",
  ctx: ExRangeContext,
  lines: readonly LineRange[],
  currentIndex: number,
  wholeWord: boolean,
): number {
  const matches = findSearchMatches(ctx.doc, pattern, wholeWord ? { wholeWord } : {});
  if (!matches.ok) throw new ExError(`Invalid pattern: ${pattern}`);
  if (matches.matches.length === 0) throw new ExError(`Pattern not found: ${pattern}`);
  const matchLines = matches.matches.map((pos) => getLineIndexAt(lines, pos));

  if (direction === "forward") {
    // Search starts on the line after the current one, wrapping around at the end.
    const next = matchLines.find((lineIndex) => lineIndex > currentIndex);
    return next ?? matchLines[0];
  }
  for (let i = matchLines.length - 1; i >= 0; i--) {
    if (matchLines[i] < currentIndex) return matchLines[i];
  }
  return matchLines[matchLines.length - 1];
}

function resolveAddress(
  address: ExAddress,
  ctx: ExRangeContext,
  lines: readonly LineRange[],
  currentIndex: number,
): number {
  let index: number;

  switch (address.kind) {
    case "current":
      index = currentIndex;
      break;
    case "last":
      index = lines.length - 1;
      break;
    case "line":
      if (!Number.isFinite(address.line) || address.line < 1) throw new ExError("E16: Invalid range");
      index = address.line - 1;
      break;
    case "mark": {
      const pos = ctx.marks[address.mark];
      if (pos === undefined) throw new ExError("E20: Mark not set");
      index = getLineIndexAt(lines, pos);
      break;
    }
    case "search": {
      const pattern = address.pattern || ctx.lastSearch?.query || "";
      if (!pattern) throw new ExError("E35: No previous regular expression");
      const wholeWord = !address.pattern && !!ctx.lastSearch?.wholeWord;
      index = resolveSearchLine(pattern, address.direction, ctx, lines, currentIndex, wholeWord);
      break;
    }
  }

  return validateLineIndex(index + (address.offset ?? 0), lines.length);
}

/** Resolve a parsed Ex range (or null for the current line) to inclusive line indices. */
export function resolveExRange(range: ExRange | null, ctx: ExRangeContext): ExLineRange {
  const lines = getAllLines(ctx.doc);
  if (lines.length === 0) throw new ExError("E16: Invalid range");

  const safePos = clampToNormalPos(ctx.doc, ctx.currentPos);
  const currentIndex = Math.max(0, getLineIndexAt(lines, safePos));

  if (!range) {
    return { startIndex: currentIndex, endIndex: currentIndex, explicit: false };
  }

  const startIndex = resolveAddress(range.start, ctx, lines, currentIndex);
  if (!range.end) {
    return { startIndex, endIndex: startIndex, explicit: true };
  }

  // `;` resolves the second address relative to the first line; `,` keeps the original line.
  const secondCurrentIndex = range.separator === ";" ? startIndex : currentIndex;
  const endIndex = resolveAddress(range.end, ctx, lines, secondCurrentIndex);

  if (startIndex > endIndex) throw new ExError("E16: Invalid range");
  return { startIndex, endIndex, explicit: true };
}

/** Convenience helper for tests/tools. */
export function lineCount(doc: PMNode): number {
  return getAllLines(doc).length;
}
