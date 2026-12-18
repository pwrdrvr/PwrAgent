import { isElementVisible as visible } from "./dom-visibility";

/**
 * A surface's first and last Tab stops, shared by `useFocusTrap` and
 * `useDismissableLayer`. It lives apart from both because the trap asks the
 * layer stack who holds focus, and the layer stack needs these edges: in
 * either hook, one would import the other in a cycle.
 */

/**
 * Everything tabbable, in DOM order. `tabindex="-1"` is filtered out below
 * on purpose: it means "focusable, but not a tab stop", which is what roving
 * items inside a dialog's own listbox or menu use.
 */
const TABBABLE =
  "a[href],area[href],button,input,select,textarea,summary,iframe,object,embed,"
  + "[contenteditable],[tabindex]";

/**
 * Chromium answers this directly. jsdom does not implement `checkVisibility`,
 * so the fallback reads the cascade instead, which jsdom does model. Using
 * `offsetParent` would make the trap match nothing under test while working
 * in the app, because jsdom does no layout and reports null for every node.
 *
 * `visibilityProperty` is not optional. `checkVisibility()` ignores
 * `visibility` by default, so a `visibility: hidden` button would answer true
 * in the app and sit in the trap's cycle, while the jsdom fallback correctly
 * excluded it. `opacity` is left out on purpose: a control faded to 0
 * mid-transition is still a real control.
 */
function isStop(el: HTMLElement, styles: Map<HTMLElement, CSSStyleDeclaration>): boolean {
  if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (el.tabIndex < 0 || el.hidden) return false;
  return visible(el, styles);
}

const SCROLLS = new Set(["auto", "scroll", "overlay"]);

/**
 * A scroller Chromium puts in the Tab order by itself so the arrow keys can
 * scroll it: one that overflows and holds nothing else to focus. Nothing in
 * the markup says so. It has no tabindex, and its `tabIndex` reads -1, so the
 * TABBABLE selector cannot see it.
 *
 * The trap has to, because it decides where the cycle ends. A trap blind to
 * these wraps straight past one that sits after a dialog's last control, and
 * the keyboard user can then never scroll it. The Markdown viewer's body
 * holding a long document is one; its old trap wrapped past it.
 *
 * The overflow test runs before `getComputedStyle` because it is the cheap
 * one. This walks every node in the dialog on each Tab, and a rendered
 * Markdown document can hold thousands. jsdom does no layout, so
 * `scrollHeight` is always 0 there and this never matches under test unless
 * the test supplies the geometry.
 */
function scrollsByKeyboard(el: HTMLElement): boolean {
  if (el.hasAttribute("tabindex")) return false; // judged as an ordinary stop
  const tall = el.scrollHeight > el.clientHeight;
  const wide = el.scrollWidth > el.clientWidth;
  if (!tall && !wide) return false;
  const style = getComputedStyle(el);
  return (tall && SCROLLS.has(style.overflowY))
    || (wide && SCROLLS.has(style.overflowX));
}

/**
 * The dialog's first and last Tab stops. The browser owns intermediate
 * stops; finding the cycle's edges does not need every control's cascade.
 *
 * `scrollers: false` is for initial focus, which belongs on a control even
 * when a scroller comes first.
 */
export function tabEdges(
  root: HTMLElement | null,
  { scrollers = true }: { scrollers?: boolean } = {},
): HTMLElement[] {
  if (root === null) return [];
  // Sibling controls share ancestors. Resolve each ancestor's cascade once
  // during this scan, then discard it so the next Tab sees current styles.
  const styles = new Map<HTMLElement, CSSStyleDeclaration>();
  if (!scrollers) {
    const first = [...root.querySelectorAll<HTMLElement>(TABBABLE)].find((el) => isStop(el, styles));
    return first ? [first] : [];
  }
  const all = [...root.querySelectorAll<HTMLElement>("*")];
  const stops = new Map<HTMLElement, boolean>();
  const isTabStop = (el: HTMLElement): boolean => {
    const cached = stops.get(el);
    if (cached !== undefined) return cached;
    // A scroller holding any other stop, including an inner scroller, is
    // not itself a stop in Chromium. Only overflow candidates need that scan.
    const stop = el.matches(TABBABLE) && isStop(el, styles)
      || scrollsByKeyboard(el) && visible(el, styles)
        && ![...el.querySelectorAll<HTMLElement>("*")].some(isTabStop);
    stops.set(el, stop);
    return stop;
  };
  const first = all.find(isTabStop);
  if (!first) return [];
  return [first, all.reverse().find(isTabStop)!];
}
