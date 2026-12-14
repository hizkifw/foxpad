/**
 * Collaborative GFM editor bound to a Y.Doc.
 */
import { Slice, type ResolvedPos } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import type * as Y from "yjs";
import { FRAGMENT_NAME } from "../io/markdown-io";
import { parseMarkdown } from "./markdown";
import { isAutoPunctuationEnabled, setAutoPunctuationEnabled } from "./auto-punctuation";
import { buildPlugins } from "./plugins";
import { schema } from "./schema";
import { getVimState, setVimEnabled, setVimMode, type VimMode, type VimPluginState } from "./vim/index";

export { schema } from "./schema";
export { parseMarkdown, serializeMarkdown } from "./markdown";
export { EDITOR_UPDATE_EVENT, LINK_REQUEST_EVENT } from "./plugins";
export { getVimState, setVimEnabled, setVimMode };
export { isAutoPunctuationEnabled, setAutoPunctuationEnabled };
export type { VimMode, VimPluginState };

export interface EditorOptions {
  onChange?: () => void;
  vimMode?: boolean;
  onVimStateChange?: (state: VimPluginState) => void;
  /** Initial state of Auto Punctuation Formatting (smart quotes, dashes, arrows...). Default false. */
  autoPunctuation?: boolean;
}

export interface EditorHandle {
  view: EditorView;
  setVimMode(enabled: boolean): void;
  setAutoPunctuation(enabled: boolean): void;
  destroy(): void;
  focus(): void;
}

const BLOCK_MD = [
  /^#{1,6}\s+\S/m, // ATX heading
  /^\s*[-*+]\s+\[[ xX]\]\s/m, // task item
  /^\s*\|?[\s:]*-{3,}[\s:]*\|/m, // table delimiter row
  /^\s*(```|~~~)/m, // fence
  /^\s*>\s/m, // blockquote
];
const LIST_MD = /^\s*([-*+]|\d+[.)])\s+\S/gm;
const INLINE_MD = [/\*\*[^*\n]+\*\*/, /~~[^~\n]+~~/, /\[[^\]\n]+\]\([^)\s]+\)/, /`[^`\n]+`/];

/** Heuristic: does this plain text look like Markdown worth parsing? */
export function looksLikeMarkdown(text: string): boolean {
  if (BLOCK_MD.some((re) => re.test(text))) return true;
  const listLines = text.match(LIST_MD)?.length ?? 0;
  if (listLines >= 2) return true;
  return INLINE_MD.some((re) => re.test(text));
}

function markdownSlice(text: string): Slice {
  const doc = parseMarkdown(text);
  // A single paragraph pastes inline into the current block; anything else is inserted as blocks.
  if (doc.childCount === 1 && doc.firstChild!.type === schema.nodes.paragraph) {
    return new Slice(doc.content, 1, 1);
  }
  return new Slice(doc.content, 0, 0);
}

function inCode($pos: ResolvedPos): boolean {
  return !!$pos.parent.type.spec.code;
}

const SEMANTIC_HTML = /<(h[1-6]|ul|ol|li|table|strong|em|b|i|s|del|code|pre|a|blockquote|hr)[\s>]/i;

/** Google Docs/Word put several paragraphs into one table cell; GFM cells are single-line. */
function flattenTableCells(html: string, doc: Document): string {
  if (!/<t[dh][\s>]/i.test(html)) return html;
  const tpl = doc.createElement("template");
  tpl.innerHTML = html;
  tpl.content.querySelectorAll("td, th").forEach((cell) => {
    const blocks = Array.from(cell.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, li, pre, blockquote")).filter(
      (b) => !b.querySelector("p, div, h1, h2, h3, h4, h5, h6, li, pre, blockquote"),
    );
    if (blocks.length <= 1 && !cell.querySelector("ul, ol, table")) return;
    const parts = blocks.length ? blocks.map((b) => b.innerHTML.trim()).filter(Boolean) : [cell.innerHTML];
    cell.innerHTML = `<p>${parts.join("<br>")}</p>`;
  });
  return tpl.innerHTML;
}

/** Binds a ProseMirror view to ydoc.getXmlFragment("prosemirror") via y-prosemirror (ySyncPlugin + yUndoPlugin). */
export function createEditor(mount: HTMLElement, ydoc: Y.Doc, opts: EditorOptions = {}): EditorHandle {
  const fragment = ydoc.getXmlFragment(FRAGMENT_NAME);
  const state = EditorState.create({
    schema,
    plugins: buildPlugins(
      schema,
      fragment,
      {
        enabled: !!opts.vimMode,
        onStateChange: opts.onVimStateChange ? (st) => opts.onVimStateChange?.(st) : undefined,
        clipboard: {
          writeText: (text) => (typeof navigator !== "undefined" ? navigator.clipboard?.writeText(text) : undefined),
        },
      },
      !!opts.autoPunctuation,
    ),
  });

  const view: EditorView = new EditorView(mount, {
    state,
    attributes: { class: "fp-editor-content", spellcheck: "true", role: "textbox", "aria-multiline": "true" },
    // `this` is the view; y-prosemirror dispatches while the EditorView constructor is still running.
    dispatchTransaction(this: EditorView, tr) {
      this.updateState(this.state.apply(tr));
      if (tr.docChanged) opts.onChange?.();
    },
    transformPastedHTML(html, v) {
      return flattenTableCells(html, v.dom.ownerDocument);
    },
    clipboardTextParser(text, $context, plain) {
      if (plain || inCode($context) || !looksLikeMarkdown(text)) return null as unknown as Slice;
      try {
        return markdownSlice(text);
      } catch {
        return null as unknown as Slice;
      }
    },
    handlePaste(v, event) {
      // Editors like VS Code put styled-but-unsemantic HTML on the clipboard next to the Markdown
      // source; prefer parsing the Markdown in that case.
      const data = event.clipboardData;
      if (!data) return false;
      const html = data.getData("text/html");
      const text = data.getData("text/plain");
      if (!html || !text || inCode(v.state.selection.$from)) return false;
      const fromCodeEditor = Array.from(data.types).includes("vscode-editor-data") || !SEMANTIC_HTML.test(html);
      if (!fromCodeEditor || !looksLikeMarkdown(text)) return false;
      let slice: Slice;
      try {
        slice = markdownSlice(text);
      } catch {
        return false;
      }
      v.dispatch(v.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
      return true;
    },
  });

  return {
    view,
    setVimMode: (enabled) => setVimEnabled(view, enabled),
    setAutoPunctuation: (enabled) => setAutoPunctuationEnabled(view, enabled),
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}

// Re-exported for callers that need to build slices (e.g. inserting imported markdown at the cursor).
export function markdownToSlice(md: string): Slice {
  return markdownSlice(md);
}
