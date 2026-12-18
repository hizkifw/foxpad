// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { toggleMark } from "prosemirror-commands";
import { undoInputRule } from "prosemirror-inputrules";
import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { createEditor, isAutoPunctuationEnabled, type EditorOptions } from "../src/client/editor/index";
import { schema } from "../src/client/editor/schema";
import { markdownIntoYDoc } from "../src/client/io/markdown-io";

const tick = () => new Promise((r) => setTimeout(r, 10));

async function setup(md = "", opts: EditorOptions = {}) {
  const ydoc = new Y.Doc();
  if (md) markdownIntoYDoc(md, ydoc);
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  let changes = 0;
  const ed = createEditor(mount, ydoc, { onChange: () => changes++, ...opts });
  await tick();
  return { ydoc, ed, view: ed.view, changes: () => changes };
}

function typeText(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

/** Presses Backspace through the editor keymap (bound to `undoInputRule`). */
function backspace(view: EditorView): boolean {
  const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
  return !!view.someProp("handleKeyDown", (f) => f(view, event));
}

/** Types `input` into a fresh empty editor and returns the resulting text. */
async function typed(input: string, autoPunctuation = true): Promise<string> {
  const { view, ed } = await setup("", { autoPunctuation });
  typeText(view, input);
  const text = view.state.doc.textContent;
  ed.destroy();
  return text;
}

const CODE_SAMPLES = `"hello" 'a' a--b a---b ... -> != <= (c) 1/2 `;

describe("auto punctuation: enablement", () => {
  test("disabled by default: typing leaves raw ASCII untouched", async () => {
    const { view, ed } = await setup();
    expect(isAutoPunctuationEnabled(view.state)).toBe(false);
    const input = `"hi" it's a--b a---b ... -> (c) 1/2 `;
    typeText(view, input);
    expect(view.state.doc.textContent).toBe(input);
    ed.destroy();
  });

  test("autoPunctuation option enables it from the start", async () => {
    const { view, ed } = await setup("", { autoPunctuation: true });
    expect(isAutoPunctuationEnabled(view.state)).toBe(true);
    typeText(view, `"hi"`);
    expect(view.state.doc.textContent).toBe("“hi”");
    ed.destroy();
  });

  test("setAutoPunctuation toggles immediately without changing the document", async () => {
    const { view, ed, changes } = await setup();
    typeText(view, `"a" `);
    expect(view.state.doc.textContent).toBe(`"a" `);

    const before = changes();
    const doc = view.state.doc;
    ed.setAutoPunctuation(true);
    expect(isAutoPunctuationEnabled(view.state)).toBe(true);
    expect(view.state.doc).toBe(doc);
    expect(changes()).toBe(before);
    typeText(view, `"b" `);
    expect(view.state.doc.textContent).toBe(`"a" “b” `);

    ed.setAutoPunctuation(false);
    expect(isAutoPunctuationEnabled(view.state)).toBe(false);
    typeText(view, `"c" -> ...`);
    expect(view.state.doc.textContent).toBe(`"a" “b” "c" -> ...`);
    ed.destroy();
  });
});

describe("auto punctuation: replacements", () => {
  test.each([
    [`"hello"`, "“hello”"],
    [`("hi")`, "(“hi”)"],
    [`'hello'`, "‘hello’"],
    [`it's don't`, "it’s don’t"],
    [`—"hi"`, "—“hi”"],
    [`"Wait—"`, "“Wait—”"],
    [`'Wait—'`, "‘Wait—’"],
    [`“Wait—"`, "“Wait—”"],
    [`'it’s—'`, "‘it’s—’"],
    [`["x"] {'y'}`, "[“x”] {‘y’}"],
  ])("smart quotes: %s", async (input, expected) => {
    expect(await typed(input)).toBe(expected);
  });

  test.each([
    ["10--20", "10–20"],
    ["foo --", "foo –"],
    ["foo ---", "foo —"],
    ["wait---really", "wait—really"],
    ["foo -->", "foo →"],
    ["-->", "→"],
  ])("dashes: %s", async (input, expected) => {
    expect(await typed(input)).toBe(expected);
  });

  test("--- at the start of an empty paragraph still creates a horizontal rule", async () => {
    const { view, ed } = await setup("", { autoPunctuation: true });
    typeText(view, "---");
    expect(view.state.doc.firstChild!.type.name).toBe("horizontal_rule");
    expect(view.state.doc.textContent).toBe("");
    ed.destroy();
  });

  test("ellipsis", async () => {
    expect(await typed("wait...")).toBe("wait…");
  });

  test.each([
    ["->", "→"],
    ["<-", "←"],
    ["<->", "↔"],
    ["-->", "→"],
    ["=>", "⇒"],
    ["==>", "⇒"],
    ["<=>", "⇔"],
    ["a -> b", "a → b"],
  ])("arrows: %s", async (input, expected) => {
    expect(await typed(input)).toBe(expected);
  });

  test.each([
    ["!=", "≠"],
    ["<=", "≤"],
    [">=", "≥"],
    ["+-", "±"],
    ["(c)", "©"],
    ["(C)", "©"],
    ["(r)", "®"],
    ["(R)", "®"],
    ["(tm)", "™"],
    ["(TM)", "™"],
  ])("math & symbols: %s", async (input, expected) => {
    expect(await typed(input)).toBe(expected);
  });

  test.each([
    ["1/2 ", "½ "],
    ["1/4.", "¼."],
    ["3/4)", "¾)"],
    ["(1/2)", "(½)"],
    ["about 3/4, roughly", "about ¾, roughly"],
    ["1/2026 ", "1/2026 "],
    ["https://x/1/2 ", "https://x/1/2 "],
    ["11/2 ", "11/2 "],
  ])("fractions: %s", async (input, expected) => {
    expect(await typed(input)).toBe(expected);
  });
});

describe("auto punctuation: code exclusion", () => {
  test("inside a code block everything stays raw ASCII", async () => {
    const { view, ed } = await setup("```\nx\n```\n", { autoPunctuation: true });
    let end = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === "code_block") end = pos + 1 + node.content.size;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)));
    typeText(view, CODE_SAMPLES);
    const block = view.state.doc.firstChild!;
    expect(block.type.name).toBe("code_block");
    expect(block.textContent).toBe(`x${CODE_SAMPLES}`);
    ed.destroy();
  });

  test("with the inline code mark toggled on everything stays raw ASCII", async () => {
    const { view, ed } = await setup("", { autoPunctuation: true });
    expect(toggleMark(schema.marks.code)(view.state, view.dispatch)).toBe(true);
    typeText(view, CODE_SAMPLES);
    const para = view.state.doc.firstChild!;
    expect(para.textContent).toBe(CODE_SAMPLES);
    para.forEach((child) => expect(schema.marks.code.isInSet(child.marks)).toBeTruthy());
    ed.destroy();
  });

  test("typing inside existing inline code stays raw ASCII", async () => {
    const { view, ed } = await setup("a `xy` b\n", { autoPunctuation: true });
    // doc(0) > paragraph(1): "a " = 1..3, "x" = 3, cursor between x and y = 4.
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)));
    typeText(view, CODE_SAMPLES);
    expect(view.state.doc.textContent).toBe(`a x${CODE_SAMPLES}y b`);
    ed.destroy();
  });

  test("text right after inline code is formatted once the code mark is left", async () => {
    const { view, ed } = await setup("", { autoPunctuation: true });
    toggleMark(schema.marks.code)(view.state, view.dispatch);
    typeText(view, "a--b");
    toggleMark(schema.marks.code)(view.state, view.dispatch);
    typeText(view, " c--d");
    expect(view.state.doc.textContent).toBe("a--b c–d");
    ed.destroy();
  });
});

