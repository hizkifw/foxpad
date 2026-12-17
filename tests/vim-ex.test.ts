// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";
import { history, redo as pmRedo, undo as pmUndo } from "prosemirror-history";
import { schema as basicSchema } from "prosemirror-schema-basic";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { getVimState, vim, type VimOptions } from "../src/client/editor/vim/index";
import {
  ExCommandRegistry,
  ExError,
  backspaceBuffer,
  createCommandLine,
  deleteBuffer,
  deleteToStartBuffer,
  deleteWordBackwardBuffer,
  insertBufferText,
  moveBufferCursor,
  moveBufferCursorToEnd,
  moveBufferCursorToStart,
  parseExLine,
  parseExRange,
  replaceBuffer,
} from "../src/client/editor/vim/ex/index";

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
      if (!textHandled) view.dispatch(view.state.tr.insertText(key, from, to));
    }
  }
  return !!handled;
}

function keys(view: EditorView, seq: string): void {
  for (const ch of seq) press(view, ch);
}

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
    plugins: [history({ newGroupDelay: -1 }), vim({ undo: pmUndo, redo: pmRedo, ...options })],
  });
  const view = new EditorView(mount, { state });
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

describe("Ex command parser", () => {
  test("parses empty lines, names, bangs, aliases, and raw arguments", () => {
    expect(parseExLine("")).toBeNull();
    expect(parseExLine("   ")).toBeNull();
    expect(parseExLine("d")).toEqual({ raw: "d", range: null, name: "d", bang: false, args: "" });
    expect(parseExLine("  delete! a")).toEqual({
      raw: "  delete! a",
      range: null,
      name: "delete",
      bang: true,
      args: "a",
    });
    expect(parseExLine("s/foo/bar/g")).toEqual({
      raw: "s/foo/bar/g",
      range: null,
      name: "s",
      bang: false,
      args: "/foo/bar/g",
    });
  });

  test("parses ranges, marks, searches, and offsets", () => {
    expect(parseExLine("%y")).toEqual({
      raw: "%y",
      range: {
        start: { kind: "line", line: 1 },
        end: { kind: "last" },
        separator: ",",
      },
      name: "y",
      bang: false,
      args: "",
    });
    expect(parseExLine("2,4delete a")).toMatchObject({
      range: {
        start: { kind: "line", line: 2 },
        end: { kind: "line", line: 4 },
        separator: ",",
      },
      name: "delete",
      args: "a",
    });
    expect(parseExLine(".+1;$-2d")).toMatchObject({
      range: {
        start: { kind: "current", offset: 1 },
        end: { kind: "last", offset: -2 },
        separator: ";",
      },
      name: "d",
    });
    expect(parseExLine("'<,'>s/foo/bar/g")).toMatchObject({
      range: {
        start: { kind: "mark", mark: "<" },
        end: { kind: "mark", mark: ">" },
        separator: ",",
      },
      name: "s",
      args: "/foo/bar/g",
    });
    expect(parseExLine("/foo\\/bar/+1d")).toMatchObject({
      range: {
        start: { kind: "search", pattern: "foo/bar", direction: "forward", offset: 1 },
        end: null,
        separator: null,
      },
      name: "d",
    });
    expect(parseExLine("?baz?y")).toMatchObject({
      range: { start: { kind: "search", pattern: "baz", direction: "backward" } },
      name: "y",
    });
    // `\?` inside `?...?` must remain a literal-`?` escape for the regex engine.
    expect(parseExLine("?x\\?y?d")).toMatchObject({
      range: { start: { kind: "search", pattern: "x\\?y", direction: "backward" } },
      name: "d",
    });
    // Range-only lines (line number jumps) and `+`/`-` are valid.
    expect(parseExLine("999")).toEqual({
      raw: "999",
      range: {
        start: { kind: "line", line: 999 },
        end: null,
        separator: null,
      },
      name: "",
      bang: false,
      args: "",
    });
    expect(parseExLine("+")).toMatchObject({
      range: { start: { kind: "current", offset: 1 }, end: null },
      name: "",
    });
    expect(parseExLine("$")).toMatchObject({
      range: { start: { kind: "last" }, end: null },
      name: "",
    });
  });

  test("rejects malformed ranges and commands", () => {
    expect(() => parseExRange("%")).not.toThrow();
    expect(() => parseExRange("1,2,3")).toThrow(ExError);
    expect(() => parseExLine("1,2,3")).toThrow(ExError);
    expect(() => parseExLine("'")).toThrow(ExError);
    expect(() => parseExLine("/unterminated")).toThrow(ExError);
  });
});

