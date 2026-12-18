import { useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent, type RefObject } from "react";
import {
  isStuckToListBottom,
  restingTop,
  sectionDivider,
  sectionDividerExpanded,
  type DirectoryThreadSection,
} from "./directory-section-dom";
import {
  bottomDockReserve,
  holdThreadDock,
  releaseThreadDockHold,
  topDockRegionOf,
  topDockReserve,
} from "./selected-thread-dock-reserve";

/**
 * How long a press waits for its fold or open to render before its anchor is
 * dropped. Sections and sub-thread trays are folded by the owner; a failed or
 * rejected change must not move the list on some unrelated later render.
 */
const PRESS_ANCHOR_MS = 2000;

/** How many times one press follows the dock arriving or growing. */
const MAX_DOCK_REHOLDS = 2;

/** The controls that fold or open part of the list, each carrying its own state. */
const DISCLOSURE_CONTROL_SELECTOR = [
  ".directory-row__summary",
  ".directory-row__thread-divider",
  ".thread-row__subthread-toggle",
].join(", ");

type DisclosurePress = {
  /** The control again, by what it is: a fold can render it as a new element. */
  find: () => HTMLElement | null;
  expanded: string | null;
  top: number;
  /** Stuck to the top of the list, under the dock's reserve. */
  stuckToTop: boolean;
  /** The dock's reserve at each edge when the control was pressed. */
  reserve: number;
  bottomReserve: number;
  at: number;
};

function disclosureExpanded(control: HTMLElement): string | null {
  return control.classList.contains("directory-row__thread-divider")
    ? sectionDividerExpanded(control)
    : control.getAttribute("aria-expanded");
}

/**
 * Scroll the list so the pressed control is where it was pressed.
 *
 * `"pressed"` places it as the dock stood at the press, for a dock that has
 * not changed since: a dock already over the control is left alone.
 *
 * `"dock"` follows the dock as it is now: a control pressed where it stuck
 * to the top keeps its place in that band, which the dock lowers while it
 * is at the top, and a control the dock covers moves just clear of it.
 */
function holdPress(list: HTMLElement, press: DisclosurePress, follow: "pressed" | "dock"): boolean {
  const control = press.find();
  if (!control) return false;
  const topReserve = follow === "dock" ? topDockReserve(list) : press.reserve;
  const target = press.top + (press.stuckToTop ? topReserve - press.reserve : 0);
  const delta = restingTop(control, list) - target;
  if (Math.abs(delta) >= 0.5) list.scrollTop += delta;
  if (follow === "pressed") return true;
  const bottomReserve = bottomDockReserve(list);
  if (bottomReserve === 0 && topReserve === 0) return true;
  const box = control.getBoundingClientRect();
  const bounds = list.getBoundingClientRect();
  const bottomEdge = bounds.bottom - bottomReserve;
  const topEdge = bounds.top + topReserve;
  if (bottomReserve > 0 && box.bottom > bottomEdge) list.scrollTop += box.bottom - bottomEdge;
  else if (topReserve > 0 && !press.stuckToTop) {
    if (box.top < topEdge) list.scrollTop -= topEdge - box.top;
    clearOfTopStack(list, control);
  }
  return true;
}

/** What sticks to the top of the list, under the dock while it is there. */
const TOP_STACK = ".directory-row__header, .directory-row__thread-divider";

/**
 * Clear of the dock, a control can still be under what sticks below it: its
 * project's header, and the section dividers stuck with it. A control that
 * sticks itself then sits in that stack, where the next stuck divider draws
 * over it; one that does not sits under the header. Let it rest where it is
 * drawn, below whatever stuck box is still over its top edge. Each scroll
 * can change the stack, so this looks again a few times at most.
 */
function clearOfTopStack(list: HTMLElement, control: HTMLElement): void {
  const doc = control.ownerDocument;
  for (let step = 0; step < 3; step++) {
    const box = control.getBoundingClientRect();
    let lift = box.top - restingTop(control, list);
    if (lift <= 0.5 && typeof doc.elementsFromPoint === "function") {
      // Read through what floats over the list (a tooltip's hover bridge,
      // say) to the control itself or the stuck box drawn over it.
      const cover = doc.elementsFromPoint((box.left + box.right) / 2, box.top + 1)
        .map((element) => control.contains(element) ? control : element.closest(TOP_STACK))
        .find((element) => element !== null);
      lift = cover && cover !== control && !cover.contains(control) ? cover.getBoundingClientRect().bottom - box.top : 0;
    }
    if (lift <= 0.5) return;
    list.scrollTop -= lift;
  }
}

