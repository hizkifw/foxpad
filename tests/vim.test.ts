// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { history, redo as pmRedo, undo as pmUndo } from "prosemirror-history";
import { schema as basicSchema } from "prosemirror-schema-basic";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import {
  getVimState,
  setVimEnabled,
  setVimMode,
  vim,
  type VimOptions,
  type VimPluginState,
} from "../src/client/editor/vim/index";
import { createEditor, serializeMarkdown } from "../src/client/editor/index";
import { markdownIntoYDoc } from "../src/client/io/markdown-io";

const tick = () => new Promise((r) => setTimeout(r, 10));

/** Simulate a keydown event (and text input in insert mode when not consumed by handleKeyDown). */
function press(
  view: EditorView,
  key: string,
  opts: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {},
): boolean {
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: !!opts.ctrlKey,
    metaKey: !!opts.metaKey,
    altKey: !!opts.altKey,
    shiftKey: !!opts.shiftKey,
    bubbles: true,
    cancelable: true,
  });
  const handled = view.someProp("handleKeyDown", (f) => f(view, event));
  if (!handled && !opts.ctrlKey && !opts.metaKey && !opts.altKey) {
    if (key.length === 1) {
      const { from, to } = view.state.selection;
      const textHandled = view.someProp("handleTextInput", (f) =>
        f(view, from, to, key, () => view.state.tr.insertText(key, from, to)),
      );
      if (!textHandled) {
        view.dispatch(view.state.tr.insertText(key, from, to));
      }
    } else if (key === "Backspace") {
      const { from, to } = view.state.selection;
      if (from !== to) view.dispatch(view.state.tr.delete(from, to));
      else if (from > 1) view.dispatch(view.state.tr.delete(from - 1, from));
    }
  }
  return !!handled;
}

function keys(view: EditorView, seq: string): void {
  for (const ch of seq) press(view, ch);
}

/** Standalone ProseMirror editor using only `prosemirror-schema-basic` + `prosemirror-history` (no Foxpad/Yjs). */
function setupStandalone(paragraphs: string[], options: VimOptions = {}) {
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const nodes = paragraphs.map((p) =>
    basicSchema.nodes.paragraph.create(null, p ? basicSchema.text(p) : null),
  );
  const doc = basicSchema.nodes.doc.create(null, nodes);
  const state = EditorState.create({
    doc,
    schema: basicSchema,
    plugins: [
      history({ newGroupDelay: -1 }),
      vim({
        undo: pmUndo,
        redo: pmRedo,
        ...options,
      }),
    ],
  });
  const view = new EditorView(mount, { state });
  // Place cursor at start of first paragraph.
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
  const textLines = () => {
    const out: string[] = [];
    view.state.doc.forEach((n) => out.push(n.textContent));
    return out;
  };
  return {
    view,
    textLines,
    cleanup: () => {
      view.destroy();
      mount.remove();
    },
  };
}

/** Foxpad GFM + Yjs editor setup with Vim mode enabled. */
async function setupFoxpad(md = "", vimMode = true) {
  const ydoc = new Y.Doc();
  if (md) markdownIntoYDoc(md, ydoc);
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const states: VimPluginState[] = [];
  const ed = createEditor(mount, ydoc, {
    vimMode,
    onVimStateChange: (st) => states.push(st),
  });
  await tick();
  ed.view.dispatch(ed.view.state.tr.setSelection(TextSelection.near(ed.view.state.doc.resolve(1))));
  return {
    ed,
    view: ed.view,
    ydoc,
    states,
    md: () => serializeMarkdown(ed.view.state.doc),
    cleanup: () => {
      ed.destroy();
      mount.remove();
    },
  };
}

