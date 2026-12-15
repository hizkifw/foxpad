/**
 * GFM <-> ProseMirror conversion.
 *
 * Parsing: markdown-it (CommonMark + GFM tables + strikethrough, html disabled, no images) plus a small
 * core rule that turns bullet lists containing `- [ ]` / `- [x]` items into dedicated task_list/task_item
 * tokens and wraps table cell inline content in paragraph tokens (cells are `paragraph` in the schema).
 *
 * Mixed lists (`- [ ] a` + `- b`): a task_list may hold plain list_items next to task_items, so both
 * kinds survive a round trip unchanged and the checkboxes stay interactive. A bullet list becomes a
 * task_list as soon as one of its items is a task.
 *
 * Serializing: a MarkdownSerializer producing canonical GFM: `-` bullets, `1.` ordered lists, `**`/`*`/`~~`,
 * fenced code with info string, `---` rules, pipe tables with a `| --- |` / `| :---: |` delimiter row
 * (cell `align` attr). Plain text is escaped so it cannot turn into markup when re-parsed (or when the
 * exported file is rendered by another GFM implementation): emphasis/code/link chars, block markers at the
 * start of a line (`#`, `>`, `-`, `+`, `1.`, `1)`), entity references (`&amp;`), raw-HTML/autolink openers
 * (`<div>`, `<http://…>`), and an ATX closing `#` sequence at the end of a heading. Leading whitespace at
 * the start of a line is dropped (markdown-it strips it on parse; kept, 4+ spaces would become code).
 *
 * Known limitations (lossy by design, the schema has no node for them): YAML front matter (parsed as an
 * `---` rule + text), images (degrade to `![alt]` text + link), code-span edge padding, trailing blank
 * lines inside code blocks, consecutive/whitespace-only empty paragraphs (collapsed), raw HTML (kept as
 * escaped text).
 */
import MarkdownIt from "markdown-it";
import type { StateCore, Token } from "markdown-it";
import type { Mark, Node as PMNode } from "prosemirror-model";
import {
  MarkdownParser,
  MarkdownSerializer,
  MarkdownSerializerState,
  defaultMarkdownSerializer,
  type ParseSpec,
} from "prosemirror-markdown";
import { cleanLanguage, schema } from "./schema";

// ---------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------

const TASK_RE = /^\[([ xX])\](?=\s|$)\s?/;

/** Find the matching close token index for every open token. */
function matchPairs(tokens: Token[]): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  tokens.forEach((t, i) => {
    if (t.nesting === 1) stack.push(i);
    else if (t.nesting === -1) {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, i);
    }
  });
  return pairs;
}

function stripInlinePrefix(inline: Token, count: number): void {
  inline.content = inline.content.slice(count);
  const children = inline.children ?? [];
  let remaining = count;
  while (remaining > 0 && children.length) {
    const first = children[0];
    if (first.type !== "text") break;
    if (first.content.length <= remaining) {
      remaining -= first.content.length;
      children.shift();
    } else {
      first.content = first.content.slice(remaining);
      remaining = 0;
    }
  }
  // Drop a softbreak left at the very start (e.g. "- [ ]\n  text").
  if (children[0]?.type === "softbreak") children.shift();
}

function taskListRule(state: StateCore): void {
  const tokens = state.tokens;
  const pairs = matchPairs(tokens);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== "bullet_list_open") continue;
    const close = pairs.get(i);
    if (close === undefined) continue;
    const items: { open: number; close: number; match: RegExpExecArray | null }[] = [];
    let ok = true;
    for (let j = i + 1; j < close; ) {
      const itemClose = pairs.get(j);
      if (tokens[j].type !== "list_item_open" || itemClose === undefined) {
        ok = false;
        break;
      }
      const para = tokens[j + 1];
      const inline = tokens[j + 2];
      const m = para?.type === "paragraph_open" && inline?.type === "inline" ? TASK_RE.exec(inline.content) : null;
      items.push({ open: j, close: itemClose, match: m });
      j = itemClose + 1;
    }
    if (!ok || !items.some((item) => item.match)) continue;
    tokens[i].type = "task_list_open";
    tokens[close].type = "task_list_close";
    for (const item of items) {
      if (!item.match) continue; // plain item inside a task list stays a list_item
      tokens[item.open].type = "task_item_open";
      tokens[item.open].attrSet("data-checked", item.match[1] === " " ? "false" : "true");
      tokens[item.close].type = "task_item_close";
      stripInlinePrefix(tokens[item.open + 2], item.match[0].length);
    }
  }
}

