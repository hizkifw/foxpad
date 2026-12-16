/**
 * Lightweight collaborative GFM editor bound to a Y.Doc.
 *
 * Keeps `markdown-it` / `prosemirror-markdown` and the Vim plugin out of the synchronous startup bundle:
 * - Markdown parsing is lazy-loaded on first Markdown paste (or pre-registered by `editor/index.ts`).
 * - Vim mode + its CSS are lazy-loaded only when `vimMode` is enabled (or pre-registered by `editor/index.ts`).
 */
import { Slice, type Node as PMNode, type ResolvedPos } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import type * as Y from "yjs";
import { setAutoPunctuationEnabled } from "./auto-punctuation";
import { buildPlugins, redoCmd, undoCmd } from "./plugins";
import { schema } from "./schema";
import type { VimMode, VimPluginState } from "./vim/types";

export type { VimMode, VimPluginState };

const FRAGMENT_NAME = "prosemirror";

export interface EditorOptions {
  onChange?: () => void;
  vimMode?: boolean;
  onVimStateChange?: (state: VimPluginState) => void;
  /** Initial state of Auto Punctuation Formatting (smart quotes, dashes, arrows...). Default false. */
  autoPunctuation?: boolean;
  /** Internal: always attach Vim plugin synchronously when registered (used by editor/index.ts for tests). */
  eagerVim?: boolean;
}

export interface EditorHandle {
  view: EditorView;
  setVimMode(enabled: boolean): void;
  setAutoPunctuation(enabled: boolean): void;
  destroy(): void;
  focus(): void;
}

type VimModule = typeof import("./vim/index");
type ParseMarkdownFn = (md: string) => PMNode;

let vimModCache: VimModule | null = null;
let vimLoadPromise: Promise<VimModule> | null = null;
let parseMarkdownFn: ParseMarkdownFn | null = null;
let mdLoadPromise: Promise<ParseMarkdownFn> | null = null;

/** Registers the synchronous Vim module (used by `editor/index.ts`). */
export function registerVimModule(mod: VimModule): void {
  vimModCache = mod;
}

/** Registers the synchronous Markdown parser (used by `editor/index.ts`). */
export function registerMarkdownParser(fn: ParseMarkdownFn): void {
  parseMarkdownFn = fn;
}

/** Preloads the Vim plugin and its stylesheet on demand. */
export function preloadVim(): Promise<VimModule> {
  if (vimModCache) return Promise.resolve(vimModCache);
  vimLoadPromise ??= Promise.all([import("./vim/index"), import("./vim/vim.css")])
    .then(([mod]) => {
      vimModCache = mod;
      return mod;
    })
    .catch((err) => {
      vimLoadPromise = null;
      throw err;
    });
  return vimLoadPromise;
}

function loadMarkdownParser(): Promise<ParseMarkdownFn> {
  if (parseMarkdownFn) return Promise.resolve(parseMarkdownFn);
  mdLoadPromise ??= import("./markdown")
    .then((m) => {
      parseMarkdownFn = m.parseMarkdown;
      return m.parseMarkdown;
    })
    .catch((err) => {
      mdLoadPromise = null;
      throw err;
    });
  return mdLoadPromise;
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

export function markdownSliceWith(parse: ParseMarkdownFn, text: string): Slice {
  const doc = parse(text);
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
  let destroyed = false;
  let vimWanted = !!opts.vimMode;
  let vimInstalled = false;
  let autoPunctuationWanted = !!opts.autoPunctuation;

  const makeVimPlugin = (mod: VimModule) =>
    mod.vim({
      enabled: vimWanted,
      undo: undoCmd,
      redo: redoCmd,
      onStateChange: opts.onVimStateChange ? (st) => opts.onVimStateChange?.(st) : undefined,
      clipboard: {
        writeText: (text) => (typeof navigator !== "undefined" ? navigator.clipboard?.writeText(text) : undefined),
        readText: () =>
          (typeof navigator !== "undefined" ? navigator.clipboard?.readText?.() : undefined) ?? Promise.resolve(""),
      },
    });

  const initialVim = vimModCache && (vimWanted || opts.eagerVim) ? makeVimPlugin(vimModCache) : null;
  if (initialVim) vimInstalled = true;

  const state = EditorState.create({
    schema,
    plugins: buildPlugins(schema, fragment, initialVim, !!opts.autoPunctuation),
  });

  const pasteMarkdownAsync = (v: EditorView, text: string) => {
    void loadMarkdownParser().then(
      (parse) => {
        if (destroyed) return;
        try {
          const slice = markdownSliceWith(parse, text);
          v.dispatch(v.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
        } catch {
          v.dispatch(v.state.tr.insertText(text).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
        }
      },
      () => {
        if (destroyed) return;
        v.dispatch(v.state.tr.insertText(text).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
      },
    );
  };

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
      if (!parseMarkdownFn) return null as unknown as Slice;
      try {
        return markdownSliceWith(parseMarkdownFn, text);
      } catch {
        return null as unknown as Slice;
      }
    },
    handlePaste(v, event) {
      const data = event.clipboardData;
      if (!data) return false;
      const html = data.getData("text/html");
      const text = data.getData("text/plain");
      if (!text || inCode(v.state.selection.$from)) return false;

      // Plain-text Markdown paste before markdown-it has been loaded: load on demand and insert.
      if (!html) {
        if (parseMarkdownFn || !looksLikeMarkdown(text)) return false;
        event.preventDefault();
        pasteMarkdownAsync(v, text);
        return true;
      }

      // Editors like VS Code put styled-but-unsemantic HTML on the clipboard next to the Markdown
      // source; prefer parsing the Markdown in that case.
      const fromCodeEditor = Array.from(data.types).includes("vscode-editor-data") || !SEMANTIC_HTML.test(html);
      if (!fromCodeEditor || !looksLikeMarkdown(text)) return false;
      if (!parseMarkdownFn) {
        event.preventDefault();
        pasteMarkdownAsync(v, text);
        return true;
      }
      let slice: Slice;
      try {
        slice = markdownSliceWith(parseMarkdownFn, text);
      } catch {
        return false;
      }
      v.dispatch(v.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
      return true;
    },
  });

  function applyVimMode(enabled: boolean): void {
    vimWanted = enabled;
    if (destroyed) return;
    if (vimInstalled && vimModCache) {
      vimModCache.setVimEnabled(view, enabled);
      return;
    }
    if (!enabled) return;
    void preloadVim()
      .then((mod) => {
        if (destroyed) return;
        if (!vimInstalled) {
          if (!vimWanted) return;
          vimInstalled = true;
          // Rebuild the EditorState from scratch rather than reconfiguring: changing the plugin list
          // destroys and recreates plugin views, and y-prosemirror's destroyed UndoManager cannot be reused.
          const nextState = EditorState.create({
            doc: view.state.doc,
            selection: view.state.selection,
            storedMarks: view.state.storedMarks,
            plugins: buildPlugins(schema, fragment, makeVimPlugin(mod), autoPunctuationWanted),
          });
          view.updateState(nextState);
        } else {
          mod.setVimEnabled(view, vimWanted);
        }
      })
      .catch((err) => console.warn("[foxpad] couldn't load Vim mode", err));
  }

  if (vimWanted && !vimInstalled) applyVimMode(true);

  return {
    view,
    setVimMode: applyVimMode,
    setAutoPunctuation: (enabled) => {
      autoPunctuationWanted = enabled;
      setAutoPunctuationEnabled(view, enabled);
    },
    focus: () => view.focus(),
    destroy: () => {
      destroyed = true;
      view.destroy();
    },
  };
}
