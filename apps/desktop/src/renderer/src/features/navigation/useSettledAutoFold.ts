import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { bottomDockReserve, topDockReserve } from "./selected-thread-dock-reserve";
import {
  SETTLED_AUTO_FOLD_SAMPLE_MS,
  SETTLED_AUTO_FOLD_SCROLL_QUIET_MS,
  stepSettledAutoFold,
  type SettledAutoFoldSample,
} from "./settled-auto-fold";

/** An open Settled section as the list draws it. */
export interface SettledSectionElements {
  /** The section's divider. It sticks, so its box says nothing about the rows. */
  divider: HTMLElement;
  /** The first element after the divider's list item, or null when no row is drawn yet. */
  first: Element | null;
  /** The last element of the project's thread list: Settled is its last section. */
  last: Element | null;
}

/**
 * The open Settled section a divider heads. The divider sits in its own list
 * item; the rows are that item's later siblings, through the end of the
 * project's thread list.
 */
export function settledSectionOf(divider: HTMLElement): SettledSectionElements {
  const item = divider.closest(".directory-row__threads-slot") ?? divider;
  return { divider, first: item.nextElementSibling, last: item.parentElement?.lastElementChild ?? null };
}

interface PendingFold {
  key: string;
  /** An element below the folded rows, measured before the fold. */
  anchor: HTMLElement;
  top: number;
  at: number;
}

const PENDING_FOLD_MS = 2_000;

/**
 * Folds each open Settled section the user has left alone for
 * `SETTLED_AUTO_FOLD_MS` (see `settled-auto-fold.ts`). Sampled on a timer and
 * on scroll, only while some section is open.
 *
 * A section folded while it sits above the viewport would pull everything
 * below it up. The list's own scroll anchoring cannot be trusted with sticky
 * dividers, so it is turned off for that fold and the next project's row is
 * held where it was on screen instead.
 */
export function useSettledAutoFold(params: {
  listRef: RefObject<HTMLElement | null>;
  /** Projects whose Settled section is open. The DOM decides whether it is drawn. */
  openKeys: readonly string[];
  settledSection: (key: string) => SettledSectionElements | null;
  /** A project whose Settled menu is open. */
  engagedKey?: string;
  fold: (key: string) => void;
}): void {
  const latest = useRef(params);
  latest.current = params;
  const aloneSince = useRef(new Map<string, number>());
  const lastScrollAt = useRef(0);
  const pending = useRef<PendingFold[]>([]);
  const restoreAnchoringFrame = useRef<number | undefined>(undefined);
  const openSignature = params.openKeys.join("\n");

  useEffect(() => {
    const list = params.listRef.current;
    if (!list || openSignature === "") {
      aloneSince.current = new Map();
      return;
    }
    const sample = (): void => {
      const current = latest.current;
      const now = Date.now();
      const listRect = list.getBoundingClientRect();
      const active = list.ownerDocument.activeElement;
      // Folding moves the selected row into the folded section's slot, and
      // a selected row reveals itself when it mounts: the list would scroll.
      const selected = [...list.querySelectorAll('[aria-current="true"]')];
      const sections = new Map<string, SettledSectionElements>();
      const samples: SettledAutoFoldSample[] = [];
      for (const key of current.openKeys) {
        const section = current.settledSection(key);
        if (!section) continue;
        sections.set(key, section);
        samples.push({
          key,
          inView: sectionInView(section, list, listRect),
          engaged: key === current.engagedKey
            || sectionHolds(section, active)
            || selected.some((element) => sectionHolds(section, element)),
        });
      }
      // A fold that never rendered must not leave anchoring off.
      pending.current = pending.current.filter((fold) => now - fold.at <= PENDING_FOLD_MS);
      if (pending.current.length === 0) list.style.overflowAnchor = "";
      const step = stepSettledAutoFold(aloneSince.current, samples, now, {
        scrolling: now - lastScrollAt.current < SETTLED_AUTO_FOLD_SCROLL_QUIET_MS,
      });
      aloneSince.current = step.aloneSince;
      for (const key of step.fold) {
        const section = sections.get(key)!;
        const bottom = rowsExtent(section)?.bottom ?? section.divider.getBoundingClientRect().bottom;
        const anchor = bottom <= visibleTop(section, list, listRect)
          ? unstuckSiblingAfter(section.divider.closest(".directory-row"))
          : null;
        if (anchor) {
          list.style.overflowAnchor = "none";
          pending.current.push({ key, anchor, top: anchor.getBoundingClientRect().top, at: now });
        }
        current.fold(key);
      }
    };
    let frame: number | undefined;
    const onScroll = (): void => {
      lastScrollAt.current = Date.now();
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        sample();
      });
    };
    list.addEventListener("scroll", onScroll, { passive: true });
    const interval = window.setInterval(sample, SETTLED_AUTO_FOLD_SAMPLE_MS);
    return () => {
      list.removeEventListener("scroll", onScroll);
      window.clearInterval(interval);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [params.listRef, openSignature]);

  // Once a fold above the viewport renders, put the row below it back where
  // it was, then hand anchoring back to the list.
  useLayoutEffect(() => {
    const list = params.listRef.current;
    if (!list || pending.current.length === 0) return;
    const now = Date.now();
    pending.current = pending.current.filter((fold) => {
      if (now - fold.at > PENDING_FOLD_MS || !fold.anchor.isConnected) return false;
      if (latest.current.settledSection(fold.key)) return true;
      list.scrollTop += fold.anchor.getBoundingClientRect().top - fold.top;
      return false;
    });
    if (pending.current.length > 0 || restoreAnchoringFrame.current !== undefined) return;
    restoreAnchoringFrame.current = window.requestAnimationFrame(() => {
      restoreAnchoringFrame.current = undefined;
      if (pending.current.length === 0) list.style.overflowAnchor = "";
    });
  });

  useEffect(() => () => {
    if (restoreAnchoringFrame.current !== undefined) {
      window.cancelAnimationFrame(restoreAnchoringFrame.current);
    }
  }, []);
}