/** Wrap the inline content of each th/td in paragraph tokens (schema cells contain one paragraph). */
function tableCellParagraphRule(state: StateCore): void {
  const out: Token[] = [];
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    if (t.type === "inline" && prev && (prev.type === "th_open" || prev.type === "td_open")) {
      const open = new state.Token("paragraph_open", "p", 1);
      const close = new state.Token("paragraph_close", "p", -1);
      out.push(open, t, close);
    } else {
      out.push(t);
    }
  }
  state.tokens = out;
}

let cachedParser: MarkdownParser | null = null;

function getParser(): MarkdownParser {
  if (!cachedParser) {
    const md = new MarkdownIt("default", { html: false, linkify: false, typographer: false, breaks: false });
    md.disable(["image"]);
    md.core.ruler.push("fp_task_lists", taskListRule);
    md.core.ruler.push("fp_table_cells", tableCellParagraphRule);
    cachedParser = new MarkdownParser(schema, md, parseSpec);
  }
  return cachedParser;
}

function listIsTight(tokens: ArrayLike<{ type: string; hidden: boolean }>, i: number): boolean {
  while (++i < tokens.length) {
    if (tokens[i].type !== "list_item_open" && tokens[i].type !== "task_item_open") return tokens[i].hidden;
  }
  return false;
}

function alignFromToken(tok: Token): string | null {
  const m = /text-align:\s*(left|center|right)/.exec(String(tok.attrGet("style") ?? ""));
  return m ? m[1] : null;
}

const parseSpec: Record<string, ParseSpec> = {
  blockquote: { block: "blockquote" },
  paragraph: { block: "paragraph" },
  list_item: { block: "list_item" },
  bullet_list: { block: "bullet_list", getAttrs: (_t, tokens, i) => ({ tight: listIsTight(tokens, i) }) },
  ordered_list: {
    block: "ordered_list",
    getAttrs: (tok, tokens, i) => ({ order: +(tok.attrGet("start") ?? 1) || 1, tight: listIsTight(tokens, i) }),
  },
  task_list: { block: "task_list", getAttrs: (_t, tokens, i) => ({ tight: listIsTight(tokens, i) }) },
  task_item: { block: "task_item", getAttrs: (tok) => ({ checked: tok.attrGet("data-checked") === "true" }) },
  heading: { block: "heading", getAttrs: (tok) => ({ level: +tok.tag.slice(1) }) },
  code_block: { block: "code_block", noCloseToken: true },
  fence: { block: "code_block", getAttrs: (tok) => ({ language: cleanLanguage(tok.info) }), noCloseToken: true },
  hr: { node: "horizontal_rule" },
  hardbreak: { node: "hard_break" },
  table: { block: "table" },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: "table_row" },
  th: { block: "table_header", getAttrs: (tok) => ({ align: alignFromToken(tok) }) },
  td: { block: "table_cell", getAttrs: (tok) => ({ align: alignFromToken(tok) }) },
  em: { mark: "em" },
  strong: { mark: "strong" },
  s: { mark: "strike" },
  link: {
    mark: "link",
    getAttrs: (tok) => ({ href: tok.attrGet("href") ?? "", title: tok.attrGet("title") || null }),
  },
  code_inline: { mark: "code", noCloseToken: true },
};

