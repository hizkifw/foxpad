/**
 * Strict GFM schema for Foxpad.
 *
 * Only constructs that GitHub-Flavoured Markdown can express are allowed, so every document
 * round-trips through `serializeMarkdown`/`parseMarkdown`. parseDOM rules are deliberately
 * lenient so rich paste from Google Docs / Word / GitHub maps onto these nodes.
 */
import { Schema, type DOMOutputSpec, type MarkSpec, type NodeSpec, type TagParseRule } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";

/** Strip dangerous URL schemes. Returns null for unusable hrefs. */
export function sanitizeHref(href: string | null | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  // Remove control chars/whitespace that browsers ignore when resolving schemes.
  const probe = trimmed.replace(/[\u0000- ]/g, "").toLowerCase();
  if (/^(javascript|vbscript|data|file):/.test(probe)) return null;
  return trimmed;
}

function languageFromDom(dom: HTMLElement): string | null {
  const direct = dom.getAttribute("data-language") || dom.getAttribute("lang");
  if (direct) return cleanLanguage(direct);
  const candidates: Element[] = [dom];
  const code = dom.querySelector("code");
  if (code) candidates.push(code);
  for (const el of candidates) {
    for (const cls of Array.from(el.classList)) {
      const m = /^(?:language|lang)-(.+)$/.exec(cls);
      if (m) return cleanLanguage(m[1]);
    }
  }
  return null;
}

