/**
 * Tracks wide table wrappers: marks tables that extend past the viewport (so CSS can add the right gutter
 * and scrolling stops at the right prose edge) and toggles edge-fade classes for clipped sides.
 */
import { Plugin, PluginKey } from "prosemirror-state";
import { TableView } from "prosemirror-tables";
import { attachOverlayScrollbar, type OverlayScrollbarHandle } from "../ui/overlay-scrollbar";

/** TableView that lets this plugin toggle wrapper classes without ProseMirror treating it as a foreign DOM edit. */
export class FoxpadTableView extends TableView {
  ignoreMutation(record: Parameters<TableView["ignoreMutation"]>[0]): boolean {
    if (record.type === "attributes" && record.target === this.dom) return true;
    return super.ignoreMutation(record);
  }
}

const tableOverflowKey = new PluginKey("fp-table-overflow");
const OVERFLOW_CLASS = "fp-table-overflow";
const FADE_LEFT_CLASS = "fp-table-fade-left";
const FADE_RIGHT_CLASS = "fp-table-fade-right";

export function tableOverflowPlugin(): Plugin {
  return new Plugin({
    key: tableOverflowKey,
    view(view) {
      let frame = 0;
      const observed = new WeakSet<Element>();
      const overlays = new Map<HTMLElement, OverlayScrollbarHandle>();
      const ro =
        typeof ResizeObserver === "undefined"
          ? null
          : new ResizeObserver(() => schedule());

      const observe = (el: Element) => {
        if (!ro || observed.has(el)) return;
        observed.add(el);
        ro.observe(el);
      };

      const setVar = (el: HTMLElement, name: string, value: string) => {
        if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
      };

      const refresh = () => {
        // Measure against the real scroll viewport rather than container-query units, which can drift
        // from clientWidth around classic scrollbars and trigger page-level horizontal overflow.
        const host = view.dom.closest<HTMLElement>(".fp-scroll");
        const hostRect = host?.getBoundingClientRect();
        const contentRect = view.dom.getBoundingClientRect();
        const hostViewportLeft = host && hostRect ? hostRect.left + host.clientLeft : 0;
        const gutter = host && hostRect ? Math.max(0, contentRect.left - hostViewportLeft) : 0;
        const viewportWidth = host?.clientWidth ?? 0;
        const proseWidth = contentRect.width;

        const wrappers = view.dom.querySelectorAll<HTMLElement>(".tableWrapper");
        for (const wrap of wrappers) {
          observe(wrap);
          if (host) observe(host);
          let overlay = overlays.get(wrap);
          if (!overlay) {
            overlay = attachOverlayScrollbar(wrap, "horizontal");
            overlays.set(wrap, overlay);
          }
          if (host && viewportWidth && proseWidth) {
            setVar(wrap, "--fp-table-viewport", `${viewportWidth}px`);
            setVar(wrap, "--fp-table-prose-w", `${proseWidth}px`);
            setVar(wrap, "--fp-table-gutter", `${gutter}px`);
          }
          const table = wrap.querySelector("table");
          if (!table) continue;
          observe(table);
          if (typeof wrap.getBoundingClientRect !== "function") continue;
          const wrapRect = wrap.getBoundingClientRect();
          const tableRect = table.getBoundingClientRect();
          if (!wrapRect.width || !tableRect.width) continue;
          const scrollLeft = wrap.scrollLeft;
          const clientWidth = wrap.clientWidth;
          // Coordinates in the wrapper's scrollable content space (independent of current scroll).
          const tableLeft = tableRect.left - wrapRect.left + scrollLeft;
          const tableRight = tableRect.right - wrapRect.left + scrollLeft;
          // The table starts at the prose gutter and may use the full viewport width; only a table that
          // extends past the viewport right edge needs scrolling.
          wrap.classList.toggle(OVERFLOW_CLASS, tableRight > clientWidth + 0.5);
          wrap.classList.toggle(FADE_LEFT_CLASS, tableLeft < scrollLeft - 0.5);
          wrap.classList.toggle(FADE_RIGHT_CLASS, tableRight > scrollLeft + clientWidth + 0.5);
          overlay.update();
        }
        for (const [wrap, overlay] of overlays) {
          if (wrap.isConnected) continue;
          overlay.destroy();
          overlays.delete(wrap);
        }
      };

      function schedule() {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          refresh();
        });
      }

      // Scroll events don't bubble, but capture catches wrapper scrolling.
      const onScroll = (event: Event) => {
        const target = event.target;
        if (target instanceof Element && target.classList.contains("tableWrapper")) schedule();
      };
      view.dom.addEventListener("scroll", onScroll, true);
      refresh();
      schedule();

      return {
        update() {
          schedule();
        },
        destroy() {
          if (frame) cancelAnimationFrame(frame);
          view.dom.removeEventListener("scroll", onScroll, true);
          ro?.disconnect();
          for (const overlay of overlays.values()) overlay.destroy();
          overlays.clear();
        },
      };
    },
  });
}