/**
 * A pressed disclosure (a project header, a section divider, a sub-thread
 * toggle) stays where it was pressed: folding or opening changes what is
 * below it, never where it is. A header or divider stuck over the rows it
 * folds would otherwise fall to where the folded project or section ends,
 * often above the top of the list, and land the list on later projects.
 *
 * Two presses move the list on purpose and are left alone: a pointer press
 * on a divider's bar beside its label scrolls to the section's start, and so
 * does opening a section from where its divider sticks to the bottom.
 *
 * Returns the list's click-capture handler, and `release` for whatever
 * else moves the list on the operator's behalf (a Project Index jump, a
 * reveal): the press then no longer decides where the list rests.
 */
export function useDisclosurePressAnchor(options: {
  listRef: RefObject<HTMLDivElement | null>;
  projectHeader: (directoryKey: string) => HTMLElement | undefined;
}): { onClickCapture: (event: MouseEvent<HTMLDivElement>) => void; release: () => void } {
  const { listRef } = options;
  const projectHeaderRef = useRef(options.projectHeader);
  projectHeaderRef.current = options.projectHeader;
  const pendingRef = useRef<DisclosurePress | undefined>(undefined);
  const appliedRef = useRef<DisclosurePress | undefined>(undefined);
  const heldRef = useRef<{ press: DisclosurePress; scrollTop: number; reholds: number } | undefined>(undefined);

  const hold = (press: DisclosurePress): void => {
    const list = listRef.current;
    if (!list) return;
    // Only a dock that differs from the one at the press is followed: one
    // already there when the control was pressed stays as it was. Its
    // reserve can settle by a fraction of a pixel once the card is measured,
    // which is the same dock.
    const dockChanged = Math.abs(topDockReserve(list) - press.reserve) > 1
      || Math.abs(bottomDockReserve(list) - press.bottomReserve) > 1;
    if (!holdPress(list, press, dockChanged ? "dock" : "pressed")) return;
    const region = topDockRegionOf(list);
    const again = heldRef.current?.press === press;
    // A new press starts from the dock as it is; an earlier one's hold ends.
    if (region && !again) releaseThreadDockHold(region);
    if (region && dockChanged && (topDockReserve(list) > 0 || bottomDockReserve(list) > 0)) {
      holdThreadDock(region, list.scrollTop);
    }
    heldRef.current = {
      press,
      scrollTop: list.scrollTop,
      reholds: again ? heldRef.current?.reholds ?? 0 : 0,
    };
  };

  // The owner applies sections and trays, so the press waits for the render
  // that shows the change.
  useLayoutEffect(() => {
    const press = pendingRef.current;
    if (!press) return;
    if (Date.now() - press.at > PRESS_ANCHOR_MS) {
      pendingRef.current = undefined;
      return;
    }
    const control = press.find();
    if (!control || disclosureExpanded(control) === press.expanded) return;
    pendingRef.current = undefined;
    appliedRef.current = press;
    hold(press);
  });
  // The render that applies the press can also remount the selected row
  // somewhere else (a fold keeps it above the folded section), and a
  // remounted selected row reveals itself in its own passive effect. A
  // row's effects run before the list's, so the list holds the control once
  // more after them: the operator's press, not a side effect of it, decides
  // where the list rests.
  useEffect(() => {
    const press = appliedRef.current;
    if (!press) return;
    appliedRef.current = undefined;
    hold(press);
  });
  // The press, or holding the control, can scroll the selected row out of
  // view or back into it. Its dock then arrives at an edge or leaves: it
  // moves the band a control stuck to the top sits in, and can cover the
  // control. Follow it, until the operator moves the list. The dock marks
  // its edge and reserve on the region (`selected-thread-dock-reserve.ts`),
  // and announces only a change at the top, so the region is watched.
  //
  // Attached to whichever list element is rendered: the list renders an
  // empty-state paragraph instead while no project has loaded, so the
  // element can arrive, or be replaced, after the first render.
  const attachedRef = useRef<{ list: HTMLElement; detach: () => void } | undefined>(undefined);
  useEffect(() => {
    const list = listRef.current;
    if (attachedRef.current?.list === list) return;
    attachedRef.current?.detach();
    attachedRef.current = undefined;
    const region = list ? topDockRegionOf(list) : null;
    if (!list || !region) return;
    const release = (): void => {
      heldRef.current = undefined;
      releaseThreadDockHold(region);
    };
    // Only a dock arriving, or growing, is followed. One leaving needs
    // nothing: a control still stuck rises with its band, and an uncovered
    // one is already clear. Following it back would bring the dock again.
    // Following it can also scroll the selected row out from under the
    // stuck headers by the dock's own measure, which would send the dock
    // away again with the control a reserve from where it was pressed. So
    // the dock is held where it was followed, while the list rests there.
    let reserves = { top: topDockReserve(list), bottom: bottomDockReserve(list) };
    const rehold = (): void => {
      const previous = reserves;
      reserves = { top: topDockReserve(list), bottom: bottomDockReserve(list) };
      const held = heldRef.current;
      if (!held || (reserves.top <= previous.top && reserves.bottom <= previous.bottom)) return;
      if (Math.abs(list.scrollTop - held.scrollTop) > 1 || held.reholds >= MAX_DOCK_REHOLDS) {
        release();
        return;
      }
      held.reholds += 1;
      if (!holdPress(list, held.press, "dock")) return;
      held.scrollTop = list.scrollTop;
      holdThreadDock(region, held.scrollTop);
    };
    // A fold the owner has not rendered yet keeps the control where it is
    // drawn when it lands. The operator may scroll on in the meantime, and
    // holding it where it was clicked would scroll the list back. The dock
    // can arrive or leave with that scroll, a frame after it, and move a
    // stuck control without another scroll: it is followed too, and the
    // control is then drawn under the dock as it is now, stuck to the top
    // or not as the scroll left it.
    const follow = (): void => {
      const press = pendingRef.current;
      const control = press?.find();
      if (!press || !control) return;
      press.top = control.getBoundingClientRect().top;
      press.stuckToTop = press.top > restingTop(control, list) + 1;
      press.reserve = topDockReserve(list);
      press.bottomReserve = bottomDockReserve(list);
    };
    const intents = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const dock = new MutationObserver(() => {
      follow();
      rehold();
    });
    dock.observe(region, { attributes: true, attributeFilter: ["class", "style"] });
    for (const type of intents) list.addEventListener(type, release, { passive: true });
    list.addEventListener("scroll", follow, { passive: true });
    attachedRef.current = {
      list,
      detach: () => {
        release();
        dock.disconnect();
        for (const type of intents) list.removeEventListener(type, release);
        list.removeEventListener("scroll", follow);
      },
    };
  });
  useEffect(() => () => {
    attachedRef.current?.detach();
    attachedRef.current = undefined;
  }, []);

  // A press is held until the operator moves on, which they do from outside
  // the list as well: left held, it would follow the dock a jump brings and
  // scroll the jumped-to project away again.
  const release = useCallback((): void => {
    pendingRef.current = undefined;
    appliedRef.current = undefined;
    heldRef.current = undefined;
    const region = listRef.current ? topDockRegionOf(listRef.current) : null;
    if (region) releaseThreadDockHold(region);
  }, [listRef]);

  const onClickCapture = (event: MouseEvent<HTMLDivElement>): void => {
    const list = event.currentTarget;
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest<HTMLElement>(DISCLOSURE_CONTROL_SELECTOR);
    if (!control || !list.contains(control)) return;
    const directoryKey = control.closest<HTMLElement>(".directory-row")?.dataset.directoryKey;
    let find: () => HTMLElement | null;
    if (control.classList.contains("directory-row__thread-divider")) {
      // `detail` 0 is the keyboard, which always toggles.
      const pressedBar = event.detail > 0
        && target?.closest(".directory-row__thread-divider-label") === null;
      if (pressedBar || (sectionDividerExpanded(control) === "false" && isStuckToListBottom(control))) {
        pendingRef.current = undefined;
        return;
      }
      const section = control.dataset.section as DirectoryThreadSection | undefined;
      find = () => directoryKey && section
        ? sectionDivider(projectHeaderRef.current(directoryKey)?.closest(".directory-row"), section)
        : null;
    } else if (control.classList.contains("directory-row__summary")) {
      // With Meta or Shift held the header selects and does not fold.
      if (event.metaKey || event.shiftKey) {
        pendingRef.current = undefined;
        return;
      }
      find = () => (directoryKey ? projectHeaderRef.current(directoryKey) : undefined) ?? null;
    } else {
      const rowKey = control.closest<HTMLElement>("[data-thread-row-key]")?.dataset.threadRowKey;
      find = () => {
        if (control.isConnected) return control;
        const row = rowKey === undefined
          ? undefined
          : [...list.querySelectorAll<HTMLElement>("[data-thread-row-key]")]
            .find((candidate) => candidate.dataset.threadRowKey === rowKey);
        return row?.querySelector<HTMLElement>(":scope > .thread-row__subthread-toggle") ?? null;
      };
    }
    const top = control.getBoundingClientRect().top;
    pendingRef.current = {
      find,
      expanded: disclosureExpanded(control),
      top,
      stuckToTop: top > restingTop(control, list) + 1,
      reserve: topDockReserve(list),
      bottomReserve: bottomDockReserve(list),
      at: Date.now(),
    };
  };

  return { onClickCapture, release };
}
