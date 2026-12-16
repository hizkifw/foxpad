// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { EditorView } from "prosemirror-view";
import { createEditor, preloadVim } from "../src/client/editor/core";
import { serializeMarkdown } from "../src/client/editor/markdown";
import { markdownIntoYDoc } from "../src/client/io/markdown-io";

const tick = () => new Promise((r) => setTimeout(r, 10));

function press(view: EditorView, key: string, opts: { ctrlKey?: boolean } = {}): void {
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: !!opts.ctrlKey,
    bubbles: true,
    cancelable: true,
  });
  view.someProp("handleKeyDown", (f) => f(view, event));
}

function typeText(view: EditorView, text: string): void {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

async function setup(vimMode: boolean) {
  const ydoc = new Y.Doc();
  markdownIntoYDoc("", ydoc);
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const ed = createEditor(mount, ydoc, { vimMode });
  await tick();
  return {
    ed,
    view: ed.view,
    md: () => serializeMarkdown(ed.view.state.doc),
    cleanup: () => {
      ed.destroy();
      mount.remove();
    },
  };
}

describe("Vim mode lazily installed into a Yjs editor", () => {
  test("installing Vim at startup keeps undo/redo working", async () => {
    const { view, md, cleanup } = await setup(true);
    await preloadVim();
    await tick();
    expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");

    const original = md();
    press(view, "i");
    typeText(view, "abcdef");
    press(view, "Escape");
    const typed = md();
    expect(typed).not.toBe(original);

    press(view, "u");
    expect(md()).toBe(original);
    // `l` is selection-only and must not clear the redo stack.
    press(view, "l");
    press(view, "r", { ctrlKey: true });
    expect(md()).toBe(typed);

    cleanup();
  });

  test("enabling Vim on a live editor keeps undo/redo working", async () => {
    const { ed, view, md, cleanup } = await setup(false);
    expect(view.dom.getAttribute("data-vim-mode")).toBeNull();

    ed.setVimMode(true);
    await preloadVim();
    await tick();
    expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");

    const original = md();
    press(view, "i");
    typeText(view, "hello");
    press(view, "Escape");
    const typed = md();
    expect(typed).not.toBe(original);

    press(view, "u");
    expect(md()).toBe(original);
    press(view, "r", { ctrlKey: true });
    expect(md()).toBe(typed);

    cleanup();
  });
});
