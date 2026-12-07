import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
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
  /** The first element after the divider, or null when no row is drawn yet. */
  first: Element | null;
  /** The last element of the project's thread list: Settled is its last section. */
  last: Element | null;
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
      const sections = new Map<string, SettledSectionElements>();
      const samples: SettledAutoFoldSample[] = [];
      for (const key of current.openKeys) {
        const section = current.settledSection(key);
        if (!section) continue;
        sections.set(key, section);
        samples.push({
          key,
          inView: sectionInView(section, listRect),
          engaged: key === current.engagedKey || sectionHolds(section, active),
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
        const bottom = (section.last ?? section.divider).getBoundingClientRect().bottom;
        const anchor = bottom <= visibleTop(section, listRect)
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
 * Where the section's rows can first be seen. Every row lies below the
 * divider, so one stuck at the top (under the project header) hides the rows
 * scrolled beneath it, and one stuck at the bottom means none is in view.
 */
function visibleTop(section: SettledSectionElements, listRect: DOMRect): number {
  return Math.max(listRect.top, section.divider.getBoundingClientRect().bottom);
}

function sectionInView(section: SettledSectionElements, listRect: DOMRect): boolean {
  if (!section.first) return false;
  const top = section.first.getBoundingClientRect().top;
  const bottom = (section.last ?? section.first).getBoundingClientRect().bottom;
  return bottom > visibleTop(section, listRect) && top < listRect.bottom;
}

/** Focus on the divider or on anything drawn after it in the section. */
function sectionHolds(section: SettledSectionElements, active: Element | null): boolean {
  if (!active) return false;
  if (section.divider.contains(active)) return true;
  const container = section.divider.parentElement;
  return Boolean(container?.contains(active))
    && Boolean(section.divider.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING);
}