describe("command-line buffer operations", () => {
  test("inserts, deletes, moves, and replaces text with a caret", () => {
    let buf = createCommandLine("hello");
    expect(buf).toEqual({ text: "hello", cursor: 5 });
    buf = moveBufferCursor(buf, -2);
    expect(buf).toEqual({ text: "hello", cursor: 3 });
    buf = insertBufferText(buf, "X");
    expect(buf).toEqual({ text: "helXlo", cursor: 4 });
    buf = backspaceBuffer(buf);
    expect(buf).toEqual({ text: "hello", cursor: 3 });
    buf = deleteBuffer(buf);
    expect(buf).toEqual({ text: "helo", cursor: 3 });
    buf = moveBufferCursorToStart(buf);
    expect(buf.cursor).toBe(0);
    buf = moveBufferCursorToEnd(buf);
    expect(buf.cursor).toBe(4);
    buf = deleteToStartBuffer(buf);
    expect(buf).toEqual({ text: "", cursor: 0 });
    buf = replaceBuffer(buf, "one two");
    expect(buf).toEqual({ text: "one two", cursor: 7 });
    expect(deleteWordBackwardBuffer(buf)).toEqual({ text: "one ", cursor: 4 });
    expect(deleteWordBackwardBuffer({ text: "one two  ", cursor: 9 })).toEqual({ text: "one ", cursor: 4 });
    // Surrogate pairs are deleted as one character.
    expect(backspaceBuffer({ text: "🦊x", cursor: 2 })).toEqual({ text: "x", cursor: 0 });
  });
});

describe("Ex command registry", () => {
  test("resolves exact names, aliases, unique prefixes, and reports errors", () => {
    const registry = new ExCommandRegistry();
    registry.register({ name: "delete", aliases: ["d"], run: () => ({ ok: true }) });
    registry.register({ name: "yank", aliases: ["y"], run: () => ({ ok: true }) });

    expect(registry.resolve("delete").ok).toBe(true);
    expect(registry.resolve("d").ok).toBe(true);
    expect(registry.resolve("del").ok).toBe(true);
    if (registry.resolve("del").ok) expect(registry.resolve("del")).toMatchObject({ command: { name: "delete" } });
    expect(registry.resolve("z")).toEqual({ ok: false, error: "E492: Not an editor command: z" });
    expect(() => registry.register({ name: "delete", run: () => ({ ok: true }) })).toThrow();
  });

  test("ambiguous prefixes and thrown ExError become command failures", () => {
    const registry = new ExCommandRegistry();
    registry.register({ name: "delete", run: () => ({ ok: true }) });
    registry.register({ name: "delimiter", run: () => ({ ok: true }) });
    expect(registry.resolve("del")).toEqual({ ok: false, error: "E464: Ambiguous use of del" });

    registry.register({
      name: "boom",
      run: () => {
        throw new ExError("E999: boom");
      },
    });
    const ctx = {} as Parameters<typeof registry.execute>[1];
    expect(registry.execute("boom", ctx)).toEqual({ ok: false, error: "E999: boom" });
  });
});

