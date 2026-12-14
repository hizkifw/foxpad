// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOMParser as PMDOMParser, DOMSerializer, Slice } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import { createEditor, looksLikeMarkdown } from "../src/client/editor/index";
import { parseMarkdown, serializeMarkdown } from "../src/client/editor/markdown";
import { insertTable, toggleList, insertHorizontalRule } from "../src/client/editor/plugins";
import { schema } from "../src/client/editor/schema";
import { createToolbar, normalizeHref } from "../src/client/editor/toolbar";
import { markdownIntoYDoc, yDocToMarkdown } from "../src/client/io/markdown-io";

const tick = () => new Promise((r) => setTimeout(r, 10));

async function setup(md = "") {
  const ydoc = new Y.Doc();
  if (md) markdownIntoYDoc(md, ydoc);
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  let changes = 0;
  const ed = createEditor(mount, ydoc, { onChange: () => changes++ });
  await tick();
  return { ydoc, mount, ed, view: ed.view, changes: () => changes };
}

function typeText(view: import("prosemirror-view").EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

describe("editor", () => {
  test("renders Y.Doc content and writes edits back", async () => {
    const { view, ydoc, changes, ed } = await setup("# Hi\n\n- [x] done\n");
    expect(serializeMarkdown(view.state.doc)).toBe("# Hi\n\n- [x] done\n");
    expect(view.dom.querySelector("li.fp-task-item input[type=checkbox]")).toBeTruthy();
    view.dispatch(view.state.tr.insertText("!", 3));
    expect(yDocToMarkdown(ydoc)).toBe("# Hi!\n\n- [x] done\n");
    expect(changes()).toBeGreaterThan(0);
    ed.destroy();
  });

  test("checkbox click toggles checked", async () => {
    const { view, ydoc, ed } = await setup("- [ ] task\n");
    const cb = view.dom.querySelector<HTMLInputElement>(".fp-task-item input")!;
    cb.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(yDocToMarkdown(ydoc)).toBe("- [x] task\n");
    ed.destroy();
  });

  test("input rules", async () => {
    const { view, ed } = await setup();
    typeText(view, "## ");
    expect(view.state.doc.firstChild!.type.name).toBe("heading");
    typeText(view, "Title **bold** ");
    expect(serializeMarkdown(view.state.doc)).toBe("## Title **bold**\n");
    ed.destroy();
  });

  test("task input rule from bullet", async () => {
    const { view, ed } = await setup();
    typeText(view, "- [x] ");
    typeText(view, "done");
    expect(serializeMarkdown(view.state.doc)).toBe("- [x] done\n");
    ed.destroy();
  });

  test("commands: lists, table, hr", async () => {
    const { view, ed } = await setup("item\n");
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
    toggleList(schema.nodes.bullet_list)(view.state, view.dispatch);
    expect(serializeMarkdown(view.state.doc)).toBe("- item\n");
    toggleList(schema.nodes.task_list)(view.state, view.dispatch);
    expect(serializeMarkdown(view.state.doc)).toBe("- [ ] item\n");
    toggleList(schema.nodes.ordered_list)(view.state, view.dispatch);
    expect(serializeMarkdown(view.state.doc)).toBe("1. item\n");
    view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
    expect(insertHorizontalRule(view.state, view.dispatch)).toBe(true);
    expect(insertTable()(view.state, view.dispatch)).toBe(true);
    const md = serializeMarkdown(view.state.doc);
    expect(md).toContain("| --- | --- | --- |");
    expect(md).toBe("1. item\n\n   ---\n\n   |  |  |  |\n   | --- | --- | --- |\n   |  |  |  |\n   |  |  |  |\n");
    expect(serializeMarkdown(parseMarkdown(md))).toBe(md);
    ed.destroy();
  });

  test("markdown paste via clipboardTextParser", async () => {
    const { view, ed } = await setup();
    expect(looksLikeMarkdown("# Title\n\ntext")).toBe(true);
    expect(looksLikeMarkdown("just some words")).toBe(false);
    const slice = view.someProp("clipboardTextParser", (f) => f("# T\n\n- [ ] a\n", view.state.selection.$from, false, view)) as Slice;
    view.dispatch(view.state.tr.replaceSelection(slice));
    expect(serializeMarkdown(view.state.doc)).toBe("# T\n\n- [ ] a\n");
    ed.destroy();
  });

  test("toolbar renders and tracks state", async () => {
    const { view, ed } = await setup("**b** text\n\n| a |\n| --- |\n| 1 |\n");
    const tbMount = document.createElement("div");
    document.body.appendChild(tbMount);
    const tb = createToolbar(tbMount, () => view);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
    tb.update();
    expect(tbMount.querySelector('[data-cmd="bold"]')!.classList.contains("fp-active")).toBe(true);
    expect(tbMount.querySelector(".fp-tb-table-group")!.classList.contains("fp-hidden")).toBe(true);
    // Move into the table.
    let cellPos = 0;
    view.state.doc.descendants((n, p) => {
      if (!cellPos && n.type.name === "table_cell") cellPos = p;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, cellPos + 2)));
    tb.update();
    expect(tbMount.querySelector(".fp-tb-table-group")!.classList.contains("fp-hidden")).toBe(false);
    (tbMount.querySelector('[data-cmd="row-after"]') as HTMLButtonElement).click();
    expect(serializeMarkdown(view.state.doc)).toContain("| 1 |\n|  |\n");
    tb.destroy();
    ed.destroy();
  });

  test("rich HTML paste: Google Docs wrapper and task lists", async () => {
    const { view, ed } = await setup();
    const html =
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-x"><p dir="ltr"><span style="font-weight:700">Bold</span> <span style="font-style:italic">it</span> <span style="text-decoration:line-through">gone</span></p>' +
      '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" checked> done</li></ul></b>';
    view.pasteHTML(html);
    expect(serializeMarkdown(view.state.doc)).toBe("**Bold** *it* ~~gone~~\n\n- [x] done\n");
    ed.destroy();
  });

  test("schema toDOM output parses back to the same doc (copy/paste inside the editor)", () => {
    const md = "# H\n\n- [x] a\n  - [ ] b\n\n```js\nx\n```\n\n| a | b |\n| --- | --- |\n| `c` | ~~d~~ |\n";
    const doc = parseMarkdown(md);
    const container = document.createElement("div");
    container.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
    const back = PMDOMParser.fromSchema(schema).parse(container);
    expect(serializeMarkdown(back)).toBe(md);
  });

  test("mixed task list: checkbox stays interactive, plain item keeps its bullet", async () => {
    const { view, ydoc, ed } = await setup("- [ ] task\n- plain\n");
    expect(view.dom.querySelectorAll(".fp-task-item input")).toHaveLength(1);
    expect(view.dom.querySelector('ul[data-type="task-list"] > li:not(.fp-task-item)')!.textContent).toBe("plain");
    view.dom.querySelector<HTMLInputElement>(".fp-task-item input")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(yDocToMarkdown(ydoc)).toBe("- [x] task\n- plain\n");
    ed.destroy();
  });

  test("table alignment: rendered, copied and pasted via text-align", async () => {
    const md = "| a | b | c |\n| :---: | ---: | --- |\n| 1 | 2 | 3 |\n";
    const doc = parseMarkdown(md);
    const container = document.createElement("div");
    container.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
    const cells = container.querySelectorAll<HTMLElement>("th, td");
    expect(cells[0].style.textAlign).toBe("center");
    expect(cells[1].style.textAlign).toBe("right");
    expect(cells[2].getAttribute("style")).toBeNull();
    expect(serializeMarkdown(PMDOMParser.fromSchema(schema).parse(container))).toBe(md);

    const { view, ed } = await setup();
    view.pasteHTML('<table><tr><th align="right">h</th><th style="text-align: center">i</th></tr><tr><td align="right">1</td><td>2</td></tr></table>');
    expect(serializeMarkdown(view.state.doc)).toContain("| h | i |\n| ---: | :---: |\n| 1 | 2 |\n");
    ed.destroy();
  });

  test("link popover href normalisation encodes whitespace", () => {
    expect(normalizeHref(" example.com/a b ")).toBe("https://example.com/a%20b");
    expect(normalizeHref("/docs/my file.md")).toBe("/docs/my%20file.md");
    expect(normalizeHref("me@example.com")).toBe("mailto:me@example.com");
    expect(normalizeHref("javascript:alert(1)")).toBeNull();
  });

  test("code block language is editable via inline input and persists to Y.Doc", async () => {
    const { view, ydoc, ed } = await setup("```js\nconsole.log(1);\n```\n");
    const input = view.dom.querySelector<HTMLInputElement>(".fp-code-lang")!;
    expect(input).toBeTruthy();
    expect(input.value).toBe("js");

    // Edit language and commit with Enter.
    input.dispatchEvent(new FocusEvent("focus"));
    input.value = "typescript";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(yDocToMarkdown(ydoc)).toBe("```typescript\nconsole.log(1);\n```\n");
    expect(view.dom.querySelector("pre")!.getAttribute("data-language")).toBe("typescript");

    // Clear language via blur.
    input.dispatchEvent(new FocusEvent("focus"));
    input.value = "   ";
    input.dispatchEvent(new FocusEvent("blur"));
    expect(yDocToMarkdown(ydoc)).toBe("```\nconsole.log(1);\n```\n");
    expect(view.dom.querySelector("pre")!.getAttribute("data-language")).toBeNull();

    // Escape reverts unsaved edit.
    input.dispatchEvent(new FocusEvent("focus"));
    input.value = "rust";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(input.value).toBe("");
    expect(yDocToMarkdown(ydoc)).toBe("```\nconsole.log(1);\n```\n");
    ed.destroy();
  });

  test("trailing paragraph is always present after trailing code block, table, blockquote, or hr", async () => {
    const { view, ydoc, ed } = await setup("```js\nconsole.log('hi');\n```\n");
    expect(view.state.doc.lastChild!.type.name).toBe("paragraph");
    expect(view.state.doc.lastChild!.textContent).toBe("");
    // Markdown serialization still omits the trailing blank paragraph until text is added.
    expect(yDocToMarkdown(ydoc)).toBe("```js\nconsole.log('hi');\n```\n");
    // Typing in the trailing paragraph works cleanly after the code block.
    view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
    typeText(view, "After code");
    expect(yDocToMarkdown(ydoc)).toBe("```js\nconsole.log('hi');\n```\n\nAfter code\n");
    ed.destroy();
  });
});
