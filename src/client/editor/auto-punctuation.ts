/**
 * Auto Punctuation Formatting (Google Docs style): smart quotes, dashes, ellipsis, arrows, math
 * symbols and common fractions. Toggleable at runtime and disabled by default.
 *
 * Every rule is built with `{ inCode: false, inCodeMark: false }`, so prosemirror-inputrules skips
 * code blocks and inline code on its own, and each replacement is recorded as undoable: Backspace
 * (`undoInputRule`) immediately after a replacement restores the typed ASCII.
 */
import { InputRule, inputRules } from "prosemirror-inputrules";
import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

export const autoPunctuationKey = new PluginKey<boolean>("fp-auto-punctuation");

export function isAutoPunctuationEnabled(state: EditorState): boolean {
  return autoPunctuationKey.getState(state) === true;
}

/** Toggles the feature without touching the document (no docChanged, nothing added to history). */
export function setAutoPunctuationEnabled(view: EditorView, enabled: boolean): void {
  if (isAutoPunctuationEnabled(view.state) === enabled) return;
  view.dispatch(view.state.tr.setMeta(autoPunctuationKey, enabled).setMeta("addToHistory", false));
}

const RULE_OPTIONS = { inCode: false, inCodeMark: false } as const;

/** Defensive check on top of the library's own: never rewrite text carrying an inline code mark. */
function touchesInlineCode(state: EditorState, from: number, to: number): boolean {
  const code = state.schema.marks.code;
  if (!code) return false;
  const stored = state.storedMarks;
  if (stored && stored.some((m) => m.type === code)) return true;
  if (!stored && state.selection.empty && code.isInSet(state.selection.$from.marks())) return true;
  return from < to && state.doc.rangeHasMark(from, to, code);
}

/** True when `start` is the very beginning of a paragraph (so `---` can still become an <hr>). */
function atParagraphStart(state: EditorState, start: number): boolean {
  const $start = state.doc.resolve(start);
  return start === $start.start() && $start.parent.type.name === "paragraph";
}

type Guard = (state: EditorState, start: number, end: number) => boolean;

/**
 * Replaces `match[group]` (or the whole match when `group` is 0) with `replacement`, keeping any
 * text matched after the group. Mirrors prosemirror-inputrules' `stringHandler`, including the
 * cut-off case where the group starts inside the not-yet-inserted typed text.
 */
function rule(regexp: RegExp, replacement: string, group = 0, guard?: Guard): InputRule {
  return new InputRule(
    regexp,
    (state: EditorState, match: RegExpMatchArray, start: number, end: number): Transaction | null => {
      if (!isAutoPunctuationEnabled(state)) return null;
      if (guard && !guard(state, start, end)) return null;
      let insert = replacement;
      let from = start;
      const target = group ? match[group] : undefined;
      if (target) {
        const offset = match[0].lastIndexOf(target);
        insert += match[0].slice(offset + target.length);
        from = start + offset;
        const cutOff = from - end;
        if (cutOff > 0) {
          insert = match[0].slice(offset - cutOff, offset) + insert;
          from = end;
        }
      }
      if (touchesInlineCode(state, Math.min(from, end), end)) return null;
      return state.tr.insertText(insert, from, end);
    },
    RULE_OPTIONS,
  );
}

const notAtParagraphStart: Guard = (state, start) => !atParagraphStart(state, start);

/** True for an apostrophe (`it’s`) rather than a single closing quote. */
function isApostrophe(text: string, index: number): boolean {
  const before = text[index - 1] ?? "";
  const after = text[index + 1] ?? "";
  return /\w/.test(before) && /\w/.test(after);
}

/** True when the text before `end` in the current block has an unclosed quote of this kind. */
function hasOpenQuote(state: EditorState, end: number, open: string, close: string, skipApostrophes = false): boolean {
  const $pos = state.doc.resolve(end);
  const text = $pos.parent.textBetween(0, $pos.parentOffset);
  let balance = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === open) balance++;
    else if (ch === close && !(skipApostrophes && isApostrophe(text, i)) && balance > 0) balance--;
  }
  return balance > 0;
}

/** After a dash, a quote closes an existing quotation instead of opening a new one. */
const dashQuoteCloses = (open: string, close: string, skipApostrophes = false): Guard => (state, _start, end) =>
  !hasOpenQuote(state, end, open, close, skipApostrophes);

/** Characters after which a quote opens rather than closes (dashes handled separately). */
const OPENERS = "(?:^|[\\s\\{\\[\\(\\<'\"\\u2018\\u201C])";
/** Trailing delimiter that confirms a fraction (so dates like 1/2026 and URLs stay untouched). */
const FRACTION = (frac: string) => new RegExp(`(?:^|[\\s(])(${frac.replace("/", "\\/")})([\\s.,;:!?)])$`);

function buildRules(): InputRule[] {
  return [
    // Dashes. `--` at the start of a paragraph is left alone so a third `-` still makes an <hr>.
    rule(/\u2013-$/, "\u2014"),
    rule(/---$/, "\u2014", 0, notAtParagraphStart),
    rule(/--$/, "\u2013", 0, notAtParagraphStart),

    // Ellipsis.
    rule(/\.\.\.$/, "\u2026"),

    // Arrows (chained/longer forms first).
    rule(/\u2190>$/, "\u2194"),
    rule(/<->$/, "\u2194"),
    rule(/\u2264>$/, "\u21D4"),
    rule(/<=>$/, "\u21D4"),
    rule(/\u2013>$/, "\u2192"),
    rule(/-->$/, "\u2192"),
    rule(/->$/, "\u2192"),
    rule(/<--$/, "\u2190"),
    rule(/<-$/, "\u2190"),
    rule(/==>$/, "\u21D2"),
    rule(/=>$/, "\u21D2"),

    // Math & symbols.
    rule(/!=$/, "\u2260"),
    rule(/<=$/, "\u2264"),
    rule(/>=$/, "\u2265"),
    rule(/\+-$/, "\u00B1"),
    rule(/\(c\)$/i, "\u00A9"),
    rule(/\(r\)$/i, "\u00AE"),
    rule(/\(tm\)$/i, "\u2122"),

    // Smart quotes: opening before closing; only the quote character is replaced.
    // After a dash the quote closes when a matching opening quote is already open (`“Wait—”`),
    // otherwise it opens (`—"hi"`).
    rule(/(?:\u2013|\u2014)(")$/, "\u201C", 1, dashQuoteCloses("\u201C", "\u201D")),
    rule(new RegExp(`${OPENERS}(")$`), "\u201C", 1),
    rule(/"$/, "\u201D"),
    rule(/(?:\u2013|\u2014)(')$/, "\u2018", 1, dashQuoteCloses("\u2018", "\u2019", true)),
    rule(new RegExp(`${OPENERS}(')$`), "\u2018", 1),
    rule(/'$/, "\u2019"),

    // Fractions, confirmed by a trailing delimiter which is preserved.
    rule(FRACTION("1/2"), "\u00BD", 1),
    rule(FRACTION("1/4"), "\u00BC", 1),
    rule(FRACTION("3/4"), "\u00BE", 1),
  ];
}

export function autoPunctuationPlugins(enabled = false): Plugin[] {
  const state = new Plugin<boolean>({
    key: autoPunctuationKey,
    state: {
      init: () => enabled,
      apply(tr, prev) {
        const meta: unknown = tr.getMeta(autoPunctuationKey);
        return typeof meta === "boolean" ? meta : prev;
      },
    },
  });
  return [state, inputRules({ rules: buildRules() })];
}
