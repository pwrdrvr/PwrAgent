import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { IdentifierTooltipText } from "./identifier-tooltip-text";
import { useViewportTooltip } from "./useViewportTooltip";

/**
 * The declarative tooltip: `className="… tooltip-target"` plus
 * `data-tooltip={text}`. One layer per renderer root draws all of them.
 */
export const DATA_TOOLTIP_SELECTOR = ".tooltip-target[data-tooltip]";

const DESCRIBED_BY = "aria-describedby";

/**
 * `data-tooltip-format="identifier"` marks a tooltip whose text is a branch
 * name or a path (one per line). It is drawn mono and laid out by
 * `IdentifierTooltipText`: lines end between path segments, never on a lone
 * first segment, and a very long value is elided in the middle. Any other
 * tooltip keeps the prose rules.
 */
const FORMAT_ATTRIBUTE = "data-tooltip-format";

function tooltipContent(element: HTMLElement, text: string): ReactNode {
  return element.getAttribute(FORMAT_ATTRIBUTE) === "identifier"
    ? <IdentifierTooltipText text={text} />
    : text;
}

type Anchor = {
  element: HTMLElement;
  /** What opened it, which decides what closes it: a pointer leaving does not
   *  close a keyboard-focus tooltip, and a blur does not close a hovered one. */
  via: "pointer" | "focus";
  /** The element whose `aria-describedby` this layer owns while open. */
  descriptionTarget: HTMLElement | null;
};

function tooltipTargetAt(node: EventTarget | null): HTMLElement | null {
  return node instanceof Element
    ? node.closest<HTMLElement>(DATA_TOOLTIP_SELECTOR)
    : null;
}

/**
 * `data-tooltip-if-clipped` opens the tooltip only while text it names is cut
 * short: the target itself, or its `data-tooltip-clip` descendants, by an
 * ellipsis or a line clamp. A tooltip that repeats the visible text is noise.
 */
export function isTooltipTextClipped(element: HTMLElement): boolean {
  const measured = element.hasAttribute("data-tooltip-clip")
    ? [element]
    : Array.from(element.querySelectorAll<HTMLElement>("[data-tooltip-clip]"));
  return measured.some((node) =>
    node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight);
}

/** False where the platform cannot say, so only a sure keyboard focus counts. */
export function isFocusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * Draws every `.tooltip-target[data-tooltip]` tooltip in a portal on
 * `document.body`, through the same `useViewportTooltip` the hand-wired
 * tooltips use.
 *
 * These were an `::after` pseudo-element, and a pseudo-element is painted
 * inside its host: it is clipped by every `overflow` ancestor and stacked
 * inside every stacking context the host sits in. The composer's toolbar sits
 * in the main pane beside the sidebar, so a toggle near the pane's left edge
 * drew its centred tooltip under the left bar, and each fix to date moved one
 * control onto the portal or nudged one tooltip's x. No CSS on the host can
 * lift a pseudo-element out of its ancestors' layers; only a different parent
 * can. Delegating from the document gives every declarative tooltip — the
 * existing ones and the next one someone writes — that parent, without
 * threading a hook through each control.
 *
 * Hover and keyboard focus open it, matching the old `:hover` and
 * `:focus-visible` rules. A focus that a click caused does not, so a clicked
 * toggle does not pin its tooltip over the control beside it.
 */
