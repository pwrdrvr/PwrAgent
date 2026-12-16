import { useEffect, useLayoutEffect, useRef, type MouseEvent, type RefObject } from "react";
import {
  isStuckToListBottom,
  restingTop,
  sectionDivider,
  sectionDividerExpanded,
  type DirectoryThreadSection,
} from "./directory-section-dom";
import {
  bottomDockReserve,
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
  reserve: number;
  at: number;
};

function disclosureExpanded(control: HTMLElement): string | null {
  return control.classList.contains("directory-row__thread-divider")
    ? sectionDividerExpanded(control)
    : control.getAttribute("aria-expanded");
}

/**
 * Scroll the list so the pressed control is where it was pressed. A control
 * pressed where it stuck to the top keeps its place in that band, which the
 * dock lowers while it is at the top.
 *
 * Once the selected-thread dock has arrived after the press (`dockArrived`),
 * a control it covers moves just clear of it. The render that applies the
 * press still shows the dock from before (it settles a frame later, and may
 * be on its way out), so that hold leaves a dock already over the control
 * alone.
 */
function holdPress(list: HTMLElement, press: DisclosurePress, dockArrived = false): boolean {
  const control = press.find();
  if (!control) return false;
  const target = press.top + (press.stuckToTop ? topDockReserve(list) - press.reserve : 0);
  const delta = restingTop(control, list) - target;
  if (Math.abs(delta) >= 0.5) list.scrollTop += delta;
  const bottomReserve = bottomDockReserve(list);
  const topReserve = topDockReserve(list);
  if (!dockArrived || (bottomReserve === 0 && topReserve === 0)) return true;
  const box = control.getBoundingClientRect();
  const bounds = list.getBoundingClientRect();
  const bottomEdge = bounds.bottom - bottomReserve;
  const topEdge = bounds.top + topReserve;
  if (bottomReserve > 0 && box.bottom > bottomEdge) list.scrollTop += box.bottom - bottomEdge;
  else if (topReserve > 0 && !press.stuckToTop && box.top < topEdge) list.scrollTop -= topEdge - box.top;
  return true;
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
 * Returns the list's click-capture handler.
 */
export function useDisclosurePressAnchor(options: {
  listRef: RefObject<HTMLDivElement | null>;
  projectHeader: (directoryKey: string) => HTMLElement | undefined;
}): (event: MouseEvent<HTMLDivElement>) => void {
  const { listRef } = options;
  const projectHeaderRef = useRef(options.projectHeader);
  projectHeaderRef.current = options.projectHeader;
  const pendingRef = useRef<DisclosurePress | undefined>(undefined);
  const appliedRef = useRef<DisclosurePress | undefined>(undefined);
  const heldRef = useRef<{ press: DisclosurePress; scrollTop: number; reholds: number } | undefined>(undefined);

  const hold = (press: DisclosurePress): void => {
    const list = listRef.current;
    if (!list || !holdPress(list, press)) return;
    heldRef.current = {
      press,
      scrollTop: list.scrollTop,
      reholds: heldRef.current?.press === press ? heldRef.current.reholds : 0,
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
    };
    // Only a dock arriving, or growing, is followed. One leaving needs
    // nothing: a control still stuck rises with its band, and an uncovered
    // one is already clear. Following it back would bring the dock again.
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
      if (holdPress(list, held.press, true)) held.scrollTop = list.scrollTop;
    };
    // A fold the owner has not rendered yet keeps the control where it is
    // drawn when it lands. The operator may scroll on in the meantime, and
    // holding it where it was clicked would scroll the list back.
    const follow = (): void => {
      const press = pendingRef.current;
      const control = press?.find();
      if (press && control) press.top = control.getBoundingClientRect().top;
    };
    const intents = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const dock = new MutationObserver(rehold);
    dock.observe(region, { attributes: true, attributeFilter: ["class", "style"] });
    for (const type of intents) list.addEventListener(type, release, { passive: true });
    list.addEventListener("scroll", follow, { passive: true });
    attachedRef.current = {
      list,
      detach: () => {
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

  return (event) => {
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
      at: Date.now(),
    };
  };
}