describe("auto punctuation: Backspace undo", () => {
  test.each([
    ["opening curly quote", `"`, "“", `"`],
    ["opening curly quote after bracket", `("`, "(“", `("`],
    ["closing curly quote", `a"`, "a”", `a"`],
    ["apostrophe", "it'", "it’", "it'"],
    ["en dash", "a--", "a–", "a--"],
    ["em dash", "a---", "a—", "a–-"],
    ["ellipsis", "wait...", "wait…", "wait..."],
    ["arrow", "->", "→", "->"],
    ["double arrow", "=>", "⇒", "=>"],
    ["fraction", "1/2 ", "½ ", "1/2 "],
    ["copyright", "(c)", "©", "(c)"],
  ])("%s", async (_name, input, formatted, reverted) => {
    const { view, ed } = await setup("", { autoPunctuation: true });
    typeText(view, input);
    expect(view.state.doc.textContent).toBe(formatted);
    expect(backspace(view)).toBe(true);
    expect(view.state.doc.textContent).toBe(reverted);
    ed.destroy();
  });

  test("undoInputRule command reverts directly and only once", async () => {
    const { view, ed } = await setup("", { autoPunctuation: true });
    typeText(view, "x->");
    expect(view.state.doc.textContent).toBe("x→");
    expect(undoInputRule(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.textContent).toBe("x->");
    expect(undoInputRule(view.state)).toBe(false);
    ed.destroy();
  });
});