export function DataTooltipLayer() {
  const { show, hide, update, visible, tooltipId, tooltipNode } =
    useViewportTooltip({ className: "viewport-tooltip data-tooltip-layer" });
  const anchorRef = useRef<Anchor | null>(null);
  const contentObserverRef = useRef<MutationObserver | null>(null);

  const release = useCallback((): void => {
    contentObserverRef.current?.disconnect();
    contentObserverRef.current = null;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (anchor?.descriptionTarget?.getAttribute(DESCRIBED_BY) === tooltipId) {
      anchor.descriptionTarget.removeAttribute(DESCRIBED_BY);
    }
  }, [tooltipId]);

  const close = useCallback((): void => {
    release();
    hide();
  }, [hide, release]);

  // The hook also hides on its own — a press, Escape, a scroll, the anchor
  // leaving the document. Forget the anchor then too, or the next hover of the
  // same control would read as a move inside it and open nothing.
  useEffect(() => {
    if (!visible) {
      release();
    }
  }, [release, visible]);

  useEffect(() => {
    // Says whether it opened: a target with no text, or a clipped-only one
    // whose text fits, opens nothing and leaves the current tooltip alone.
    const open = (element: HTMLElement, via: Anchor["via"]): boolean => {
      let content = element.getAttribute("data-tooltip");
      let format = element.getAttribute(FORMAT_ATTRIBUTE);
      if (!content) {
        return false;
      }
      if (element.hasAttribute("data-tooltip-if-clipped") && !isTooltipTextClipped(element)) {
        return false;
      }
      release();
      // A command chip is editable text wrapped in a ProseMirror decoration.
      // Writing an attribute on that wrapper dirties the document view and
      // replaces the hover target. The editor root owns the accessible
      // description and ProseMirror ignores attribute changes on that root.
      const descriptionTarget = element.hasAttribute("data-tooltip-describe-editor")
        ? element.closest<HTMLElement>('[contenteditable][role="textbox"]')
        : element;
      // A control that already names its own description keeps it; this layer
      // only fills the gap.
      const ownsDescription = descriptionTarget && !descriptionTarget.hasAttribute(DESCRIBED_BY);
      if (ownsDescription) {
        descriptionTarget.setAttribute(DESCRIBED_BY, tooltipId);
      }
      anchorRef.current = { element, via, descriptionTarget: ownsDescription ? descriptionTarget : null };
      // Controls rewrite their tooltip while it shows ("Talk to this thread"
      // becomes "End voice"), which the `::after` picked up for free.
      const observer = new MutationObserver(() => {
        const next = element.matches(DATA_TOOLTIP_SELECTOR)
          ? element.getAttribute("data-tooltip")
          : null;
        const nextFormat = element.getAttribute(FORMAT_ATTRIBUTE);
        // A clipped-only tooltip whose text now fits would repeat the row.
        if (
          !next
          || (element.hasAttribute("data-tooltip-if-clipped") && !isTooltipTextClipped(element))
        ) {
          close();
        } else if (next !== content || nextFormat !== format) {
          content = next;
          format = nextFormat;
          update(tooltipContent(element, next));
        }
      });
      observer.observe(element, {
        attributes: true,
        attributeFilter: ["class", "data-tooltip", FORMAT_ATTRIBUTE],
      });
      contentObserverRef.current = observer;
      show(element, tooltipContent(element, content));
      return true;
    };

    // Leaving a hovered control falls back to the one holding keyboard focus,
    // as the `:focus-visible` rule kept that one showing underneath. Only a
    // data-tooltip control comes back: a focused surface tooltip that this one
    // displaced (one plain tooltip per window) stays closed.
    const closeOrRestoreFocus = (): void => {
      const focused = document.activeElement;
      const focusTarget = tooltipTargetAt(focused);
      // A focused target that opens nothing must not leave the left one up.
      if (focused && focusTarget && isFocusVisible(focused) && open(focusTarget, "focus")) {
        return;
      }
      close();
    };

    // Scrolling moves new targets under a stationary pointer and causes
    // Chromium to dispatch synthetic `pointerover` events at the same
    // coordinates. Suppress those until a real pointer move changes
    // coordinates so scrolling never mounts and tears down a tooltip per row.
    let lastPointerPoint: { x: number; y: number } | null = null;
    let suppressedScrollPoint: { x: number; y: number } | null = null;

    const onScroll = (): void => {
      if (lastPointerPoint) {
        suppressedScrollPoint = lastPointerPoint;
      }
    };

    const onPointerMove = (event: PointerEvent): void => {
      const nextPoint = { x: event.clientX, y: event.clientY };
      lastPointerPoint = nextPoint;
      if (
        suppressedScrollPoint
        && (nextPoint.x !== suppressedScrollPoint.x || nextPoint.y !== suppressedScrollPoint.y)
      ) {
        suppressedScrollPoint = null;
        const target = tooltipTargetAt(event.target);
        if (target && anchorRef.current?.element !== target) {
          open(target, "pointer");
        }
      }
    };

    // `pointerover`/`pointerout` bubble, and Chromium dispatches them to a
    // disabled button, whose explanation ("why is Auto-fix off?") is often the
    // reason the tooltip exists. A move between one target's own children is
    // neither an enter nor a leave.
    const onPointerOver = (event: PointerEvent): void => {
      const nextPoint = { x: event.clientX, y: event.clientY };
      if (
        suppressedScrollPoint
        && nextPoint.x === suppressedScrollPoint.x
        && nextPoint.y === suppressedScrollPoint.y
      ) {
        return;
      }
      suppressedScrollPoint = null;
      lastPointerPoint = nextPoint;
      const target = tooltipTargetAt(event.target);
      if (!target || target === tooltipTargetAt(event.relatedTarget)) {
        return;
      }
      open(target, "pointer");
    };
    const onPointerOut = (event: PointerEvent): void => {
      if (event.relatedTarget === null) {
        lastPointerPoint = null;
        suppressedScrollPoint = null;
      }
      const target = tooltipTargetAt(event.target);
      if (!target || target === tooltipTargetAt(event.relatedTarget)) {
        return;
      }
      if (anchorRef.current?.element === target && anchorRef.current.via === "pointer") {
        closeOrRestoreFocus();
      }
    };
    // `:has(:focus-visible)` covered a target whose focusable part is a child,
    // like a reference chip's remove button; `closest` covers the same.
    const onFocusIn = (event: FocusEvent): void => {
      const target = tooltipTargetAt(event.target);
      if (!target || !(event.target instanceof Element) || !isFocusVisible(event.target)) {
        return;
      }
      open(target, "focus");
    };
    const onFocusOut = (event: FocusEvent): void => {
      const target = tooltipTargetAt(event.target);
      if (
        !target
        || anchorRef.current?.element !== target
        || anchorRef.current.via !== "focus"
        || target === tooltipTargetAt(event.relatedTarget)
      ) {
        return;
      }
      close();
    };

    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerover", onPointerOver);
    document.addEventListener("pointerout", onPointerOut);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [close, release, show, tooltipId, update]);

  useEffect(() => release, [release]);

  return tooltipNode;
}