describe("Ex command-line integration", () => {
  test("opens/closes the prompt, edits text with a caret, cancels, and keeps history", () => {
    const { view, textLines, cleanup } = setupStandalone(["one", "two", "three"]);

    press(view, ":");
    expect(getVimState(view.state)?.commandLine).toEqual({ kind: "ex", text: "", cursor: 0 });
    keys(view, "2d");
    expect(getVimState(view.state)?.commandLine).toEqual({ kind: "ex", text: "2d", cursor: 2 });
    press(view, "ArrowLeft");
    expect(getVimState(view.state)?.commandLine).toEqual({ kind: "ex", text: "2d", cursor: 1 });
    press(view, "X");
    expect(getVimState(view.state)?.commandLine).toEqual({ kind: "ex", text: "2Xd", cursor: 2 });
    press(view, "Escape");
    expect(getVimState(view.state)?.commandLine).toBeNull();
    expect(textLines()).toEqual(["one", "two", "three"]);

    // Ctrl-u clears the prompt; Ctrl-w deletes a word.
    press(view, ":");
    keys(view, "delete a");
    press(view, "u", { ctrlKey: true });
    expect(getVimState(view.state)?.commandLine?.text).toBe("");
    keys(view, "delete two");
    press(view, "w", { ctrlKey: true });
    expect(getVimState(view.state)?.commandLine?.text).toBe("delete ");
    press(view, "Escape");

    // Executed commands populate history; Up/Down recall entries.
    keys(view, ":2d");
    press(view, "Enter");
    expect(getVimState(view.state)?.commandLine).toBeNull();
    expect(textLines()).toEqual(["one", "three"]);
    press(view, ":");
    press(view, "ArrowUp");
    expect(getVimState(view.state)?.commandLine?.text).toBe("2d");
    press(view, "ArrowDown");
    expect(getVimState(view.state)?.commandLine?.text).toBe("");
    press(view, "Escape");

    cleanup();
  });

  test(":delete / :yank support ranges, marks, search addresses, counts, registers, and errors", () => {
    const first = setupStandalone(["one", "two", "three"]);
    keys(first.view, ":2d");
    press(first.view, "Enter");
    expect(first.textLines()).toEqual(["one", "three"]);
    keys(first.view, ":1+1d");
    press(first.view, "Enter");
    expect(first.textLines()).toEqual(["one"]);
    first.cleanup();

    // Explicit range, named register, and paste from that register.
    const named = setupStandalone(["one", "two", "three"]);
    keys(named.view, ":1,2delete a");
    press(named.view, "Enter");
    expect(named.textLines()).toEqual(["three"]);
    expect(getVimState(named.view.state)?.register?.text).toBe("one\ntwo");
    keys(named.view, '"ap');
    expect(named.textLines()).toEqual(["three", "one", "two"]);
    named.cleanup();

    // Default count argument.
    const count = setupStandalone(["one", "two", "three"]);
    keys(count.view, ":d 2");
    press(count.view, "Enter");
    expect(count.textLines()).toEqual(["three"]);
    count.cleanup();

    // Mark and search range addresses.
    const addresses = setupStandalone(["one", "two", "three", "four"]);
    keys(addresses.view, "jma");
    keys(addresses.view, "G");
    keys(addresses.view, ":'ad");
    press(addresses.view, "Enter");
    expect(addresses.textLines()).toEqual(["one", "three", "four"]);
    keys(addresses.view, "gg:/three/d");
    press(addresses.view, "Enter");
    expect(addresses.textLines()).toEqual(["one", "four"]);
    addresses.cleanup();

    // Search yank updates the unnamed register.
    const yank = setupStandalone(["one", "two", "three"]);
    keys(yank.view, ":/three/y");
    press(yank.view, "Enter");
    expect(getVimState(yank.view.state)?.register?.text).toBe("three");
    yank.cleanup();

    // Visual `:` pre-fills the linewise visual range and runs the command on it.
    const visual = setupStandalone(["one", "two", "three"]);
    keys(visual.view, "Vj");
    press(visual.view, ":");
    expect(getVimState(visual.view.state)?.mode).toBe("normal");
    expect(getVimState(visual.view.state)?.commandLine?.text).toBe("'<,'>");
    keys(visual.view, "d");
    press(visual.view, "Enter");
    expect(visual.textLines()).toEqual(["three"]);
    visual.cleanup();

    // User-facing errors land in the status message.
    const errors = setupStandalone(["one"]);
    keys(errors.view, ":frobnicate");
    press(errors.view, "Enter");
    expect(getVimState(errors.view.state)?.searchMessage).toBe("E492: Not an editor command: frobnicate");
    keys(errors.view, ":99d");
    press(errors.view, "Enter");
    expect(getVimState(errors.view.state)?.searchMessage).toBe("E16: Invalid range");
    keys(errors.view, ":'zd");
    press(errors.view, "Enter");
    expect(getVimState(errors.view.state)?.searchMessage).toBe("E20: Mark not set");
    keys(errors.view, ":d nonsense");
    press(errors.view, "Enter");
    expect(getVimState(errors.view.state)?.searchMessage).toBe("E488: Trailing characters: nonsense");
    errors.cleanup();
  });

  test("Ex ranges: explicit range+count, line-wise search addresses, ; separator, escapes, $ and %", () => {
    const count = setupStandalone(["a", "b", "c", "d"]);
    keys(count.view, ":2d 2");
    press(count.view, "Enter");
    expect(count.textLines()).toEqual(["a", "d"]);
    count.cleanup();

    // `/foo/` starts searching after the current line, not from the cursor column on the current line.
    const search = setupStandalone(["x foo", "foo bar", "end"]);
    keys(search.view, ":/foo/d");
    press(search.view, "Enter");
    expect(search.textLines()).toEqual(["x foo", "end"]);
    search.cleanup();

    // `;` resolves the second search address after the first resolved line.
    const semi = setupStandalone(["start", "foo bar", "foo line", "bar end", "tail"]);
    keys(semi.view, ":/foo/;/bar/d");
    press(semi.view, "Enter");
    expect(semi.textLines()).toEqual(["start", "tail"]);
    semi.cleanup();

    // Literal `?` inside a `?...?` address must not become a regex quantifier.
    const escaped = setupStandalone(["y", "x?y"]);
    keys(escaped.view, "G");
    keys(escaped.view, ":?x\\?y?d");
    press(escaped.view, "Enter");
    expect(escaped.textLines()).toEqual(["y"]);
    escaped.cleanup();

    const dollar = setupStandalone(["one", "two", "three"]);
    keys(dollar.view, ":$d");
    press(dollar.view, "Enter");
    expect(dollar.textLines()).toEqual(["one", "two"]);
    dollar.cleanup();

    const all = setupStandalone(["one", "two", "three"]);
    keys(all.view, ":%d");
    press(all.view, "Enter");
    expect(all.textLines()).toEqual([""]);
    all.cleanup();

    const single = setupStandalone(["only"]);
    keys(single.view, ":d");
    press(single.view, "Enter");
    expect(single.textLines()).toEqual([""]);
    single.cleanup();
  });

  test("line-number-only commands jump to the line and update the jump list", () => {
    const { view, cleanup } = setupStandalone(["one", "two", "three"]);
    const cursorChar = () => view.dom.querySelector(".ProseMirror-vim-cursor")?.textContent;

    keys(view, ":3");
    press(view, "Enter");
    expect(getVimState(view.state)?.commandLine).toBeNull();
    expect(cursorChar()).toBe("t");
    press(view, "o", { ctrlKey: true });
    expect(cursorChar()).toBe("o");

    keys(view, ":$");
    press(view, "Enter");
    expect(cursorChar()).toBe("t");

    keys(view, ":99");
    press(view, "Enter");
    expect(getVimState(view.state)?.searchMessage).toBe("E16: Invalid range");
    cleanup();
  });

  test("Ex read-only safety, Ctrl chords in prompt, visual prompt escape/gv, registers, and undo", () => {
    // Read-only views reject mutating Ex commands but still allow yanks.
    const readonly = setupStandalone(["one", "two"]);
    readonly.view.setProps({ editable: () => false });
    keys(readonly.view, ":1d");
    press(readonly.view, "Enter");
    expect(readonly.textLines()).toEqual(["one", "two"]);
    expect(getVimState(readonly.view.state)?.searchMessage).toBe("E45: 'readonly' option is set");
    keys(readonly.view, ":1y");
    press(readonly.view, "Enter");
    expect(getVimState(readonly.view.state)?.register?.text).toBe("one");
    readonly.cleanup();

    // Unhandled Ctrl chords are swallowed while the prompt is open.
    const ctrl = setupStandalone(["one", "two"]);
    press(ctrl.view, ":");
    keys(ctrl.view, "1d");
    expect(press(ctrl.view, "r", { ctrlKey: true })).toBe(true);
    expect(press(ctrl.view, "z", { ctrlKey: true })).toBe(true);
    expect(press(ctrl.view, "v", { ctrlKey: true })).toBe(true);
    expect(getVimState(ctrl.view.state)?.commandLine?.text).toBe("1d");
    expect(ctrl.textLines()).toEqual(["one", "two"]);
    press(ctrl.view, "Escape");
    ctrl.cleanup();

    // Charwise Visual `:` prefills the range, and Escape preserves last visual mode for `gv`.
    const visual = setupStandalone(["alpha beta", "gamma delta"]);
    keys(visual.view, "vll");
    press(visual.view, ":");
    expect(getVimState(visual.view.state)?.commandLine?.text).toBe("'<,'>");
    expect(getVimState(visual.view.state)?.mode).toBe("normal");
    press(visual.view, "Escape");
    expect(getVimState(visual.view.state)?.commandLine).toBeNull();
    keys(visual.view, "gv");
    expect(getVimState(visual.view.state)?.mode).toBe("visual");
    visual.cleanup();

    // Black-hole delete leaves registers/clipboard untouched; system register yank mirrors clipboard.
    const copied: string[] = [];
    const blackhole = setupStandalone(["one", "two"], {
      clipboard: { writeText: (t) => void copied.push(t) },
    });
    keys(blackhole.view, "yy");
    expect(copied).toEqual(["one"]);
    keys(blackhole.view, ":1d _");
    press(blackhole.view, "Enter");
    expect(blackhole.textLines()).toEqual(["two"]);
    expect(getVimState(blackhole.view.state)?.register?.text).toBe("one");
    expect(copied).toEqual(["one"]);
    blackhole.cleanup();

    const clipboard = setupStandalone(["alpha", "beta"], {
      clipboard: { writeText: (t) => void copied.push(t) },
    });
    keys(clipboard.view, ":2y +");
    press(clipboard.view, "Enter");
    expect(getVimState(clipboard.view.state)?.register?.text).toBe("beta");
    expect(copied[copied.length - 1]).toBe("beta");
    clipboard.cleanup();

    // Uppercase register append through Ex yank.
    const append = setupStandalone(["one", "two"]);
    keys(append.view, ":1y a");
    press(append.view, "Enter");
    keys(append.view, ":2y A");
    press(append.view, "Enter");
    keys(append.view, '"ap');
    expect(append.textLines()).toEqual(["one", "two", "one", "two"]);
    append.cleanup();

    // `:d` participates in normal undo history as one step.
    const undo = setupStandalone(["one", "two", "three"]);
    keys(undo.view, "j");
    const beforeDelete = undo.view.state.selection.head;
    keys(undo.view, ":2d");
    press(undo.view, "Enter");
    expect(undo.textLines()).toEqual(["one", "three"]);
    press(undo.view, "u");
    expect(undo.textLines()).toEqual(["one", "two", "three"]);
    expect(undo.view.state.selection.head).toBe(beforeDelete);
    undo.cleanup();
  });

  test("host apps can register extra Ex commands", () => {
    const { view, cleanup } = setupStandalone(["one"], {
      exCommands: [
        {
          name: "echo",
          aliases: ["e"],
          run(ctx) {
            ctx.message(`echo:${ctx.args}:${ctx.range.startIndex}`);
            return { ok: true };
          },
        },
      ],
    });
    keys(view, ":echo hello");
    press(view, "Enter");
    expect(getVimState(view.state)?.searchMessage).toBe("echo:hello:0");
    cleanup();
  });
});