export function parseMarkdown(markdown: string): PMNode {
  const doc = getParser().parse(markdown.replace(/\r\n?/g, "\n"));
  // An empty markdown string yields an empty doc; give it a paragraph so it is valid for editing.
  if (doc.childCount === 0) return schema.topNodeType.createAndFill()!;
  return doc;
}

// ---------------------------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------------------------

type NodeSerializer = (state: MarkdownSerializerState, node: PMNode, parent: PMNode, index: number) => void;
/** Serializer state plus the (runtime-public, typed-internal) fields we rely on. */
type CellState = MarkdownSerializerState & {
  /** Single-line context (table cell, heading): hard breaks degrade to a space. */
  fpInTableCell?: boolean;
  inAutolink?: boolean;
  inlineContext?: { text: string; start: boolean } | null;
  out: string;
};

const ENTITY_RE = /&(?=#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[A-Za-z][A-Za-z0-9]{1,31};)/g;

/**
 * Escape plain text so it re-parses as the same text. `lineStart`: the text begins a line of output
 * (start of the block, or right after a hard break), where block syntax is recognised.
 */
export function escapeMarkdownText(str: string, lineStart: boolean, afterBreak = false): string {
  str = str.replace(/[`*\\~[\]_]/g, (m, i: number) =>
    m === "_" && i > 0 && i + 1 < str.length && /\w/.test(str[i - 1]) && /\w/.test(str[i + 1]) ? m : "\\" + m,
  );
  // Entity references would be decoded; `<` + letter / `/` / `!` / `?` opens raw HTML or an autolink.
  str = str.replace(ENTITY_RE, "\\&").replace(/<(?=[A-Za-z/!?])/g, "\\<");
  if (lineStart) {
    str = str
      .replace(/^[ \t]+/, "")
      .replace(/^([-+>]|#{1,6}(?=[ \t]|$))/, "\\$1")
      .replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, "$1\\$2");
    // After a hard break a `===` / `---` line would turn the paragraph into a setext heading.
    if (afterBreak) str = str.replace(/^=/, "\\=");
  }
  return str;
}

/**
 * Link destination that re-parses to the same href. Mirrors markdown-it's own normalisation (mdurl.encode:
 * percent-encode everything outside the URL-safe set, keep existing `%XX` escapes), so whitespace, `<`, `>`,
 * backslashes, control chars and non-ASCII are encoded and the output is stable on the first round trip;
 * parentheses are backslash-escaped so unbalanced ones cannot end the destination early.
 */
export function linkDestination(href: string): string {
  let out = "";
  for (let i = 0; i < href.length; i++) {
    const ch = href[i];
    if (URL_SAFE_RE.test(ch)) out += ch === "(" || ch === ")" ? "\\" + ch : ch;
    else if (ch === "%" && /^[0-9a-fA-F]{2}$/.test(href.slice(i + 1, i + 3))) out += ch;
    else {
      const code = href.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < href.length) {
        const next = href.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += encodeURIComponent(ch + href[++i]);
          continue;
        }
      }
      out += code >= 0xd800 && code <= 0xdfff ? "%EF%BF%BD" : encodeURIComponent(ch);
    }
  }
  return out;
}

const URL_SAFE_RE = /[A-Za-z0-9;/?:@&=+$,\-_.!~*'()#]/;

const AUTOLINK_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\u0000-\u0020]*$/;

const base = defaultMarkdownSerializer;

/**
 * Adjacent lists of the same kind would merge when re-parsed; alternate the bullet / delimiter so
 * consecutive sibling lists stay separate.
 */
function bulletFor(parent: PMNode, index: number): string {
  let alt = false;
  for (let i = index - 1; i >= 0; i--) {
    const t = parent.child(i).type.name;
    if (t !== "bullet_list" && t !== "task_list") break;
    alt = !alt;
  }
  return alt ? "*" : "-";
}

function orderedDelimFor(parent: PMNode, index: number): string {
  let alt = false;
  for (let i = index - 1; i >= 0; i--) {
    if (parent.child(i).type.name !== "ordered_list") break;
    alt = !alt;
  }
  return alt ? ")" : ".";
}

/**
 * renderList inserts two blank lines between same-type sibling lists (to force a break); we
 * alternate markers instead, so a single blank line is enough.
 */
function separateSiblingList(state: MarkdownSerializerState, node: PMNode): void {
  const internal = state as unknown as { closed: PMNode | null; flushClose(size?: number): void };
  if (internal.closed && internal.closed.type === node.type) internal.flushClose(2);
}

let serializer: MarkdownSerializer;
// The constructor is marked @internal in the typings but is public at runtime.
const StateCtor = MarkdownSerializerState as unknown as new (
  nodes: MarkdownSerializer["nodes"],
  marks: MarkdownSerializer["marks"],
  options: object,
) => MarkdownSerializerState;

function renderCell(cell: PMNode): string {
  const parts: string[] = [];
  cell.forEach((child) => {
    const s = new StateCtor(serializer.nodes, serializer.marks, { tightLists: true }) as CellState;
    s.fpInTableCell = true;
    if (child.isTextblock) s.renderInline(child);
    else s.text(child.textContent);
    parts.push((s as unknown as { out: string }).out);
  });
  // GFM splits rows on unescaped pipes before inline parsing (also inside code spans), so escape all.
  return parts.join(" ").replace(/\n+/g, " ").trim().replace(/\|/g, "\\|");
}

const nodes: Record<string, NodeSerializer> = {
  blockquote: base.nodes.blockquote,
  paragraph: base.nodes.paragraph,
  list_item: base.nodes.list_item,

  text(state, node) {
    const st = state as CellState;
    if (st.inAutolink) {
      state.text(node.text!, false);
      return;
    }
    const ctx = st.inlineContext;
    const afterBreak = !!ctx && ctx.text.endsWith("\n");
    const lineStart = !ctx || (ctx.start && ctx.text === "") || afterBreak;
    state.text(escapeMarkdownText(node.text!, lineStart, afterBreak), false);
  },

  heading(state, node) {
    const st = state as CellState;
    state.write(state.repeat("#", node.attrs.level as number) + " ");
    const from = st.out.length;
    const prev = st.fpInTableCell;
    st.fpInTableCell = true; // headings are single-line: hard breaks become spaces
    state.renderInline(node, false);
    st.fpInTableCell = prev;
    // A trailing ` #…` run would be read as the optional ATX closing sequence: escape it.
    const tail = st.out.slice(from);
    const fixed = tail.replace(/(^|[ \t])(#+)([ \t]*)$/, "$1\\$2$3");
    if (fixed !== tail) st.out = st.out.slice(0, from) + fixed;
    state.closeBlock(node);
  },

  code_block(state, node) {
    const content = node.textContent;
    const runs = content.match(/`{3,}/g);
    const longest = runs ? Math.max(...runs.map((r) => r.length)) : 0;
    const fence = "`".repeat(Math.max(3, longest + 1));
    state.write(fence + (cleanLanguage(node.attrs.language as string | null) ?? "") + "\n");
    state.text(content, false);
    state.ensureNewLine();
    state.write(fence);
    state.closeBlock(node);
  },

  horizontal_rule(state, node) {
    state.write("---");
    state.closeBlock(node);
  },

  hard_break(state, node, parent, index) {
    if ((state as CellState).fpInTableCell) {
      state.text(" ", false);
      return;
    }
    for (let i = index + 1; i < parent.childCount; i++) {
      if (parent.child(i).type !== node.type) {
        // text() rather than write(): write() would flush pending block closes into the inline buffer.
        state.text("\\\n", false);
        return;
      }
    }
  },

  bullet_list(state, node, parent, index) {
    separateSiblingList(state, node);
    const bullet = bulletFor(parent, index);
    state.renderList(node, "  ", () => bullet + " ");
  },

  task_list(state, node, parent, index) {
    separateSiblingList(state, node);
    const bullet = bulletFor(parent, index);
    state.renderList(node, "  ", () => bullet + " ");
  },

  task_item(state, node) {
    state.write(node.attrs.checked ? "[x] " : "[ ] ");
    state.renderContent(node);
  },

  ordered_list(state, node, parent, index) {
    const start = (node.attrs.order as number) ?? 1;
    separateSiblingList(state, node);
    const delim = orderedDelimFor(parent, index);
    const maxW = String(start + node.childCount - 1).length;
    const space = " ".repeat(maxW + 2);
    state.renderList(node, space, (i) => {
      const n = String(start + i);
      return " ".repeat(maxW - n.length) + n + delim + " ";
    });
  },

  table(state, node) {
    const rows: string[][] = [];
    node.forEach((row) => {
      const cells: string[] = [];
      row.forEach((cell) => {
        cells.push(renderCell(cell));
        const span = (cell.attrs.colspan as number) || 1;
        for (let k = 1; k < span; k++) cells.push("");
      });
      rows.push(cells);
    });
    const width = Math.max(1, ...rows.map((r) => r.length));
    if (!rows.length) rows.push([]);
    const line = (cells: string[]) => {
      const padded = cells.concat(Array(width - cells.length).fill(""));
      return "| " + padded.join(" | ") + " |";
    };
    // Column alignment comes from the header row (GFM alignment is per column).
    const aligns: (string | null)[] = [];
    node.firstChild?.forEach((cell) => {
      const span = (cell.attrs.colspan as number) || 1;
      for (let k = 0; k < span; k++) aligns.push((cell.attrs.align as string | null) ?? null);
    });
    const delim = Array.from({ length: width }, (_, i) => {
      const a = aligns[i];
      return a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---";
    });
    const lines = [line(rows[0]), "| " + delim.join(" | ") + " |", ...rows.slice(1).map(line)];
    lines.forEach((l, i) => {
      state.write(l);
      if (i < lines.length - 1) state.ensureNewLine();
    });
    state.closeBlock(node);
  },

  // Rendered by `table` directly; present only so strict mode never trips.
  table_row(state, node) {
    state.renderContent(node);
  },
  table_cell(state, node) {
    state.renderContent(node);
  },
  table_header(state, node) {
    state.renderContent(node);
  },
};

const marks = {
  em: base.marks.em,
  strong: base.marks.strong,
  strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
  code: base.marks.code,
  link: {
    open(state: MarkdownSerializerState, mark: Mark, parent: PMNode, index: number) {
      const st = state as CellState;
      const href = mark.attrs.href as string;
      const child = parent.child(index);
      // `<url>` autolink only when the text is exactly the URL and it is a valid CommonMark autolink.
      st.inAutolink =
        !mark.attrs.title &&
        AUTOLINK_RE.test(href) &&
        child.isText &&
        child.text === href &&
        child.marks[child.marks.length - 1] === mark &&
        (index === parent.childCount - 1 || !mark.isInSet(parent.child(index + 1).marks));
      return st.inAutolink ? "<" : "[";
    },
    close(state: MarkdownSerializerState, mark: Mark) {
      const st = state as CellState;
      const auto = st.inAutolink;
      st.inAutolink = undefined;
      if (auto) return ">";
      const title = mark.attrs.title as string | null;
      return (
        "](" +
        linkDestination(mark.attrs.href as string) +
        (title ? ' "' + title.replace(/[\\"]/g, "\\$&") + '"' : "") +
        ")"
      );
    },
    mixable: true,
  },
};

serializer = new MarkdownSerializer(nodes, marks);

export function serializeMarkdown(doc: PMNode): string {
  const out = serializer.serialize(doc).replace(/\s+$/, "");
  return out ? out + "\n" : "";
}
