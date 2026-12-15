/**
 * Collaborative GFM editor bound to a Y.Doc (full synchronous entry point; tests and callers that want
 * markdown + Vim eagerly available import from here, while `main.ts` imports `./core` to lazy-load them).
 */
import type { Slice } from "prosemirror-model";
import type * as Y from "yjs";
import { isAutoPunctuationEnabled, setAutoPunctuationEnabled } from "./auto-punctuation";
import {
  createEditor as createCoreEditor,
  looksLikeMarkdown,
  markdownSliceWith,
  registerMarkdownParser,
  registerVimModule,
  type EditorHandle,
  type EditorOptions,
} from "./core";
import { parseMarkdown, serializeMarkdown } from "./markdown";
import { EDITOR_UPDATE_EVENT, LINK_REQUEST_EVENT } from "./plugins";
import { schema } from "./schema";
import * as vimMod from "./vim/index";
import type { VimMode, VimPluginState } from "./vim/index";

registerMarkdownParser(parseMarkdown);
registerVimModule(vimMod);

export { schema };
export { parseMarkdown, serializeMarkdown };
export { EDITOR_UPDATE_EVENT, LINK_REQUEST_EVENT };
export const { getVimState, setVimEnabled, setVimMode } = vimMod;
export { isAutoPunctuationEnabled, setAutoPunctuationEnabled };
export { looksLikeMarkdown };
export type { EditorHandle, EditorOptions, VimMode, VimPluginState };

/** Binds a ProseMirror view to ydoc.getXmlFragment("prosemirror") via y-prosemirror (ySyncPlugin + yUndoPlugin). */
export function createEditor(mount: HTMLElement, ydoc: Y.Doc, opts: EditorOptions = {}): EditorHandle {
  return createCoreEditor(mount, ydoc, { eagerVim: true, ...opts });
}

// Re-exported for callers that need to build slices (e.g. inserting imported markdown at the cursor).
export function markdownToSlice(md: string): Slice {
  return markdownSliceWith(parseMarkdown, md);
}