/** The first later sibling that scrolls with the list: a stuck one would not move. */
function unstuckSiblingAfter(row: Element | null): HTMLElement | null {
  for (let next = row?.nextElementSibling; next; next = next.nextElementSibling) {
    if (!(next instanceof HTMLElement)) continue;
    const position = getComputedStyle(next).position;
    if (position !== "sticky" && position !== "fixed") return next;
  }
  return null;
}

/**
 * Where the section's rows can first be seen. The selected thread's dock
 * and a project header always cover the top of the list (a project's own
 * header sticks to the bottom of its row as the row scrolls out). Every row
 * lies below the divider, so one stuck under the header hides the rows
 * scrolled beneath it, and one stuck at the bottom means none is in view.
 */
function visibleTop(section: SettledSectionElements, list: HTMLElement, listRect: DOMRect): number {
  const header = section.divider.closest(".directory-row")
    ?.querySelector(":scope > .directory-row__header")
    ?.getBoundingClientRect().height ?? 0;
  return Math.max(listRect.top + topDockReserve(list) + header, section.divider.getBoundingClientRect().bottom);
}

/**
 * An element's box, or its children's for a `display: contents` list item,
 * which has none of its own.
 */
function boxOf(element: Element): { top: number; bottom: number } | null {
  const own = element.getBoundingClientRect();
  if (own.height > 0) return { top: own.top, bottom: own.bottom };
  if (getComputedStyle(element).display !== "contents") return null;
  let box: { top: number; bottom: number } | null = null;
  for (const child of element.children) {
    const inner = boxOf(child);
    if (!inner) continue;
    box = box ? { top: Math.min(box.top, inner.top), bottom: Math.max(box.bottom, inner.bottom) } : inner;
  }
  return box;
}

/** The span of the section's rows, from the first box drawn to the last. */
function rowsExtent(section: SettledSectionElements): { top: number; bottom: number } | null {
  const { first, last } = section;
  if (!first || !last) return null;
  let top: number | undefined;
  for (let element: Element | null = first; element; element = element.nextElementSibling) {
    top = boxOf(element)?.top;
    if (top !== undefined || element === last) break;
  }
  let bottom: number | undefined;
  for (let element: Element | null = last; element; element = element.previousElementSibling) {
    bottom = boxOf(element)?.bottom;
    if (bottom !== undefined || element === first) break;
  }
  return top !== undefined && bottom !== undefined ? { top, bottom } : null;
}

function sectionInView(section: SettledSectionElements, list: HTMLElement, listRect: DOMRect): boolean {
  const extent = rowsExtent(section);
  // The selected thread's bottom dock covers its reserve at the list's
  // bottom edge, as the top dock does at the top.
  return extent !== null && extent.bottom > visibleTop(section, list, listRect)
    && extent.top < listRect.bottom - bottomDockReserve(list);
}

/** Focus on the divider or on anything from the first row through the last. */
function sectionHolds(section: SettledSectionElements, active: Element | null): boolean {
  if (!active) return false;
  if (section.divider.contains(active)) return true;
  const { first, last } = section;
  if (!first || !last) return false;
  const afterFirst = first === active || first.contains(active)
    || Boolean(first.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING);
  const beforeLast = last === active || last.contains(active)
    || Boolean(last.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_PRECEDING);
  return afterFirst && beforeLast;
}
