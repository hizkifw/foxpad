/**
 * Types for the standalone Vim `:` command-line (Ex) framework.
 *
 * The framework is split into pure parsing/range modules and a small command registry so individual
 * commands can be added without touching the plugin's key handling or state machine.
 */
import type { EditorView } from "prosemirror-view";
import type { Transaction } from "prosemirror-state";
import type { EditOutcome } from "../operators";
import type { DotAction, LastSearch, VimInternalState, VimRegister } from "../types";

/** Error with a user-facing Ex command message (shown in the status bar). */
export class ExError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExError";
  }
}

/* -------------------------------------------------------------------------- */
/* Command-line buffer                                                        */
/* -------------------------------------------------------------------------- */

export interface VimCommandLineState {
  /** Command-line kind. Currently only Ex (`:`); future prompts can share this shape. */
  readonly kind: "ex";
  /** Current command-line text (without the leading `:`). */
  readonly text: string;
  /** Caret offset in `text` (UTF-16 code units). */
  readonly cursor: number;
}

/* -------------------------------------------------------------------------- */
/* Parsed Ex command                                                          */
/* -------------------------------------------------------------------------- */

export type ExAddress =
  | { readonly kind: "current"; readonly offset?: number }
  | { readonly kind: "last"; readonly offset?: number }
  | { readonly kind: "line"; readonly line: number; readonly offset?: number }
  | { readonly kind: "mark"; readonly mark: string; readonly offset?: number }
  | {
      readonly kind: "search";
      readonly pattern: string;
      readonly direction: "forward" | "backward";
      readonly offset?: number;
    };

export interface ExRange {
  readonly start: ExAddress;
  /** Null for a single-address range (same line as `start`). */
  readonly end: ExAddress | null;
  /** `,` keeps the original current line for `end`; `;` moves it to the resolved `start` line. */
  readonly separator: "," | ";" | null;
}

export interface ExParsedLine {
  readonly raw: string;
  readonly range: ExRange | null;
  readonly name: string;
  readonly bang: boolean;
  readonly args: string;
}

/* -------------------------------------------------------------------------- */
/* Resolved range + command execution context                                 */
/* -------------------------------------------------------------------------- */

/** Inclusive 0-based logical line range, using the same lines as motions/operators. */
export interface ExLineRange {
  readonly startIndex: number;
  readonly endIndex: number;
  /** Whether the range was explicitly typed (e.g. `2,4` or `%`) or defaulted to the current line. */
  readonly explicit: boolean;
}

export interface ExRangeContext {
  readonly doc: import("prosemirror-model").Node;
  readonly marks: Readonly<Record<string, number>>;
  readonly lastSearch: LastSearch | null;
  /** Normal-mode cursor position used for `.` and relative addresses. */
  readonly currentPos: number;
}

export interface ExApplyOutcomeOptions {
  mirrorYank?: boolean;
  lastChange?: DotAction | null;
  registerTarget?: string;
}

/**
 * Host API available to Ex commands. Edits go through the Vim plugin's existing outcome/dispatch
 * pipeline so marks, registers, undo grouping, and cursor clamping stay consistent.
 */
export interface ExCommandContext {
  readonly view: EditorView;
  readonly range: ExLineRange;
  readonly bang: boolean;
  readonly args: string;
  readonly marks: Readonly<Record<string, number>>;
  readonly lastSearch: LastSearch | null;
  /** Show (or clear, with null) a transient status-bar message. */
  message(text: string | null): void;
  /** Apply an operator/edit outcome and clear pending Vim state. */
  applyOutcome(outcome: EditOutcome, opts?: ExApplyOutcomeOptions): void;
  /** Dispatch a transaction with an optional internal Vim state patch. */
  dispatch(tr: Transaction, patch?: Partial<VimInternalState>): void;
  /** Persist the last search pattern (used by search-address parsing/resolution if needed). */
  setLastSearch(search: LastSearch | null): void;
  /** Look up a register by name (`"`, `a`-`z`, `0`, `-`, `+`, `*`). */
  getRegister(name: string): VimRegister | null;
}

export type ExResult = { readonly ok: true; readonly message?: string | null } | { readonly ok: false; readonly error: string };

export interface ExCommandSpec {
  /** Canonical command name (no leading `:`). */
  readonly name: string;
  /** Optional aliases (e.g. `d` for `delete`, `s` for `substitute`). */
  readonly aliases?: readonly string[];
  /** Short help text for future `:help`/completion UI. */
  readonly description?: string;
  /** True for commands that change document content; blocked when the editor view is read-only. */
  readonly mutates?: boolean;
  /** Execute the command. Throw `ExError` for validation failures, or return `{ ok: false, error }`. */
  run(ctx: ExCommandContext): ExResult;
}
