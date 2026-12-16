// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { createEditor } from "../src/client/editor/index";
import { markdownIntoYDoc } from "../src/client/io/markdown-io";
import { schema } from "../src/client/editor/schema";
import { FoxpadTableView } from "../src/client/editor/table-overflow";

const tick = () => new Promise((r) => setTimeout(r, 40));

function rect(left: number, right: number): DOMRect {
  return {
    left,
    right,
    top: 0,
    bottom: 100,
    width: right - left,
    height: 100,
    x: left,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

async function setupTable() {
  const ydoc = new Y.Doc();
  markdownIntoYDoc("| a | b |\n| --- | --- |\n| 1 | 2 |\n", ydoc);
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const ed = createEditor(mount, ydoc);
  await tick();
  const wrap = ed.view.dom.querySelector<HTMLElement>(".tableWrapper")!;
  const table = wrap.querySelector("table")!;
  return { ed, mount, wrap, table };
}

describe("table overflow", () => {
  test("TableView ignores wrapper class mutations", () => {
    const view = new FoxpadTableView(schema.nodes.table.create(), 100);
    const record = {
      type: "attributes",
      target: view.dom,
      attributeName: "class",
      oldValue: "",
      addedNodes: [],
      removedNodes: [],
      previousSibling: null,
      nextSibling: null,
      attributeNamespace: null,
      nextSiblingNode: null,
      previousSiblingNode: null,
      added: [],
      removed: [],
    } as unknown as Parameters<FoxpadTableView["ignoreMutation"]>[0];
    expect(view.ignoreMutation(record)).toBe(true);
  });

  test("sizes wrapper variables from the actual scroll viewport", async () => {
    const ydoc = new Y.Doc();
    markdownIntoYDoc("| a | b |\n| --- | --- |\n| 1 | 2 |\n", ydoc);
    const host = document.createElement("div");
    host.className = "fp-scroll";
    const mount = document.createElement("div");
    host.appendChild(mount);
    document.body.appendChild(host);
    Object.defineProperty(host, "clientWidth", { get: () => 800, configurable: true });
    Object.defineProperty(host, "clientLeft", { get: () => 0, configurable: true });
    host.getBoundingClientRect = () => rect(100, 900);
    const ed = createEditor(mount, ydoc);
    await tick();
    (ed.view.dom as HTMLElement).getBoundingClientRect = () => rect(182, 818);
    ed.view.dispatch(ed.view.state.tr.setMeta("fp-test", true));
    await tick();
    const wrap = ed.view.dom.querySelector<HTMLElement>(".tableWrapper")!;
    expect(wrap.style.getPropertyValue("--fp-table-viewport")).toBe("800px");
    expect(wrap.style.getPropertyValue("--fp-table-prose-w")).toBe("636px");
    expect(wrap.style.getPropertyValue("--fp-table-gutter")).toBe("82px");
    ed.destroy();
    host.remove();
  });

  test("toggles overflow and edge-fade classes as a table scrolls", async () => {
    const { ed, mount, wrap, table } = await setupTable();
    const wrapWidth = 600;
    const tableLeft = 100;
    const tableWidth = 800;
    let scrollLeft = 0;
    Object.defineProperty(wrap, "clientWidth", { get: () => wrapWidth, configurable: true });
    Object.defineProperty(wrap, "scrollLeft", {
      get: () => scrollLeft,
      set: (v: number) => {
        scrollLeft = v;
      },
      configurable: true,
    });
    wrap.getBoundingClientRect = () => rect(0, wrapWidth);
    table.getBoundingClientRect = () => rect(tableLeft - scrollLeft, tableLeft + tableWidth - scrollLeft);

    ed.view.dispatch(ed.view.state.tr.setMeta("fp-test", true));
    await tick();
    expect(wrap.classList.contains("fp-table-overflow")).toBe(true);
    expect(wrap.classList.contains("fp-table-fade-right")).toBe(true);
    expect(wrap.classList.contains("fp-table-fade-left")).toBe(false);

    // Scrolled partway: clipped on both sides.
    scrollLeft = 150;
    wrap.dispatchEvent(new Event("scroll"));
    await tick();
    expect(wrap.classList.contains("fp-table-fade-left")).toBe(true);
    expect(wrap.classList.contains("fp-table-fade-right")).toBe(true);

    // Right edge is in view (the end of the scroll range includes the right prose gutter).
    scrollLeft = 400;
    wrap.dispatchEvent(new Event("scroll"));
    await tick();
    expect(wrap.classList.contains("fp-table-fade-left")).toBe(true);
    expect(wrap.classList.contains("fp-table-fade-right")).toBe(false);

    ed.destroy();
    mount.remove();
  });
});