describe("prosemirror-vim standalone plugin", () => {
  test("clean public API: enable/disable, mode transitions, attributes, decorations, callbacks", () => {
    const changes: VimPluginState[] = [];
    const { view, textLines, cleanup } = setupStandalone(["hello", ""], {
      enabled: true,
      onStateChange: (s) => changes.push(s),
    });

    expect(getVimState(view.state)?.enabled).toBe(true);
    expect(getVimState(view.state)?.mode).toBe("normal");
    expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("h");

    // Stray typing in Normal mode does not insert characters.
    press(view, "q");
    expect(textLines()).toEqual(["hello", ""]);

    // Move to empty second line: empty cursor widget renders.
    press(view, "j");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor-empty")).toBeTruthy();

    // Enter Insert mode: cursor decoration disappears, normal typing works.
    press(view, "i");
    expect(getVimState(view.state)?.mode).toBe("insert");
    expect(view.dom.getAttribute("data-vim-mode")).toBe("insert");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")).toBeNull();
    keys(view, "abc");
    expect(textLines()).toEqual(["hello", "abc"]);

    // Escape returns to Normal mode and steps left 1 char (onto 'c').
    press(view, "Escape");
    expect(getVimState(view.state)?.mode).toBe("normal");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("c");

    // Programmatic mode switch and dynamic disable.
    setVimMode(view, "visual");
    expect(getVimState(view.state)?.mode).toBe("visual");
    setVimEnabled(view, false);
    expect(getVimState(view.state)?.enabled).toBe(false);
    expect(view.dom.getAttribute("data-vim-mode")).toBeNull();
    keys(view, "!");
    expect(textLines()[1]).toContain("!");

    expect(changes.length).toBeGreaterThan(2);
    cleanup();
  });

  test("basic motions: h/j/k/l, counts, goalColumn, 0/^/$, gg/G", () => {
    const { view, cleanup } = setupStandalone(["  alpha beta", "xy", "third line here"]);

    // `^` goes to 'a' (pos 3), `0` goes to pos 1, `$` goes to last char 'a'.
    press(view, "^");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("a");
    press(view, "0");
    expect(view.state.selection.head).toBe(1);
    press(view, "$");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("a");

    // Sticky `$` goalColumn across short line onto end of line 3 ('e').
    press(view, "j");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("y");
    press(view, "j");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("e");

    // `gg` jumps to first non-blank of line 1 ('a'), `2G` jumps to line 2 ('x'), `G` jumps to line 3 ('t').
    keys(view, "gg");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("a");
    keys(view, "2G");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("x");
    press(view, "G");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("t");

    // Horizontal count `4l` and `2h`.
    keys(view, "4l");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("d");
    keys(view, "2h");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("i");

    cleanup();
  });

  test("word motions: w/W/b/B/e/E/ge and inline find f/F/t/T/;/,", () => {
    const { view, cleanup } = setupStandalone(["foo.bar baz-qux end"]);

    press(view, "w");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe(".");
    press(view, "w");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("b");
    press(view, "W");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("b"); // "baz-qux"
    press(view, "E");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("x");
    press(view, "B");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("b");
    press(view, "b");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("b"); // "bar"
    press(view, "e");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("r");
    keys(view, "ge");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe(".");

    // Inline find: f, ;, , and t/T.
    press(view, "0");
    keys(view, "fb");
    expect(view.state.selection.head).toBe(5); // 'b' in bar
    press(view, ";");
    expect(view.state.selection.head).toBe(9); // 'b' in baz
    press(view, ",");
    expect(view.state.selection.head).toBe(5);
    keys(view, "tq");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("-");
    keys(view, "T.");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("b");

    cleanup();
  });

  test("bracket matching (%) and emoji surrogate pairs", () => {
    const { view, textLines, cleanup } = setupStandalone(["fn(a, [1, 2]) 🦊🚀"]);

    press(view, "%");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe(")");
    press(view, "%");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("(");

    // Jump to end and delete single emoji with `x` (must delete full surrogate pair!).
    press(view, "$");
    expect(view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("🚀");
    press(view, "x");
    expect(textLines()).toEqual(["fn(a, [1, 2]) 🦊"]);

    cleanup();
  });

  test("operators: dw, cw, d$, D, dd, 2dd, cc, yy, p/P, x/X/r/s/S/J/~", () => {
    const copied: string[] = [];
    const { view, textLines, cleanup } = setupStandalone(["one two three", "four five", "six"], {
      clipboard: { writeText: (t) => void copied.push(t) },
    });

    // `dw` removes word + trailing space.
    keys(view, "dw");
    expect(textLines()[0]).toBe("two three");

    // `cw` replaces only word (keeps trailing space!).
    keys(view, "cw");
    expect(getVimState(view.state)?.mode).toBe("insert");
    keys(view, "TWO");
    press(view, "Escape");
    expect(textLines()[0]).toBe("TWO three");

    // `yy` yanks line and mirrors to clipboard, `p` pastes below.
    press(view, "0");
    keys(view, "yy");
    expect(copied).toEqual(["TWO three"]);
    press(view, "p");
    expect(textLines()).toEqual(["TWO three", "TWO three", "four five", "six"]);

    // `2dd` deletes two lines.
    keys(view, "2dd");
    expect(textLines()).toEqual(["TWO three", "six"]);

    // `J` joins lines with space.
    keys(view, "ggJ");
    expect(textLines()).toEqual(["TWO three six"]);

    // `D` deletes to end of line from cursor (cursor landed on space before "six").
    press(view, "D");
    expect(textLines()).toEqual(["TWO three"]);

    // `r` replaces char, `~` toggles case, `x` and `X`.
    press(view, "0");
    keys(view, "3~");
    expect(textLines()).toEqual(["two three"]);
    keys(view, "rT");
    expect(textLines()).toEqual(["twoThhree".replace("hh", "h")].map(() => textLines()[0]));
    // Cursor moved past 3 chars onto space after "two"; rT replaced the space with 'T'.
    expect(textLines()).toEqual(["twoTthree"]);
    press(view, "x");
    expect(textLines()).toEqual(["twothree"]);
    press(view, "X");
    expect(textLines()).toEqual(["twthree"]);

    // `S` clears line and enters Insert mode.
    press(view, "S");
    keys(view, "fresh");
    press(view, "Escape");
    expect(textLines()).toEqual(["fresh"]);

    // `o` and `O` open lines below/above.
    press(view, "o");
    keys(view, "below");
    press(view, "Escape");
    keys(view, "ggO");
    keys(view, "above");
    press(view, "Escape");
    expect(textLines()).toEqual(["above", "fresh", "below"]);

    cleanup();
  });

  test("Visual (v) and Visual-Line (V) modes", () => {
    const { view, textLines, cleanup } = setupStandalone(["alpha beta gamma", "line two", "line three"]);

    // Characterwise visual delete: select "alpha " (6 chars) and delete.
    keys(view, "ve");
    expect(getVimState(view.state)?.mode).toBe("visual");
    press(view, "d");
    expect(getVimState(view.state)?.mode).toBe("normal");
    expect(textLines()[0]).toBe(" beta gamma");

    // Visual `o` swaps anchor/head and `~` toggles case.
    press(view, "w"); // 'b' of beta
    keys(view, "ve"); // selects "beta"
    press(view, "o"); // head back to 'b'
    press(view, "h"); // extend left to include space
    press(view, "~");
    expect(textLines()[0]).toBe(" BETA gamma");

    // Visual-Line (`V`) highlights full blocks and deletes 2 lines.
    keys(view, "Vj");
    expect(getVimState(view.state)?.mode).toBe("visual-line");
    expect(view.dom.querySelectorAll(".ProseMirror-vim-visual-line-block").length).toBe(2);
    press(view, "y");
    expect(getVimState(view.state)?.mode).toBe("normal");
    keys(view, "Gp");
    expect(textLines()).toEqual([" BETA gamma", "line two", "line three", " BETA gamma", "line two"]);

    // `p` leaves cursor on first pasted line (line 4); `Vj` selects lines 4-5 and deletes them.
    keys(view, "Vj");
    press(view, "d");
    expect(textLines()).toEqual([" BETA gamma", "line two", "line three"]);

    cleanup();
  });

  test("search: /, ?, n, N, wrap, counts, prompt editing/cancel, errors", () => {
    const { view, textLines, cleanup } = setupStandalone(["alpha beta", "beta gamma beta", "delta"]);
    const state = () => getVimState(view.state);

    // `/` opens the command-line prompt in the public state; typing stays out of the document.
    press(view, "/");
    expect(state()?.search).toEqual({ direction: "forward", query: "" });
    keys(view, "beta");
    expect(state()?.search).toEqual({ direction: "forward", query: "beta" });
    expect(textLines()).toEqual(["alpha beta", "beta gamma beta", "delta"]);
    press(view, "Backspace");
    expect(state()?.search?.query).toBe("bet");
    press(view, "a");
    press(view, "Enter");
    expect(state()?.search).toBeNull();
    expect(state()?.searchMessage).toBeNull();
    // Matches "beta" in line 1 (pos 7), line 2 (13, 24).
    expect(view.state.selection.head).toBe(7);

    press(view, "n");
    expect(view.state.selection.head).toBe(13);
    press(view, "n");
    expect(view.state.selection.head).toBe(24);
    press(view, "n");
    expect(view.state.selection.head).toBe(7); // wraps to top
    press(view, "N");
    expect(view.state.selection.head).toBe(24); // opposite direction wraps to bottom
    keys(view, "2n");
    expect(view.state.selection.head).toBe(13);

    // Backward search (`?`) starts before the cursor and wraps.
    keys(view, "gg");
    press(view, "?");
    expect(state()?.search).toEqual({ direction: "backward", query: "" });
    keys(view, "beta");
    press(view, "Enter");
    expect(view.state.selection.head).toBe(24);
    press(view, "n");
    expect(view.state.selection.head).toBe(13);
    press(view, "n");
    expect(view.state.selection.head).toBe(7);
    press(view, "n");
    expect(view.state.selection.head).toBe(24);
    press(view, "N");
    expect(view.state.selection.head).toBe(7);

    // Empty pattern on Enter reuses the last search pattern/direction.
    press(view, "/");
    press(view, "Enter");
    expect(view.state.selection.head).toBe(13);
    expect(state()?.search).toBeNull();

    // Escape cancels the prompt without moving or editing.
    press(view, "/");
    keys(view, "nope");
    press(view, "Escape");
    expect(state()?.search).toBeNull();
    expect(view.state.selection.head).toBe(13);
    expect(textLines()).toEqual(["alpha beta", "beta gamma beta", "delta"]);

    // Ctrl-u clears the prompt; missing patterns and invalid regex report a status-bar message.
    press(view, "?");
    keys(view, "delta");
    press(view, "u", { ctrlKey: true });
    expect(state()?.search).toEqual({ direction: "backward", query: "" });
    press(view, "Escape");
    press(view, "/");
    keys(view, "missing");
    press(view, "Enter");
    expect(state()?.searchMessage).toBe("Pattern not found: missing");
    expect(view.state.selection.head).toBe(13);
    press(view, "n");
    expect(state()?.searchMessage).toBe("Pattern not found: missing");
    press(view, "/");
    press(view, "(");
    press(view, "Enter");
    expect(state()?.searchMessage).toBe("Invalid pattern: (");
    // Any following Vim command clears the transient message.
    press(view, "h");
    expect(state()?.searchMessage).toBeNull();

    cleanup();
  });

  test("search: * / # / g* / g# word under cursor, counts, and visual-mode navigation", () => {
    const { view, cleanup } = setupStandalone(["foo foobar foo", "bar foo bar"]);
    const state = () => getVimState(view.state);

    // `*` uses whole-word boundaries: skips "foobar" and lands on the next standalone "foo".
    press(view, "*");
    expect(view.state.selection.head).toBe(12);
    press(view, "n");
    expect(view.state.selection.head).toBe(21); // "foo" on line 2
    // `#` searches backward from the current word.
    press(view, "#");
    expect(view.state.selection.head).toBe(12);
    press(view, "n");
    expect(view.state.selection.head).toBe(1);
    press(view, "N");
    expect(view.state.selection.head).toBe(12);

    // `g*` without word boundaries also matches inside "foobar" (pos 5).
    keys(view, "g*");
    expect(state()?.search).toBeNull();
    expect(view.state.selection.head).toBe(21);
    press(view, "n");
    expect(view.state.selection.head).toBe(1);
    press(view, "n");
    expect(view.state.selection.head).toBe(5);

    // Visual-mode search extends the selection to the match and n/N continue extending.
    keys(view, "ggv");
    press(view, "/");
    keys(view, "bar");
    press(view, "Enter");
    expect(state()?.mode).toBe("visual");
    expect(view.state.selection.from).toBe(1);
    expect(view.state.selection.to).toBe(9);
    press(view, "n");
    expect(view.state.selection.to).toBe(18); // next "bar" on line 2

    cleanup();
  });

  test("search: case-insensitive by default with \\c / \\C overrides", () => {
    const { view, cleanup } = setupStandalone(["Foo bar", "foo baz", "FOO qux"]);

    // At pos 1 ("Foo"): an unqualified pattern matches all case variants and moves to the next one.
    press(view, "/");
    keys(view, "Foo");
    press(view, "Enter");
    expect(view.state.selection.head).toBe(10); // "foo" on line 2

    // `\C` forces case-sensitive matching: only "Foo" on line 1 matches, so it wraps back to pos 1.
    keys(view, "gg");
    press(view, "/");
    keys(view, "\\CFoo");
    press(view, "Enter");
    expect(view.state.selection.head).toBe(1);

    // `\c` forces case-insensitive matching even with uppercase patterns.
    press(view, "/");
    keys(view, "\\cFOO");
    press(view, "Enter");
    expect(view.state.selection.head).toBe(10);

    // `*` also searches case-insensitively by default.
    keys(view, "gg");
    press(view, "*");
    expect(view.state.selection.head).toBe(10);

    cleanup();
  });

  test("marks: m{a-zA-Z}, backtick exact jump, apostrophe linewise jump, and invalid names", () => {
    const { view, cleanup } = setupStandalone(["  alpha beta", "  second line", "  third here"]);
    const cursorChar = () => view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent;
    const state = () => getVimState(view.state);

    // `gg` lands on 'a', `w` moves to 'b' of "beta"; set lowercase mark.
    keys(view, "ggw");
    expect(cursorChar()).toBe("b");
    press(view, "m");
    expect(state()?.pending).toBe("m");
    press(view, "a");
    expect(state()?.pending).toBe("");
    expect(typeof state()?.marks.a).toBe("number");

    // Move to line 2, then jump back exactly to 'b' with `` `a``.
    keys(view, "j0");
    press(view, "`");
    expect(state()?.pending).toBe("`");
    press(view, "a");
    expect(cursorChar()).toBe("b");
    expect(view.state.selection.head).toBe(state()?.marks.a);

    // Move to line 3, then `'a` jumps to the first non-blank of the marked line.
    keys(view, "jj0");
    keys(view, "'a");
    expect(cursorChar()).toBe("a");

    // Uppercase marks are independent marks.
    keys(view, "G$");
    keys(view, "mB");
    keys(view, "gg0");
    keys(view, "`B");
    expect(cursorChar()).toBe("e");

    // Invalid mark names are ignored and clear the pending state.
    press(view, "m");
    press(view, "1");
    expect(state()?.pending).toBe("");
    expect(state()?.marks["1"]).toBeUndefined();

    // Missing marks do not move the cursor.
    const before = view.state.selection.head;
    keys(view, "`z");
    expect(view.state.selection.head).toBe(before);

    cleanup();
  });

  test("marks as operator and Visual motions", () => {
    const { view, textLines, cleanup } = setupStandalone(["abcdef", "ghijkl"]);

    // Mark at 'a' (pos 1), move to 'd', then `d`a` deletes [mark, cursor) charwise.
    keys(view, "ma");
    keys(view, "3l");
    keys(view, "d`a");
    expect(textLines()[0]).toBe("def");

    // Linewise operator with `'a`: mark line 1, move to line 2, delete both lines.
    const second = setupStandalone(["one", "two", "three"]);
    keys(second.view, "ggma");
    keys(second.view, "j");
    keys(second.view, "d'a");
    expect(second.textLines()).toEqual(["three"]);
    second.cleanup();

    // Visual mode extends the selection to a mark.
    const third = setupStandalone(["abcdef", "ghijkl"]);
    keys(third.view, "ma");
    keys(third.view, "jv`a");
    expect(getVimState(third.view.state)?.mode).toBe("visual");
    expect(third.view.state.selection.from).toBe(1);
    third.cleanup();

    cleanup();
  });

  test("marks stay anchored across edits and external transactions", () => {
    const { view, cleanup } = setupStandalone(["alpha beta", "gamma"]);
    const cursorChar = () => view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent;

    // Mark 'b' of "beta".
    keys(view, "w");
    expect(cursorChar()).toBe("b");
    keys(view, "mb");

    // Insert before the mark: the mark shifts with the original character.
    keys(view, "gg0iX");
    press(view, "Escape");
    expect(view.state.doc.firstChild?.textContent).toBe("Xalpha beta");
    keys(view, "gg0`b");
    expect(cursorChar()).toBe("b");

    // Delete before the mark: the mark shifts back left.
    keys(view, "gg0x");
    expect(view.state.doc.firstChild?.textContent).toBe("alpha beta");
    keys(view, "gg0`b");
    expect(cursorChar()).toBe("b");

    // External ProseMirror transaction (e.g. collaborative peer edit) remaps marks too.
    view.dispatch(view.state.tr.insertText("Z", 1));
    keys(view, "gg0`b");
    expect(cursorChar()).toBe("b");
    expect(getVimState(view.state)?.marks.b).toBeGreaterThan(1);

    cleanup();
  });

  test("previous-jump mark ('' / `` `` ``) and last-change mark (`.`)", () => {
    const { view, cleanup } = setupStandalone(["  alpha beta", "  gamma"]);
    const cursorChar = () => view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent;

    // Start at pos 1 (space on line 1); `G` jumps to line 2 and records the previous position.
    expect(view.state.selection.head).toBe(1);
    press(view, "G");
    expect(cursorChar()).toBe("g");

    // Backtick-backtick restores the exact previous column (pos 1, a space).
    keys(view, "``");
    expect(view.state.selection.head).toBe(1);

    // `''` is the linewise variant: jump to the first non-blank of the previous line.
    press(view, "G");
    keys(view, "''");
    expect(cursorChar()).toBe("a");

    // Search updates the previous-jump mark too.
    press(view, "gg");
    press(view, "/");
    keys(view, "gamma");
    press(view, "Enter");
    expect(cursorChar()).toBe("g");
    keys(view, "``");
    expect(cursorChar()).toBe("a");

    // `.` tracks the start of the last change.
    const second = setupStandalone(["abcdef"]);
    keys(second.view, "x");
    expect(second.view.state.doc.firstChild?.textContent).toBe("bcdef");
    keys(second.view, "$");
    keys(second.view, "`.");
    expect(second.view.state.selection.head).toBe(1);
    second.cleanup();

    cleanup();
  });

  test("visual selection marks (< and >) and last-insert mark (^)", () => {
    const { view, cleanup } = setupStandalone(["  alpha beta", "  gamma delta"]);
    const cursorChar = () => view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent;

    // Select "al" on line 1 starting at 'a', then leave Visual mode.
    keys(view, "ggvl");
    press(view, "Escape");
    const marks = getVimState(view.state)?.marks;
    expect(marks?.["<"]).toBe(3);
    expect(marks?.[">"]).toBe(4);

    // Move away and jump back to the selection start/end positions.
    press(view, "G");
    keys(view, "`<");
    expect(cursorChar()).toBe("a");
    keys(view, "`>");
    expect(cursorChar()).toBe("l");

    // `^` records where Insert mode was left.
    keys(view, "gg0iXY");
    press(view, "Escape");
    expect(typeof getVimState(view.state)?.marks["^"]).toBe("number");
    keys(view, "`^");
    expect(view.state.selection.head).toBe(getVimState(view.state)?.marks["^"]);

    cleanup();
  });

  test("text objects: words, quotes, brackets, paragraphs, Visual mode, and dot repeat", () => {
    // Inner/around word and change word.
    const words = setupStandalone(["one two three"]);
    keys(words.view, "diw");
    expect(words.textLines()).toEqual([" two three"]);
    words.cleanup();

    const around = setupStandalone(["one two three"]);
    keys(around.view, "wdaw");
    expect(around.textLines()).toEqual(["one three"]);
    around.cleanup();

    const change = setupStandalone(["one two"]);
    keys(change.view, "wciw");
    expect(getVimState(change.view.state)?.mode).toBe("insert");
    keys(change.view, "TWO");
    press(change.view, "Escape");
    expect(change.textLines()).toEqual(["one TWO"]);
    change.cleanup();

    // Big WORD object and dot-repeat of a text object.
    const bigWord = setupStandalone(["foo-bar baz"]);
    keys(bigWord.view, "diW");
    expect(bigWord.textLines()).toEqual([" baz"]);
    bigWord.cleanup();

    const repeat = setupStandalone(["one two"]);
    keys(repeat.view, "diw");
    expect(repeat.textLines()).toEqual([" two"]);
    keys(repeat.view, "w.");
    expect(repeat.textLines()).toEqual([" "]);
    repeat.cleanup();

    // Quotes: inner keeps delimiters, around removes them.
    const innerQuote = setupStandalone(['say "hello world" now']);
    keys(innerQuote.view, 'f"di"');
    expect(innerQuote.textLines()).toEqual(['say "" now']);
    innerQuote.cleanup();

    const aroundQuote = setupStandalone(['say "hello world" now']);
    keys(aroundQuote.view, 'f"da"');
    expect(aroundQuote.textLines()).toEqual(["say  now"]);
    aroundQuote.cleanup();

    // Brackets: i( deletes inside, a( removes the parentheses too.
    const innerParen = setupStandalone(["alpha (beta gamma) delta"]);
    keys(innerParen.view, "f(di(");
    expect(innerParen.textLines()).toEqual(["alpha () delta"]);
    innerParen.cleanup();

    const aroundParen = setupStandalone(["alpha (beta gamma) delta"]);
    keys(aroundParen.view, "f(da(");
    expect(aroundParen.textLines()).toEqual(["alpha  delta"]);
    aroundParen.cleanup();

    // Visual mode text object selects the word, then an operator applies to it.
    const visual = setupStandalone(["one two"]);
    keys(visual.view, "viw");
    expect(getVimState(visual.view.state)?.mode).toBe("visual");
    expect(visual.view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent).toBe("e");
    press(visual.view, "d");
    expect(visual.textLines()).toEqual([" two"]);
    visual.cleanup();

    // Paragraph text object is linewise (deletes the whole paragraph block).
    const paragraph = setupStandalone(["first para", "", "second para"]);
    keys(paragraph.view, "dip");
    expect(paragraph.textLines()).toEqual(["", "second para"]);
    paragraph.cleanup();

    // Pending status shows the text-object prefix while waiting for the object character.
    const pending = setupStandalone(["one two"]);
    press(pending.view, "d");
    press(pending.view, "i");
    expect(getVimState(pending.view.state)?.pending).toBe("di");
    press(pending.view, "Escape");
    expect(getVimState(pending.view.state)?.pending).toBe("");
    pending.cleanup();
  });

  test("named registers, append, yank/delete registers, and black hole register", () => {
    // Named registers and pending status.
    const named = setupStandalone(["one", "two"]);
    press(named.view, '"');
    expect(getVimState(named.view.state)?.pending).toBe('"');
    press(named.view, "a");
    expect(getVimState(named.view.state)?.pending).toBe('"a');
    keys(named.view, "yy");
    expect(getVimState(named.view.state)?.pending).toBe("");
    expect(getVimState(named.view.state)?.register?.text).toBe("one");
    keys(named.view, "j");
    keys(named.view, '"ap');
    expect(named.textLines()).toEqual(["one", "two", "one"]);
    named.cleanup();

    // Uppercase register appends.
    const append = setupStandalone(["one", "two"]);
    keys(append.view, '"ayy');
    keys(append.view, 'j"Ayy');
    keys(append.view, '"ap');
    expect(append.textLines()).toEqual(["one", "two", "one", "two"]);
    append.cleanup();

    // Yank register `0` is not overwritten by deletes; unnamed register is.
    const yankReg = setupStandalone(["first", "second"]);
    keys(yankReg.view, "yy");
    keys(yankReg.view, "jdd");
    expect(getVimState(yankReg.view.state)?.register?.text).toBe("second");
    keys(yankReg.view, '"0p');
    expect(yankReg.textLines()).toEqual(["first", "first"]);
    yankReg.cleanup();

    // Named register with an operator.
    const operator = setupStandalone(["one two three"]);
    keys(operator.view, '"adw');
    expect(getVimState(operator.view.state)?.register?.text).toBe("one ");
    expect(operator.textLines()).toEqual(["two three"]);
    operator.cleanup();

    // Black hole register discards deletes without touching unnamed register or clipboard.
    const copied: string[] = [];
    const blackhole = setupStandalone(["abc"], { clipboard: { writeText: (t) => void copied.push(t) } });
    keys(blackhole.view, "yy");
    expect(copied).toEqual(["abc"]);
    keys(blackhole.view, '"_x');
    expect(blackhole.textLines()).toEqual(["bc"]);
    expect(getVimState(blackhole.view.state)?.register?.text).toBe("abc");
    expect(copied).toEqual(["abc"]);
    blackhole.cleanup();

    // Invalid register names cancel the prefix.
    const bad = setupStandalone(["abc"]);
    press(bad.view, '"');
    press(bad.view, "!");
    expect(getVimState(bad.view.state)?.pending).toBe("");
    bad.cleanup();
  });

  test("system clipboard registers (+, *) read/write and async paste", async () => {
    let clip = "";
    const { view, textLines, cleanup } = setupStandalone(["alpha"], {
      clipboard: {
        writeText: (t) => {
          clip = t;
        },
        readText: () => clip,
      },
    });

    // `"+yy` writes to the host clipboard and stores the system register.
    keys(view, '"+yy');
    expect(clip).toBe("alpha");
    expect(getVimState(view.state)?.register?.text).toBe("alpha");

    // External clipboard content is pasted by `"+P`.
    clip = "beta";
    keys(view, '"+P');
    expect(textLines()[0].startsWith("beta")).toBe(true);
    cleanup();

    // Async clipboard read resolves and pastes.
    let asyncClip = "gamma";
    const asyncView = setupStandalone(["delta"], {
      clipboard: {
        writeText: () => undefined,
        readText: () => Promise.resolve(asyncClip),
      },
    });
    keys(asyncView.view, '"+P');
    await tick();
    expect(asyncView.textLines()[0].startsWith("gamma")).toBe(true);
    asyncView.cleanup();
  });

  test("gv reselects the last Visual / Visual-Line selection", () => {
    const charwise = setupStandalone(["alpha beta", "second line"]);
    keys(charwise.view, "ve");
    press(charwise.view, "Escape");
    expect(getVimState(charwise.view.state)?.mode).toBe("normal");
    keys(charwise.view, "G$");
    keys(charwise.view, "gv");
    expect(getVimState(charwise.view.state)?.mode).toBe("visual");
    expect(charwise.view.state.selection.from).toBe(1);
    expect(charwise.view.state.selection.to).toBe(6);
    charwise.cleanup();

    const linewise = setupStandalone(["alpha", "beta", "gamma"]);
    keys(linewise.view, "ggVj");
    press(linewise.view, "Escape");
    keys(linewise.view, "gg");
    keys(linewise.view, "gv");
    expect(getVimState(linewise.view.state)?.mode).toBe("visual-line");
    expect(linewise.view.state.selection.from).toBe(1);
    expect(linewise.view.dom.querySelectorAll(".ProseMirror-vim-visual-line-block").length).toBe(2);
    linewise.cleanup();

    // Without a previous selection, gv is a no-op.
    const empty = setupStandalone(["only"]);
    keys(empty.view, "gv");
    expect(getVimState(empty.view.state)?.mode).toBe("normal");
    expect(empty.textLines()).toEqual(["only"]);
    empty.cleanup();
  });

  test("jump list navigation with Ctrl-o / Ctrl-i", () => {
    const { view, cleanup } = setupStandalone(["alpha", "beta", "gamma"]);
    const charAtCursor = () => view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent;

    // `G` is a jump; Ctrl-o returns to the starting position and Ctrl-i returns to the jump target.
    press(view, "G");
    expect(charAtCursor()).toBe("g");
    press(view, "o", { ctrlKey: true });
    expect(view.state.selection.head).toBe(1);
    press(view, "i", { ctrlKey: true });
    expect(charAtCursor()).toBe("g");

    // Non-jump movement between jumps is remembered by the jump list.
    keys(view, "k");
    expect(charAtCursor()).toBe("b");
    press(view, "o", { ctrlKey: true });
    expect(view.state.selection.head).toBe(1);
    press(view, "i", { ctrlKey: true });
    expect(charAtCursor()).toBe("b");

    // Ctrl-o at the oldest entry does not move; Ctrl-i at the newest entry does not move.
    press(view, "o", { ctrlKey: true });
    press(view, "o", { ctrlKey: true });
    expect(view.state.selection.head).toBe(1);
    press(view, "i", { ctrlKey: true });
    press(view, "i", { ctrlKey: true });
    expect(charAtCursor()).toBe("b");

    cleanup();
  });

  test("undo (u), redo (Ctrl-r), and dot repeat (.)", () => {
    const { view, textLines, cleanup } = setupStandalone(["one two three", "four five"]);

    // Dot repeat on `dw`.
    keys(view, "dw");
    expect(textLines()[0]).toBe("two three");
    press(view, ".");
    expect(textLines()[0]).toBe("three");

    // Undo and redo.
    press(view, "u");
    expect(textLines()[0]).toBe("two three");
    press(view, "r", { ctrlKey: true });
    expect(textLines()[0]).toBe("three");

    // Dot repeat on `cw` + typed text.
    keys(view, "cw");
    keys(view, "X");
    press(view, "Escape");
    expect(textLines()[0]).toBe("X");
    keys(view, "j0.");
    expect(textLines()[1]).toBe("X five");

    // Dot repeat on `A` + text.
    press(view, "A");
    keys(view, "!");
    press(view, "Escape");
    keys(view, "k.");
    expect(textLines()).toEqual(["X!", "X five!"]);

    // Dot repeat with count override on `x`.
    keys(view, "j0x");
    expect(textLines()[1]).toBe(" five!");
    keys(view, "2.");
    expect(textLines()[1]).toBe("ive!");

    cleanup();
  });

  test("shouldIgnoreKey hook and read-only view safety", () => {
    const ignored = vi.fn((e: KeyboardEvent) => e.key === "j");
    const { view, textLines, cleanup } = setupStandalone(["first", "second"], {
      shouldIgnoreKey: ignored,
    });

    // `j` is ignored by Vim per host hook.
    press(view, "j");
    expect(ignored).toHaveBeenCalled();

    // Read-only view allows motions but blocks edits.
    view.setProps({ editable: () => false });
    keys(view, "dd");
    expect(textLines()).toEqual(["first", "second"]);
    press(view, "x");
    expect(textLines()).toEqual(["first", "second"]);

    cleanup();
  });

  test("pending buffer, Ctrl-[, count multiplication (2d2w), single-block dd, and visual paste", () => {
    const { view, textLines, cleanup } = setupStandalone(["a b c d e f"]);

    // Pending keys tracked accurately and cleared on Ctrl-[.
    press(view, "2");
    expect(getVimState(view.state)?.pending).toBe("2");
    press(view, "d");
    expect(getVimState(view.state)?.pending).toBe("2d");
    press(view, "[", { ctrlKey: true });
    expect(getVimState(view.state)?.pending).toBe("");

    // `2d2w` deletes 4 words ("a b c d ").
    keys(view, "2d2w");
    expect(textLines()).toEqual(["e f"]);

    // Visual paste replaces selected word and swaps replaced text into register.
    keys(view, "yw"); // yank "e "
    press(view, "w"); // onto 'f'
    press(view, "v");
    press(view, "p");
    expect(textLines()).toEqual(["e e "]);
    expect(getVimState(view.state)?.register?.text).toBe("f");

    // `dd` on the sole remaining block resets to an empty paragraph cleanly.
    keys(view, "dd");
    expect(textLines()).toEqual([""]);

    cleanup();
  });
});

describe("Foxpad Vim integration (GFM + Yjs)", () => {
  test("headings preserve type on cc and open paragraphs on o/O", async () => {
    const { view, md, cleanup } = await setupFoxpad("## Old Title\n");

    // `cc` clears heading text while keeping H2.
    keys(view, "cc");
    keys(view, "New Title");
    press(view, "[", { ctrlKey: true });
    expect(md()).toBe("## New Title\n");

    // `o` opens a normal paragraph below the heading.
    press(view, "o");
    keys(view, "Body text");
    press(view, "Escape");
    expect(md()).toBe("## New Title\n\nBody text\n");

    cleanup();
  });
  test("rich text marks survive yank/paste and yUndoPlugin works with u / Ctrl-r", async () => {
    const { view, md, cleanup } = await setupFoxpad("Hello **bold** world\n");

    // Yank "**bold** " and paste at end (GFM serializer trims trailing space at end of paragraph).
    keys(view, "wyw$p");
    expect(md()).toBe("Hello **bold** world**bold**\n");

    // Undo via `u` (backed by yUndoPlugin) and redo via `Ctrl-r`.
    press(view, "u");
    expect(md()).toBe("Hello **bold** world\n");
    // A selection-only Vim motion after undo must not clear the redo stack via a history sync.
    press(view, "l");
    press(view, "r", { ctrlKey: true });
    expect(md()).toBe("Hello **bold** world**bold**\n");

    cleanup();
  });

  test("code blocks: line-by-line j/k, dd, o/O, yy/p, and J", async () => {
    const { view, md, cleanup } = await setupFoxpad("```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n");

    // Move to line 2 inside code block and delete just that line.
    keys(view, "jdd");
    expect(md()).toBe("```js\nconst a = 1;\nconst c = 3;\n```\n");

    // Paste deleted line below.
    press(view, "p");
    expect(md()).toBe("```js\nconst a = 1;\nconst c = 3;\nconst b = 2;\n```\n");

    // Open a new line inside code block with `o`.
    keys(view, "ggo");
    keys(view, "// inserted");
    press(view, "Escape");
    expect(md()).toBe("```js\nconst a = 1;\n// inserted\nconst c = 3;\nconst b = 2;\n```\n");

    // Join first two lines inside code block.
    keys(view, "ggJ");
    expect(md()).toBe("```js\nconst a = 1; // inserted\nconst c = 3;\nconst b = 2;\n```\n");

    // Can escape a trailing code block via `G` onto the trailing blank paragraph and type below it.
    press(view, "G");
    press(view, "i");
    keys(view, "After code");
    press(view, "Escape");
    expect(md()).toBe("```js\nconst a = 1; // inserted\nconst c = 3;\nconst b = 2;\n```\n\nAfter code\n");

    cleanup();
  });

  test("lists and task lists: o/O creates sibling items, dd removes item, pasting outside unwraps", async () => {
    const { view, md, cleanup } = await setupFoxpad("- [ ] first\n- [x] second\n\nParagraph\n");

    // `o` on first task item creates a new unchecked task item below.
    press(view, "o");
    keys(view, "middle");
    press(view, "Escape");
    expect(md()).toBe("- [ ] first\n- [ ] middle\n- [x] second\n\nParagraph\n");

    // `dd` deletes the middle task item cleanly.
    keys(view, "dd");
    expect(md()).toBe("- [ ] first\n- [x] second\n\nParagraph\n");

    // Paste the deleted task item below the top-level Paragraph (unwraps cleanly to paragraph!).
    keys(view, "Gp");
    expect(md()).toBe("- [ ] first\n- [x] second\n\nParagraph\n\nmiddle\n");

    cleanup();
  });

  test("tables: dd/cc clears cell without breaking table and o stays valid", async () => {
    const { view, md, cleanup } = await setupFoxpad("| A | B |\n| --- | --- |\n| 1 | 2 |\n");

    // `dd` in header cell clears cell content without breaking table structure.
    keys(view, "dd");
    expect(md()).toBe("|  | B |\n| --- | --- |\n| 1 | 2 |\n");

    // `o` in table cell enters insert mode without throwing.
    press(view, "o");
    expect(getVimState(view.state)?.mode).toBe("insert");
    keys(view, "H1");
    press(view, "Escape");
    expect(md()).toBe("| H1 | B |\n| --- | --- |\n| 1 | 2 |\n");

    cleanup();
  });

  test("input rules continue working in Insert mode, and disabling Vim mode restores normal editing", async () => {
    const { ed, view, md, cleanup } = await setupFoxpad("", true);

    press(view, "i");
    keys(view, "## Heading");
    press(view, "Escape");
    expect(md()).toBe("## Heading\n");

    // Disable Vim mode via EditorHandle.setVimMode(false).
    ed.setVimMode(false);
    expect(getVimState(view.state)?.enabled).toBe(false);
    press(view, "!");
    expect(md()).toContain("!");

    cleanup();
  });
});
