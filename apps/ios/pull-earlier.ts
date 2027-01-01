/** True while the visual viewport is zoomed relative to the layout viewport.
 * On iOS 26.2 WKWebView, dismissing the keyboard after SwiftUI resizes the web
 * view can leave visualViewport.scale stuck at the old/new height ratio even
 * though WKScrollView.zoomScale is 1 and visualViewport covers the full layout
 * viewport at offset (0, 0). Only discount a non-1 scale when visual geometry
 * matches the full layout viewport with zero offset; genuine pinch-zoom and
 * incomplete viewport stubs stay blocked. */
export function viewportZoomed(
  viewport = window.visualViewport,
  layoutWidth?: number,
  layoutHeight?: number,
) {
  if (!viewport || viewport.scale === 1) return false;
  const width = layoutWidth ?? document.documentElement?.clientWidth ?? 0;
  const height = layoutHeight ?? document.documentElement?.clientHeight ?? 0;
  if (typeof viewport.width === "number" && Number.isFinite(viewport.width) && viewport.width > 0
    && typeof viewport.height === "number" && Number.isFinite(viewport.height) && viewport.height > 0
    && typeof viewport.offsetLeft === "number" && typeof viewport.offsetTop === "number"
    && Number.isFinite(width) && width > 0
    && Number.isFinite(height) && height > 0
    && Math.abs(viewport.width - width) <= 1
    && Math.abs(viewport.height - height) <= 1
    && Math.abs(viewport.offsetLeft) <= 1
    && Math.abs(viewport.offsetTop) <= 1) {
    return false;
  }
  return true;
}

/** WebKit owns the nested scroller's pan. Observe touch travel without taking
 * its recognizer, blocking selection, or moving the page under the finger. */
export function pullEarlier(pane: HTMLElement, signal: AbortSignal, available: () => boolean,
  paint: (state: "idle" | "pulling" | "armed") => void, request: () => void) {
  let topSince = performance.now();
  let drag: { id: number; x: number; y: number; at: number; locked: boolean; armed: boolean;
    ancestors: { node: HTMLElement; left: number }[] } | undefined;
  const safe = () => !signal.aborted && !document.hidden && available()
    && !document.querySelector("dialog[open]") && !viewportZoomed()
    && (window.getSelection()?.isCollapsed ?? true)
    && !document.activeElement?.matches("textarea, input, select, [contenteditable=true]");
  const cancel = () => { if (drag) { drag = undefined; paint("idle"); } };
  const scroll = () => { if (pane.scrollTop > 1) { topSince = performance.now(); cancel(); } };
  const start = (event: TouchEvent) => {
    cancel();
    const finger = event.touches[0], target = event.target as HTMLElement;
    if (event.touches.length !== 1 || !finger || finger.clientX < 20 || pane.scrollTop > 1
      || performance.now() - topSince < 250 || !safe()
      || target.closest("textarea, input, select, [contenteditable], img, video, canvas, .picture-stage")) return;
    const ancestors: { node: HTMLElement; left: number }[] = [];
    for (let node: HTMLElement | null = target; node && node !== pane; node = node.parentElement) {
      ancestors.push({ node, left: node.scrollLeft });
    }
    drag = { id: finger.identifier, x: finger.clientX, y: finger.clientY, at: performance.now(), locked: false, armed: false, ancestors };
  };
  const move = (event: TouchEvent) => {
    if (!drag) return;
    const finger = event.touches[0];
    if (event.touches.length !== 1 || finger?.identifier !== drag.id || !safe()
      || drag.ancestors.some(({ node, left }) => node.scrollLeft !== left)) return cancel();
    const dy = finger.clientY - drag.y, dx = Math.abs(finger.clientX - drag.x);
    if (!drag.locked) {
      if (performance.now() - drag.at > 500) return cancel();
      if (Math.max(Math.abs(dy), dx) < 10) return;
      if (dy < 10 || dy < dx * 2) return cancel();
      drag.locked = true;
    }
    drag.armed = dy >= (drag.armed ? 80 : 96);
    paint(drag.armed ? "armed" : "pulling");
  };
  const end = () => {
    const armed = drag?.armed && safe();
    cancel();
    if (armed) request();
  };
  pane.addEventListener("scroll", scroll, { passive: true });
  pane.addEventListener("touchstart", start, { passive: true });
  pane.addEventListener("touchmove", move, { passive: true });
  pane.addEventListener("touchend", end, { passive: true });
  pane.addEventListener("touchcancel", cancel, { passive: true });
  window.addEventListener("blur", cancel);
  window.addEventListener("resize", cancel);
  document.addEventListener("visibilitychange", cancel);
  document.addEventListener("selectionchange", cancel);
  signal.addEventListener("abort", () => {
    cancel();
    pane.removeEventListener("scroll", scroll);
    pane.removeEventListener("touchstart", start);
    pane.removeEventListener("touchmove", move);
    pane.removeEventListener("touchend", end);
    pane.removeEventListener("touchcancel", cancel);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("resize", cancel);
    document.removeEventListener("visibilitychange", cancel);
    document.removeEventListener("selectionchange", cancel);
  }, { once: true });
}

/** Do not commit scroll corrections into WebKit's negative rubber-band offset. */
export async function restAtTop(pane: HTMLElement, signal: AbortSignal) {
  if (pane.scrollTop >= 0) return true;
  for (let frame = 0, settled = 0; frame < 60 && !signal.aborted; frame++) {
    await new Promise<void>(resolve => setTimeout(resolve, 16));
    settled = pane.scrollTop >= 0 ? settled + 1 : 0;
    if (settled >= 2) return true;
  }
  return false;
}
