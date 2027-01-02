import { useEffect, useRef } from "react";

/**
 * Keeps keyboard focus in the composer when the control holding it is
 * removed from the page.
 *
 * Many composer controls take themselves away when activated: the review
 * target option that starts a review, Start review, an attachment's Remove
 * button. Others disable themselves while they work, like Send. When the
 * focused element is removed or disabled, Chromium drops focus to <body>,
 * so the next keystroke goes nowhere until the user clicks back into the
 * composer. This watches the composer root and, when the element holding
 * focus inside it is removed or disabled and nothing else has taken focus,
 * returns focus to the input.
 *
 * A panel that takes the input's place (the review panel) marks the
 * control that should receive focus instead with
 * `data-composer-focus-home`.
 *
 * Focus that the user moved away (a click elsewhere, a dialog, a portal
 * menu) is left alone: the guard acts only on a removal while the composer
 * still held focus.
 */
export function useComposerFocusRetention(
  root: HTMLElement | null,
  focusInput: (canRestore: () => boolean) => void,
): void {
  const focusInputRef = useRef(focusInput);
  focusInputRef.current = focusInput;

  useEffect(() => {
    if (!root) return;
    const doc = root.ownerDocument;
    // The element that last held focus inside the composer.
    let focused: Element | undefined;
    // Focus was stranded and the composer has not been able to take it yet:
    // the input can be read-only while a send is prepared, or mount after
    // the panel that replaced it. The next change in the composer retries.
    let pending = false;
    // Incremented whenever focus settles elsewhere, a new restore begins,
    // or the hook cleans up, so a deferred focusInput callback can confirm
    // its restore is still current before taking focus.
    let restoreGeneration = 0;
    let disposed = false;

    const stranded = (): boolean =>
      !doc.activeElement || doc.activeElement === doc.body;
    const lost = (element: Element): boolean =>
      !element.isConnected || element.matches(":disabled");
    const focusHome = (): void => {
      const generation = ++restoreGeneration;
      const canRestore = (): boolean =>
        !disposed && restoreGeneration === generation && stranded();
      focusInputRef.current(canRestore);
      if (!stranded()) return;
      root.querySelector<HTMLElement>("[data-composer-focus-home]")?.focus();
    };
    const retry = (): void => {
      if (!pending) return;
      if (!stranded()) {
        pending = false;
        return;
      }
      focusHome();
      if (!stranded()) pending = false;
    };
    const restore = (): void => {
      // A control can be disabled before the browser drops focus from it
      // (Chromium fixes focus up on its next rendering update), so keep
      // tracking it until focus has actually gone.
      if (focused && lost(focused) && stranded()) {
        focused = undefined;
        pending = true;
      }
      retry();
    };
    const onFocusIn = (event: FocusEvent): void => {
      pending = false;
      restoreGeneration += 1;
      focused = event.target instanceof Element ? event.target : undefined;
    };
    const onFocusOut = (event: FocusEvent): void => {
      const target = event.target;
      // Chromium fires focusout when it drops focus from a disabled
      // control, and some engines do for a removal; tell those apart from
      // the user moving focus once the change has settled.
      queueMicrotask(() => {
        if (disposed || focused !== target) return;
        if (target instanceof Element && !lost(target)) {
          focused = undefined;
        } else {
          restore();
        }
      });
    };
    // Any focus or pointer press the user makes elsewhere settles where
    // focus belongs; never pull it back afterwards.
    const onDocumentFocusIn = (event: FocusEvent): void => {
      pending = false;
      restoreGeneration += 1;
      if (!(event.target instanceof Node) || !root.contains(event.target)) {
        focused = undefined;
      }
    };
    const onDocumentPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || !root.contains(event.target)) {
        pending = false;
        restoreGeneration += 1;
        focused = undefined;
      }
    };
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    doc.addEventListener("focusin", onDocumentFocusIn, true);
    doc.addEventListener("pointerdown", onDocumentPointerDown, true);
    if (doc.activeElement && root.contains(doc.activeElement)) {
      focused = doc.activeElement;
    }
    // Chromium does not fire focusout when a focused element is removed,
    // so watch the subtree for the removal itself, and for the input
    // becoming editable again while a restore is pending.
    const observer = new MutationObserver(restore);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["contenteditable", "disabled", "aria-disabled"],
    });
    return () => {
      disposed = true;
      restoreGeneration += 1;
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      doc.removeEventListener("focusin", onDocumentFocusIn, true);
      doc.removeEventListener("pointerdown", onDocumentPointerDown, true);
      observer.disconnect();
    };
  }, [root]);
}
