// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { createStatusBar } from "../src/client/ui/status-bar";

function makeBar() {
  const mount = document.createElement("div");
  document.body.append(mount);
  return { mount, bar: createStatusBar(mount) };
}

function indicator(text: string): HTMLElement {
  const el = document.createElement("span");
  el.textContent = text;
  return el;
}

describe("status bar", () => {
  it("stays hidden until a visible indicator is registered", () => {
    const { mount, bar } = makeBar();
    expect(bar.visible).toBe(false);
    expect(mount.hidden).toBe(true);

    const a = indicator("A");
    const first = bar.add({ key: "a", el: a });
    expect(bar.visible).toBe(true);
    expect(mount.hidden).toBe(false);
    expect(a.classList.contains("fp-statusbar-item")).toBe(true);

    first.setVisible(false);
    expect(bar.visible).toBe(false);
    expect(mount.hidden).toBe(true);
    expect(a.hidden).toBe(true);

    first.setVisible(true);
    expect(bar.visible).toBe(true);
    expect(mount.hidden).toBe(false);
    expect(a.hidden).toBe(false);
  });

  it("stacks indicators into start/end groups and hides when the last one hides or is removed", () => {
    const { bar } = makeBar();
    const start = bar.add({ key: "start", el: indicator("1") });
    const end = bar.add({ key: "end", el: indicator("2"), align: "end" });
    const hidden = bar.add({ key: "hidden", el: indicator("3"), visible: false });

    expect(bar.el.querySelector(".fp-statusbar-start")!.children).toHaveLength(2);
    expect(bar.el.querySelector(".fp-statusbar-end")!.children).toHaveLength(1);
    expect(hidden.el.hidden).toBe(true);
    expect(bar.get("start")).toBe(start);

    start.remove();
    expect(bar.visible).toBe(true);
    end.remove();
    expect(bar.visible).toBe(false);
    expect(bar.el.querySelector(".fp-statusbar-end")!.children).toHaveLength(0);
  });
});
