/**
 * Parser for Vim Ex command lines: `[range]name[!] [args]`.
 *
 * Parsing is intentionally separate from execution. Commands receive the raw `args` string and
 * decide their own argument grammar (e.g. `:s/pat/repl/flags` parses its own delimiter).
 */
import { ExError, type ExAddress, type ExParsedLine, type ExRange } from "./types";

const ADDRESS_START = /[0-9.$'\/?%+\-]/;

function skipSpaces(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  return pos;
}

const REGEX_META = /[\\^$.*+?()[\]{}|]/;

function parseSearchPattern(
  text: string,
  start: number,
): { pattern: string; direction: "forward" | "backward"; next: number } {
  const delimiter = text[start];
  const direction = delimiter === "?" ? "backward" : "forward";
  let i = start + 1;
  let pattern = "";
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === delimiter) {
        // A delimiter that is also a regex metacharacter (e.g. `?`) must stay escaped.
        pattern += REGEX_META.test(delimiter) ? `\\${delimiter}` : delimiter;
      } else {
        pattern += `\\${next}`;
      }
      i += 2;
      continue;
    }
    if (ch === delimiter) {
      return { pattern, direction, next: i + 1 };
    }
    pattern += ch;
    i++;
  }
  throw new ExError("E16: Invalid range");
}

function parseAddress(text: string, start: number): { address: ExAddress; next: number } {
  let pos = start;
  let base: ExAddress | null = null;
  const ch = text[pos];

  if (ch !== undefined && /[0-9]/.test(ch)) {
    let digits = "";
    while (pos < text.length && /[0-9]/.test(text[pos])) digits += text[pos++];
    base = { kind: "line", line: parseInt(digits, 10) };
  } else if (ch === ".") {
    pos++;
    base = { kind: "current" };
  } else if (ch === "$") {
    pos++;
    base = { kind: "last" };
  } else if (ch === "'") {
    pos++;
    const mark = text[pos];
    if (!mark) throw new ExError("E16: Invalid range");
    pos++;
    base = { kind: "mark", mark };
  } else if (ch === "/" || ch === "?") {
    const parsed = parseSearchPattern(text, pos);
    base = { kind: "search", pattern: parsed.pattern, direction: parsed.direction };
    pos = parsed.next;
  }

  let offset = 0;
  while (pos < text.length) {
    const signChar = text[pos];
    if (signChar !== "+" && signChar !== "-") break;
    const sign = signChar === "-" ? -1 : 1;
    pos++;
    const afterSign = skipSpaces(text, pos);
    let digits = "";
    let scan = afterSign;
    while (scan < text.length && /[0-9]/.test(text[scan])) digits += text[scan++];
    const amount = digits ? parseInt(digits, 10) : 1;
    offset += sign * amount;
    pos = scan;
  }

  if (!base) {
    if (offset !== 0) return { address: { kind: "current", offset }, next: pos };
    throw new ExError("E16: Invalid range");
  }
  if (offset !== 0) base = { ...base, offset };
  return { address: base, next: pos };
}

function parseRangePrefix(text: string, start: number): { range: ExRange; next: number } | null {
  let pos = skipSpaces(text, start);
  if (pos >= text.length || !ADDRESS_START.test(text[pos])) return null;

  if (text[pos] === "%") {
    return {
      range: {
        start: { kind: "line", line: 1 },
        end: { kind: "last" },
        separator: ",",
      },
      next: pos + 1,
    };
  }

  const first = parseAddress(text, pos);
  pos = skipSpaces(text, first.next);
  const sep = text[pos];
  if (sep !== "," && sep !== ";") {
    return {
      range: { start: first.address, end: null, separator: null },
      next: first.next,
    };
  }

  pos++;
  const second = parseAddress(text, skipSpaces(text, pos));
  return {
    range: { start: first.address, end: second.address, separator: sep },
    next: second.next,
  };
}

/** Parse just a range expression (used by tests and future completion/help tooling). */
export function parseExRange(input: string): ExRange {
  const text = input.trim();
  if (!text) throw new ExError("E16: Invalid range");
  const parsed = parseRangePrefix(text, 0);
  if (!parsed || skipSpaces(text, parsed.next) !== text.length) throw new ExError("E16: Invalid range");
  return parsed.range;
}

/**
 * Parse a command-line string (without the leading `:`).
 * Returns null for an empty/whitespace-only line.
 */
export function parseExLine(input: string): ExParsedLine | null {
  const text = input.replace(/^\s+/, "");
  if (!text.trim()) return null;

  let pos = 0;
  let range: ExRange | null = null;
  const parsedRange = parseRangePrefix(text, pos);
  if (parsedRange) {
    range = parsedRange.range;
    pos = skipSpaces(text, parsedRange.next);
  }

  if (pos >= text.length) {
    if (range) return { raw: input, range, name: "", bang: false, args: "" };
    throw new ExError("E16: Invalid range");
  }

  let name = "";
  const first = text[pos];
  if (/[A-Za-z]/.test(first)) {
    while (pos < text.length && /[A-Za-z]/.test(text[pos])) name += text[pos++];
  } else if ("&~=@!<>".includes(first)) {
    name = first;
    pos++;
  } else {
    throw new ExError(`E492: Not an editor command: ${text.trim()}`);
  }

  let bang = false;
  if (text[pos] === "!") {
    bang = true;
    pos++;
  }

  const args = text.slice(pos).replace(/^\s+/, "");
  return { raw: input, range, name, bang, args };
}
