import { useEffect, useRef, type RefObject } from "react";
import { tabEdges } from "./tab-edges";
import { tabThroughLayerHolds } from "./useDismissableLayer";

/**
 * A popup whose item can open a dialog, and whose trigger is the way back: a
 * menu, a listbox, or a non-modal popover dialog such as the composer's Where
 * panel (its trigger says `aria-haspopup="dialog"`).
 */
const POPUP = '[role="menu"],[role="listbox"],[role="dialog"]:not([aria-modal="true"])';

/** A control that says it opened a popup that is showing now. */
const OPEN_POPUP_TRIGGER =
  '[aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]';

type Trap = { containerRef: RefObject<HTMLElement | null> };

/** Every trap currently open, in the order they opened. */
const openTraps: Trap[] = [];

function depth(el: HTMLElement): number {
  let n = 0;
  for (let node = el.parentElement; node !== null; node = node.parentElement) n++;
  return n;
}

/**
 * Which open trap answers this Tab. Only ever one.
 *
 * Every trap listens on `window`, and a trap that sees focus outside its own
 * container pulls it back in. With two open at once, each acting for itself,
 * they fought over every keypress. A Markdown link opened inside the Markdown
 * viewer portals a second viewer to `<body>`: the first viewer's trap saw
 * focus outside itself and dragged it to its own first control, the second's
 * saw the same and dragged it back, and Tab never left the second viewer's
 * first control.
 *
 * The trap holding focus wins, the deepest one when nested containers both
 * hold it. Only focus that is in none of them falls to the newest.
 */
function tabOwner(): Trap | undefined {
  const active = document.activeElement;
  let best: Trap | undefined;
  let bestDepth = -1;
  if (active !== null) {
    for (const trap of openTraps) {
      const root = trap.containerRef.current;
      if (root === null || !root.contains(active)) continue;
      const d = depth(root);
      // >= so a later-opened sibling at equal depth still wins.
      if (d >= bestDepth) {
        best = trap;
        bestDepth = d;
      }
    }
  }
  return best ?? openTraps[openTraps.length - 1];
}

/**
 * The trigger of the popup `el` sits in, if it is in one.
 *
 * A dialog opened from a menu item or a dropdown option captures that item as
 * its opener, and the popup removes the item as it closes, in the same commit
 * that mounts the dialog. The item is gone by the time the dialog closes, so
 * focus fell to `<body>`. The popup's trigger is where the operator was, and
 * it is what the ARIA menu and listbox patterns return focus to.
 */
function popupTrigger(el: HTMLElement): HTMLElement | null {
  const popup = el.closest<HTMLElement>(POPUP);
  if (popup === null) return null;
  if (popup.id) {
    // `aria-controls` is an id list, so match a token rather than the value.
    const controller = [
      ...document.querySelectorAll<HTMLElement>("[aria-controls]"),
    ].find((candidate) =>
      candidate.getAttribute("aria-controls")?.split(/\s+/).includes(popup.id),
    );
    if (controller !== undefined) return controller;
  }
  // The trigger usually shares a wrapper with the popup it opens. Look only
  // a few levels up: a wider search would find some unrelated open popup.
  let scope = popup.parentElement;
  for (let level = 0; scope !== null && level < 3; level++) {
    for (const candidate of scope.querySelectorAll<HTMLElement>(OPEN_POPUP_TRIGGER)) {
      if (!popup.contains(candidate)) return candidate;
    }
    scope = scope.parentElement;
  }
  return null;
}

/**
 * Keeps Tab inside an open modal and restores focus to whatever opened it.
 *
 * A modal that does not trap is a modal in name only. Tab walks out into the
 * page behind it, where a keyboard or screen-reader user then operates
 * controls they cannot see, with no way back (WCAG 2.1 SC 2.4.3).
 *
 * Escape belongs to `useDismissableLayer`. `useModalDialog` is the two
 * together, and a dialog should use that rather than this alone.
 */