/** Info strings must stay on one line and cannot contain backticks. */
export function cleanLanguage(lang: string | null | undefined): string | null {
  if (!lang) return null;
  const word = lang.trim().split(/\s+/)[0]?.replace(/`/g, "") ?? "";
  return word || null;
}

function isTaskLi(li: Element): boolean {
  if (li.getAttribute("data-type") === "task-item") return true;
  if (li.getAttribute("role") === "checkbox") return true;
  if (li.classList.contains("task-list-item")) return true;
  const first = taskCheckbox(li);
  return !!first;
}

function taskCheckbox(li: Element): HTMLInputElement | null {
  // Checkbox as first element child, or inside a leading <p>/<label> (GitHub, markdown-it-task-lists).
  let el: Element | null = li.firstElementChild;
  for (let depth = 0; el && depth < 3; depth++) {
    if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "checkbox") return el as HTMLInputElement;
    if (!/^(P|LABEL|SPAN|DIV)$/.test(el.tagName)) break;
    el = el.firstElementChild;
  }
  return null;
}

function taskChecked(li: HTMLElement): boolean {
  const data = li.getAttribute("data-checked");
  if (data != null) return data === "true";
  const aria = li.getAttribute("aria-checked");
  if (aria != null) return aria === "true";
  const cb = taskCheckbox(li);
  return !!cb && (cb.checked || cb.hasAttribute("checked"));
}

function isTaskList(ul: HTMLElement): boolean {
  if (ul.getAttribute("data-type") === "task-list" || ul.classList.contains("contains-task-list")) return true;
  const items = Array.from(ul.children).filter((c) => c.tagName === "LI");
  return items.length > 0 && items.every(isTaskLi);
}

const listTight = { default: true };

export function cleanAlign(value: string | null | undefined): "left" | "center" | "right" | null {
  const v = value?.trim().toLowerCase();
  if (v === "left" || v === "center" || v === "right") return v;
  if (v === "start") return "left";
  if (v === "end") return "right";
  return null;
}

const nodes: Record<string, NodeSpec> = {
  doc: { content: "block+" },

  paragraph: {
    content: "inline*",
    group: "block",
    parseDOM: [{ tag: "p" }],
    toDOM: () => ["p", 0],
  },

  heading: {
    attrs: { level: { default: 1, validate: "number" } },
    content: "inline*",
    group: "block",
    defining: true,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
    toDOM: (node) => [`h${node.attrs.level}`, 0],
  },

  blockquote: {
    content: "block+",
    group: "block",
    defining: true,
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", 0],
  },

  code_block: {
    attrs: { language: { default: null } },
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
    parseDOM: [
      {
        tag: "pre",
        preserveWhitespace: "full",
        getAttrs: (dom) => ({ language: languageFromDom(dom as HTMLElement) }),
      },
    ],
    toDOM: (node): DOMOutputSpec => {
      const lang = node.attrs.language as string | null;
      return [
        "pre",
        lang ? { "data-language": lang, class: "fp-code-block" } : { class: "fp-code-block" },
        ["code", lang ? { class: `language-${lang}` } : {}, 0],
      ];
    },
  },

  horizontal_rule: {
    group: "block",
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },

  bullet_list: {
    attrs: { tight: listTight },
    content: "list_item+",
    group: "block",
    parseDOM: [{ tag: "ul", getAttrs: (dom) => (isTaskList(dom as HTMLElement) ? false : null) }],
    toDOM: () => ["ul", 0],
  },

  ordered_list: {
    attrs: { order: { default: 1, validate: "number" }, tight: listTight },
    content: "list_item+",
    group: "block",
    parseDOM: [
      {
        tag: "ol",
        getAttrs: (dom) => {
          const start = (dom as HTMLElement).getAttribute("start");
          const n = start ? parseInt(start, 10) : 1;
          return { order: Number.isFinite(n) && n >= 0 ? n : 1 };
        },
      },
    ],
    toDOM: (node) => (node.attrs.order === 1 ? ["ol", 0] : ["ol", { start: node.attrs.order }, 0]),
  },

  list_item: {
    content: "paragraph block*",
    defining: true,
    parseDOM: [{ tag: "li" }],
    toDOM: () => ["li", 0],
  },

  // Plain list_items are allowed next to task_items so mixed GFM lists (`- [ ] a` / `- b`) round-trip.
  task_list: {
    attrs: { tight: listTight },
    content: "(task_item | list_item)+",
    group: "block",
    parseDOM: [{ tag: "ul", priority: 60, getAttrs: (dom) => (isTaskList(dom as HTMLElement) ? null : false) }],
    toDOM: () => ["ul", { "data-type": "task-list", class: "fp-task-list contains-task-list" }, 0],
  },

  task_item: {
    attrs: { checked: { default: false } },
    content: "paragraph block*",
    defining: true,
    parseDOM: [
      {
        tag: "li",
        priority: 60,
        getAttrs: (dom) => {
          const li = dom as HTMLElement;
          return isTaskLi(li) ? { checked: taskChecked(li) } : false;
        },
        contentElement: (dom) => {
          const own = (dom as HTMLElement).querySelector(":scope > div[data-content]");
          return (own as HTMLElement) || (dom as HTMLElement);
        },
      } satisfies TagParseRule,
    ],
    toDOM: (node): DOMOutputSpec => [
      "li",
      { "data-type": "task-item", "data-checked": node.attrs.checked ? "true" : "false", class: "fp-task-item task-list-item" },
      ["input", node.attrs.checked ? { type: "checkbox", checked: "checked", disabled: "" } : { type: "checkbox", disabled: "" }],
      ["div", { "data-content": "" }, 0],
    ],
  },

  text: { group: "inline" },

  hard_break: {
    inline: true,
    group: "inline",
    selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },

  // GFM table cells hold a single line of inline content; we model that as exactly one paragraph
  // so that standard text commands keep working inside cells.
  // `align` mirrors the GFM delimiter row (`:-:` / `--:` / `:--`).
  ...tableNodes({
    tableGroup: "block",
    cellContent: "paragraph",
    cellAttributes: {
      align: {
        default: null,
        getFromDOM: (dom) => cleanAlign(dom.style.textAlign || dom.getAttribute("align")),
        setDOMAttr: (value, attrs) => {
          const align = cleanAlign(value as string | null);
          if (align) attrs.style = `${(attrs.style as string | undefined) ?? ""}text-align: ${align};`;
        },
      },
    },
  }),
};

const notNormal = (re: RegExp) => (value: string) => (re.test(value) ? null : false);

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: { href: { validate: "string" }, title: { default: null } },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs: (dom) => {
          const href = sanitizeHref((dom as HTMLElement).getAttribute("href"));
          if (!href) return false;
          return { href, title: (dom as HTMLElement).getAttribute("title") || null };
        },
      },
    ],
    toDOM: (mark): DOMOutputSpec => {
      const href = sanitizeHref(mark.attrs.href as string);
      const attrs: Record<string, string> = { rel: "noopener noreferrer nofollow" };
      if (href) attrs.href = href;
      if (mark.attrs.title) attrs.title = mark.attrs.title as string;
      return ["a", attrs, 0];
    },
  },

  em: {
    parseDOM: [
      { tag: "i" },
      { tag: "em" },
      { style: "font-style=italic" },
      { style: "font-style=normal", clearMark: (m) => m.type.name === "em" },
    ],
    toDOM: () => ["em", 0],
  },

  strong: {
    parseDOM: [
      { tag: "strong" },
      // Google Docs wraps the whole clipboard payload in <b style="font-weight:normal">.
      { tag: "b", getAttrs: (node) => (node as HTMLElement).style.fontWeight !== "normal" && null },
      { style: "font-weight=400", clearMark: (m) => m.type.name === "strong" },
      { style: "font-weight=normal", clearMark: (m) => m.type.name === "strong" },
      { style: "font-weight", getAttrs: notNormal(/^(bold(er)?|[5-9]\d{2,})$/) },
    ],
    toDOM: () => ["strong", 0],
  },

  strike: {
    parseDOM: [
      { tag: "s" },
      { tag: "del" },
      { tag: "strike" },
      { style: "text-decoration", getAttrs: notNormal(/line-through/) },
      { style: "text-decoration-line", getAttrs: notNormal(/line-through/) },
    ],
    toDOM: () => ["s", 0],
  },

  code: {
    code: true,
    parseDOM: [
      { tag: "code" },
      { tag: "kbd" },
      { tag: "samp" },
      { tag: "tt" },
      { style: "font-family", getAttrs: notNormal(/\b(mono|monospace|courier|consolas|menlo)\b/i) },
    ],
    toDOM: () => ["code", 0],
  },
};

export const schema = new Schema({ nodes, marks });
