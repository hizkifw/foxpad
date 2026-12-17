/**
 * Public and internal types for the standalone ProseMirror Vim plugin.
 *
 * This module depends only on `prosemirror-model`, `prosemirror-state`, and `prosemirror-view`
 * so the `vim/` directory can be extracted as an independent package without modification.
 */
import type { Slice } from "prosemirror-model";
import type { Command } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import type { ExCommandSpec, VimCommandLineState } from "./ex/types";

export type VimMode = "normal" | "insert" | "visual" | "visual-line";

export interface VimRegister {
  /** ProseMirror slice preserving rich-text nodes and marks where applicable. */
  readonly slice: Slice;
  /** Plain-text representation for clipboard interop and code-block pasting. */
  readonly text: string;
  /** Whether the yanked/deleted content represents whole lines/blocks. */
  readonly linewise: boolean;
}

export type VimSearchDirection = "forward" | "backward";

export interface VimSearchState {
  /** Search direction: `/` and `*` are forward; `?` and `#` are backward. */
  readonly direction: VimSearchDirection;
  /** Pattern entered on the command line (or the word captured by `*`/`#`). */
  readonly query: string;
}

export interface VimPluginState {
  /** Whether Vim modal editing is currently enabled. */
  readonly enabled: boolean;
  /** Active Vim mode (meaningful when `enabled` is true). */
  readonly mode: VimMode;
  /** Human-readable pending key sequence (e.g. "2", "d", "2d", "g", "f"). */
  readonly pending: string;
  /** Unnamed register containing the last yanked or deleted content. */
  readonly register: VimRegister | null;
  /** Named and special marks mapped to document positions (`a`-`z`, `A`-`Z`, `'`, `<`, `>`, `.`, `^`). */
  readonly marks: Readonly<Record<string, number>>;
  /** Active `/` or `?` command-line prompt; null when not typing a search. */
  readonly search: VimSearchState | null;
  /** Active `:` Ex command-line prompt; null when not typing an Ex command. */
  readonly commandLine: VimCommandLineState | null;
  /** One-off command-line message from the last search/Ex command (e.g. "Pattern not found: foo"). */
  readonly searchMessage: string | null;
}

export interface VimClipboard {
  /** Optional hook to mirror yanked/deleted plain text to the host clipboard. */
  writeText?: (text: string) => void | Promise<void>;
  /** Optional hook to read plain text from the host clipboard for `"+p` / `"*p`. */
  readText?: () => string | Promise<string>;
}

export interface VimOptions {
  /** Whether Vim mode starts enabled. Default: `true`. */
  enabled?: boolean;
  /** Initial mode when Vim is enabled. Default: `"normal"`. */
  initialMode?: "normal" | "insert";
  /** Undo command (e.g. `undo` from `prosemirror-history` or `y-prosemirror`). */
  undo?: Command;
  /** Redo command (e.g. `redo` from `prosemirror-history` or `y-prosemirror`). */
  redo?: Command;
  /** Optional clipboard integration for mirroring yanked text. */
  clipboard?: VimClipboard;
  /** Additional host Ex commands registered alongside the built-ins. */
  exCommands?: readonly ExCommandSpec[];
  /** Called whenever `enabled`, `mode`, or `pending` changes. */
  onStateChange?: (state: VimPluginState, view: EditorView) => void;
  /**
   * Escape hatch allowing the host app to claim a keydown event before Vim processes it.
   * Return `true` to let ProseMirror / the browser handle the event as usual.
   */
  shouldIgnoreKey?: (event: KeyboardEvent, state: VimPluginState) => boolean;
}

/* -------------------------------------------------------------------------- */
/* Internal types                                                             */
/* -------------------------------------------------------------------------- */

export type OperatorName = "d" | "c" | "y";
export type FindKind = "f" | "F" | "t" | "T";

export interface LastFind {
  readonly kind: FindKind;
  readonly char: string;
}

export interface LastSearch extends VimSearchState {
  /** Whether matches must have word-character boundaries (`*` / `#`). */
  readonly wholeWord?: boolean;
}

export interface LineRange {
  /** Start document position of this logical line (inside its textblock). */
  readonly from: number;
  /** End document position of this logical line (inside its textblock). */
  readonly to: number;
  /** Start content position of the enclosing textblock (`$pos.start()`). */
  readonly blockStart: number;
  /** End content position of the enclosing textblock (`$pos.end()`). */
  readonly blockEnd: number;
  /** True when this line is one `\n`-delimited line inside a code textblock. */
  readonly isCodeLine: boolean;
}

export type MotionSpec =
  | { readonly kind: "simple"; readonly key: string }
  | { readonly kind: "g"; readonly key: string }
  | { readonly kind: "find"; readonly findKind: FindKind; readonly char: string }
  | { readonly kind: "mark"; readonly mark: string; readonly linewise: boolean }
  | { readonly kind: "textobject"; readonly inner: boolean; readonly object: string };

export interface MotionResult {
  /** Target position after the motion. */
  readonly pos: number;
  /** Whether the character at `pos` is included when used with an operator. */
  readonly inclusive: boolean;
  /** Whether the motion operates on whole lines (e.g. `j`, `k`, `G`, `gg`). */
  readonly linewise: boolean;
  /**
   * Updated desired horizontal column:
   * - `undefined`: clear desired column
   * - `number` (including `Infinity` for `$`): keep/set desired column
   */
  readonly goalColumn?: number;
}

export type InsertEntry = "i" | "I" | "a" | "A" | "o" | "O" | "s" | "S" | "C";

export type DotAction =
  | {
      readonly kind: "operator-motion";
      readonly op: "d" | "c";
      readonly motion: MotionSpec;
      readonly count: number;
      readonly insertedText?: string;
    }
  | {
      readonly kind: "operator-line";
      readonly op: "d" | "c";
      readonly count: number;
      readonly insertedText?: string;
    }
  | {
      readonly kind: "normal-edit";
      readonly cmd: "x" | "X" | "p" | "P" | "J" | "~";
      readonly count: number;
    }
  | {
      readonly kind: "replace";
      readonly char: string;
      readonly count: number;
    }
  | {
      readonly kind: "insert";
      readonly entry: InsertEntry;
      readonly count: number;
      readonly insertedText: string;
    };

export interface InsertRecording {
  readonly baseAction:
    | { readonly kind: "operator-motion"; readonly op: "c"; readonly motion: MotionSpec; readonly count: number }
    | { readonly kind: "operator-line"; readonly op: "c"; readonly count: number }
    | { readonly kind: "insert"; readonly entry: InsertEntry; readonly count: number };
  insertedText: string;
}

export interface VimInternalState extends VimPluginState {
  readonly countStr: string;
  readonly operator: OperatorName | null;
  readonly operatorCount: number | null;
  readonly prefix: "g" | null;
  readonly awaitingChar: FindKind | "r" | null;
  readonly awaitingMark: "m" | "`" | "'" | null;
  readonly awaitingObject: "i" | "a" | null;
  readonly awaitingRegister: boolean;
  readonly selectedRegister: string | null;
  readonly registers: Readonly<Record<string, VimRegister>>;
  readonly jumpList: readonly number[];
  readonly jumpIndex: number;
  readonly lastVisualMode: "visual" | "visual-line" | null;
  readonly commandHistory: readonly string[];
  readonly commandHistoryIndex: number;
  readonly goalColumn: number | null;
  readonly lastFind: LastFind | null;
  readonly lastSearch: LastSearch | null;
  readonly visualAnchor: number | null;
  readonly visualHead: number | null;
  readonly lastChange: DotAction | null;
}