export function useFocusTrap({
  open,
  containerRef,
  initialFocusRef,
  returnFocusRef,
  ownTabOrder = false,
}: {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  /** Where focus lands on open. Defaults to the first tabbable control. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Where focus returns on close once the opener has left the document,
   * ahead of `popupTrigger`'s guess. For a menu nothing marks as expanded:
   * the sidebar's context menu, which the ⋮ button or a right-click opens.
   * Read when the dialog opens.
   */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /**
   * The dialog moves focus between its own controls on Tab. The jump palette
   * does: arrows steer its rows, and Tab visits only the active row's PR
   * chips. The trap still owns Tab against a trap beneath it and still pulls
   * stray focus back in, but leaves a Tab from inside to the dialog.
   */
  ownTabOrder?: boolean;
}): void {
  // The opener is captured during RENDER, not in the effect below.
  //
  // React applies `autoFocus` while committing, which is before passive
  // effects run. A dialog with an autoFocused field has already moved focus
  // inside itself by the time an effect could look, so the effect recorded
  // that field as the opener and restored nothing on close. Render runs
  // before commit, so this sees the real opener. The `typeof document` guard
  // keeps a server render (`renderToStaticMarkup`) from throwing.
  const openerRef = useRef<HTMLElement | null>(null);
  const fallbackRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== "undefined") {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    fallbackRef.current = openerRef.current === null
      ? null
      : popupTrigger(openerRef.current);
  }
  wasOpen.current = open;

  useEffect(() => {
    if (!open) return;
    const opener = openerRef.current;
    const fallback = fallbackRef.current;
    const returnTarget = returnFocusRef?.current ?? null;
    const container = containerRef.current;
    const target =
      initialFocusRef?.current
      ?? tabEdges(container, { scrollers: false })[0];
    // A dialog with nothing tabbable still needs focus, or the first Tab
    // escapes it. Its container carries tabIndex={-1} for that case.
    (target ?? container)?.focus();
    return () => {
      // Only while the dialog still owns focus. A caller that deliberately
      // sent focus somewhere else on close keeps it. A dialog that unmounted
      // took its focused control with it, which leaves focus on <body>.
      const active = document.activeElement;
      const stillInside =
        active === null
        || active === document.body
        || container?.contains(active) === true;
      if (!stillInside) return;
      const back = [opener, returnTarget, fallback].find(
        (candidate) => candidate?.isConnected === true,
      );
      back?.focus();
    };
  }, [open, containerRef, initialFocusRef, returnFocusRef]);

  useEffect(() => {
    if (!open) return;
    const trap: Trap = { containerRef };
    openTraps.push(trap);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab") return;
      if (tabOwner() !== trap) return;
      const root = containerRef.current;
      if (root === null) return;
      if (ownTabOrder && root.contains(document.activeElement)) return;
      const active = document.activeElement;
      // A popover this dialog opened and portalled out, which steps Tab
      // through its own controls and closes back to its trigger at either
      // end. The browser and the layer stack own this key; see
      // `tabThroughLayerHolds`. Asked before the edges are found, which walks
      // every node in the dialog on each Tab.
      if (active !== null && !root.contains(active) && tabThroughLayerHolds(active, root)) return;
      const list = tabEdges(root);
      if (list.length === 0) {
        // Nothing to cycle through: hold focus on the container itself.
        event.preventDefault();
        root.focus();
        return;
      }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      // Focus outside the dialog entirely (moved programmatically, or reset
      // to <body> by a click on something that cannot take focus) is pulled
      // back to the near edge.
      if (active === null || !root.contains(active)) {
        event.preventDefault();
        const edge = event.shiftKey ? last : first;
        if (active?.closest('[role="menu"]') != null) {
          // A menu portalled out of the dialog answers Tab itself: the ARIA
          // menu pattern closes it, and a menu can only do that while focus
          // is still inside it. This listener runs in the capture phase, so
          // pulling focus here first would leave the menu open over a dialog
          // it still owns the keys of. Wait until the event has been through
          // the menu's own listeners, and move focus only if closing the menu
          // did not already put it back inside.
          window.addEventListener(
            "keydown",
            (after) => {
              if (after === event && !root.contains(document.activeElement)) {
                edge.focus();
              }
            },
            { once: true },
          );
          return;
        }
        edge.focus();
        return;
      }
      // The container itself: ImageLightbox focuses its frame on open, and a
      // click on a dialog's blank area focuses a tabIndex={-1} container. It
      // is inside, but on no edge, so Shift+Tab used to walk backwards out of
      // the dialog.
      if (active === root) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      const at = openTraps.indexOf(trap);
      if (at !== -1) openTraps.splice(at, 1);
    };
  }, [open, containerRef, ownTabOrder]);
}
