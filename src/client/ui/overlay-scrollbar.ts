/**
 * Themed overlay scrollbars for the page and wide-table scrollers. Native scrollbar chrome is hidden in CSS;
 * a fixed pill thumb follows the scroll offset, fades in while scrolling or when the pointer nears its edge,
 * and fades back out after scrolling stops or the pointer leaves. The thumb can be dragged.
 */
export type ScrollbarAxis = "vertical" | "horizontal";

export interface OverlayScrollbarHandle {
  update(): void;
  show(): void;
  destroy(): void;
}

const THUMB_INSET = 2;
const THUMB_SIZE = 6;
const MIN_THUMB = 32;
const HIDE_DELAY = 900;
const EDGE_PROXIMITY = 24;

export function attachOverlayScrollbar(scroller: HTMLElement, axis: ScrollbarAxis): OverlayScrollbarHandle {
  const doc = scroller.ownerDocument;
  const win = doc.defaultView ?? window;
  const horizontal = axis === "horizontal";

  const thumb = doc.createElement("div");
  thumb.className = `fp-overlay-thumb fp-overlay-thumb-${axis}`;
  thumb.setAttribute("aria-hidden", "true");
  doc.body.appendChild(thumb);

  let visible = false;
  let nearEdge = false;
  let dragging = false;
  let hideTimer: number | undefined;
  let lastRect: DOMRect | null = null;
  let dragStartCoord = 0;
  let dragStartScroll = 0;
  let dragTravel = 0;
  let dragMaxScroll = 0;

  const scrollable = () => {
    if (horizontal) return scroller.scrollWidth > scroller.clientWidth + 1;
    return scroller.scrollHeight > scroller.clientHeight + 1;
  };

  const setVisible = (next: boolean) => {
    if (next === visible) return;
    visible = next;
    thumb.classList.toggle("is-visible", next);
  };

  const clearHide = () => {
    if (hideTimer === undefined) return;
    win.clearTimeout(hideTimer);
    hideTimer = undefined;
  };

  const hideImmediate = () => {
    clearHide();
    if (!dragging) setVisible(false);
  };

  const metrics = () => {
    const rect = scroller.getBoundingClientRect();
    lastRect = rect;
    if (rect.width <= 0 || rect.height <= 0) return null;
    const viewport = horizontal ? scroller.clientWidth : scroller.clientHeight;
    const content = horizontal ? scroller.scrollWidth : scroller.scrollHeight;
    const scroll = horizontal ? scroller.scrollLeft : scroller.scrollTop;
    const maxScroll = content - viewport;
    if (content <= viewport + 1 || maxScroll <= 0) return null;
    const trackLen = Math.max(0, (horizontal ? rect.width : rect.height) - THUMB_INSET * 2);
    const thumbLen = Math.min(trackLen, Math.max(MIN_THUMB, (trackLen * viewport) / content));
    return { rect, viewport, content, scroll, maxScroll, trackLen, thumbLen };
  };

  const apply = (): boolean => {
    if (!scroller.isConnected) {
      hideImmediate();
      return false;
    }
    const m = metrics();
    if (!m) {
      hideImmediate();
      return false;
    }
    const { rect, scroll, maxScroll, trackLen, thumbLen } = m;
    const outOfView =
      rect.bottom <= 0 || rect.top >= win.innerHeight || rect.right <= 0 || rect.left >= win.innerWidth;
    if (outOfView) {
      hideImmediate();
      return false;
    }
    const ratio = Math.min(1, Math.max(0, scroll / maxScroll));
    const travel = trackLen - thumbLen;
    if (horizontal) {
      const x = rect.left + THUMB_INSET + ratio * travel;
      const y = rect.bottom - THUMB_SIZE - THUMB_INSET;
      thumb.style.width = `${thumbLen}px`;
      thumb.style.transform = `translate(${x}px, ${y}px)`;
    } else {
      const x = rect.right - THUMB_SIZE - THUMB_INSET;
      const y = rect.top + THUMB_INSET + ratio * travel;
      thumb.style.height = `${thumbLen}px`;
      thumb.style.transform = `translate(${x}px, ${y}px)`;
    }
    return true;
  };

  const show = () => {
    clearHide();
    if (apply()) setVisible(true);
  };

  const scheduleHide = (delay = HIDE_DELAY) => {
    clearHide();
    if (dragging || nearEdge) return;
    hideTimer = win.setTimeout(() => {
      hideTimer = undefined;
      if (!dragging && !nearEdge) setVisible(false);
    }, delay);
  };

  const onScroll = () => {
    show();
    scheduleHide();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch" || dragging) return;
    if (!scrollable()) {
      nearEdge = false;
      return;
    }
    if (!lastRect) apply();
    const rect = lastRect;
    if (!rect) return;
    const near = horizontal
      ? event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.bottom - EDGE_PROXIMITY &&
        event.clientY <= rect.bottom + EDGE_PROXIMITY
      : event.clientY >= rect.top &&
        event.clientY <= rect.bottom &&
        event.clientX >= rect.right - EDGE_PROXIMITY &&
        event.clientX <= rect.right + EDGE_PROXIMITY;
    if (near) {
      if (!nearEdge) {
        nearEdge = true;
        show();
      } else {
        clearHide();
      }
    } else if (nearEdge) {
      nearEdge = false;
      scheduleHide(350);
    }
  };

  const onDocLeave = () => {
    if (!nearEdge) return;
    nearEdge = false;
    scheduleHide(250);
  };

  const onThumbDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const m = metrics();
    if (!m) return;
    dragging = true;
    thumb.classList.add("is-dragging");
    thumb.setPointerCapture(event.pointerId);
    dragStartCoord = horizontal ? event.clientX : event.clientY;
    dragStartScroll = horizontal ? scroller.scrollLeft : scroller.scrollTop;
    dragTravel = Math.max(0, m.trackLen - m.thumbLen);
    dragMaxScroll = m.maxScroll;
    clearHide();
    show();
    event.preventDefault();
  };

  const onThumbMove = (event: PointerEvent) => {
    if (!dragging) return;
    const coord = horizontal ? event.clientX : event.clientY;
    const delta = coord - dragStartCoord;
    if (dragTravel <= 0) return;
    const next = Math.min(dragMaxScroll, Math.max(0, dragStartScroll + (delta / dragTravel) * dragMaxScroll));
    if (horizontal) scroller.scrollLeft = next;
    else scroller.scrollTop = next;
  };

  const onThumbUp = (event: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    thumb.classList.remove("is-dragging");
    try {
      thumb.releasePointerCapture(event.pointerId);
    } catch {
      /* pointer capture already released */
    }
    scheduleHide();
  };

  const onResize = () => {
    apply();
    if (!scrollable()) setVisible(false);
  };

  scroller.addEventListener("scroll", onScroll, { passive: true });
  doc.addEventListener("pointermove", onPointerMove, { passive: true });
  doc.documentElement.addEventListener("mouseleave", onDocLeave);
  win.addEventListener("resize", onResize);
  thumb.addEventListener("pointerdown", onThumbDown);
  thumb.addEventListener("pointermove", onThumbMove);
  thumb.addEventListener("pointerup", onThumbUp);
  thumb.addEventListener("pointercancel", onThumbUp);

  const ancestor = scroller.parentElement?.closest<HTMLElement>(".fp-scroll");
  const onAncestorScroll = () => apply();
  if (ancestor && ancestor !== scroller) ancestor.addEventListener("scroll", onAncestorScroll, { passive: true });

  const ro =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          apply();
          if (!scrollable()) setVisible(false);
        });
  if (ro) {
    ro.observe(scroller);
    for (const child of Array.from(scroller.children)) ro.observe(child);
  }

  apply();

  return {
    update() {
      apply();
    },
    show,
    destroy() {
      clearHide();
      ro?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      doc.removeEventListener("pointermove", onPointerMove);
      doc.documentElement.removeEventListener("mouseleave", onDocLeave);
      win.removeEventListener("resize", onResize);
      ancestor?.removeEventListener("scroll", onAncestorScroll);
      thumb.remove();
    },
  };
}
