/**
 * Standalone ProseMirror Vim plugin.
 *
 * Public API — depends only on `prosemirror-model`, `prosemirror-state`, and `prosemirror-view`.
 * Import `./vim.css` (or provide your own styles for `.ProseMirror-vim-*` classes) for the block cursor.
 */
export { getVimState, setVimEnabled, setVimMode, vim, vimPluginKey } from "./plugin";
export type {
  VimClipboard,
  VimMode,
  VimOptions,
  VimPluginState,
  VimRegister,
  VimSearchDirection,
  VimSearchState,
} from "./types";
export type { ExCommandContext, ExCommandSpec, ExResult, VimCommandLineState } from "./ex/types";
