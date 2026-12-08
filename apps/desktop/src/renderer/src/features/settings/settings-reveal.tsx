import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import type { SettingsRevealTarget } from "./settings-search";

/** How long a revealed row or field keeps its outline. */
export const REVEAL_HIGHLIGHT_MS = 2_400;
/** Space left between a revealed element and its section's pinned header. */
const REVEAL_SCROLL_GAP_PX = 12;

/**
 * Scroll an element to the top of the pane, below its section's pinned
 * header, so what it holds reads down from there. `nearest` stopped as soon
 * as the element's bottom edge entered view.
 */
export function scrollUnderPinnedHeader(element: HTMLElement) {
  const header = element.closest(".settings-panel")
    ?.querySelector<HTMLElement>(":scope > .settings-section__header-button");
  element.style.scrollMarginTop = `${(header?.getBoundingClientRect().height ?? 0) + REVEAL_SCROLL_GAP_PX}px`;
  element.scrollIntoView?.({ block: "start" });
}

/**
 * Outline an element for a moment. An attribute rather than a class, so a
 * re-render of the element's own `className` cannot wipe it early.
 */
export function flashRevealed(element: HTMLElement) {
  // One timer per element: a second reveal restarts the outline rather than
  // having the first one's timer clear it early.
  window.clearTimeout(revealTimers.get(element));
  element.setAttribute("data-search-revealed", "");
  revealTimers.set(element, window.setTimeout(() => {
    revealTimers.delete(element);
    element.removeAttribute("data-search-revealed");
  }, REVEAL_HIGHLIGHT_MS));
}
const revealTimers = new WeakMap<HTMLElement, number>();

/** A search result for the open page to bring into view. */
export type SettingsRevealRequest = SettingsRevealTarget & {
  id: number;
  /**
   * A field that has not rendered in time: its card reveals meanwhile, and
   * the field still takes over if it renders before the request expires (a
   * pane that loads its rows).
   */
  sectionFallback?: boolean;
};

/** Field and card each reveal a request at most once. */
export type SettingsRevealClaim = `${number}:${"field" | "section"}`;

type SettingsRevealContextValue = {
  request: SettingsRevealRequest | undefined;
  /** True for the first caller per claim, so one result reveals once. */
  claim: (key: SettingsRevealClaim) => boolean;
};

const SettingsRevealContext = createContext<SettingsRevealContextValue | null>(null);

export function SettingsRevealProvider(props: {
  request: SettingsRevealRequest | undefined;
  claim: (key: SettingsRevealClaim) => boolean;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ request: props.request, claim: props.claim }),
    [props.claim, props.request],
  );
  return (
    <SettingsRevealContext.Provider value={value}>
      {props.children}
    </SettingsRevealContext.Provider>
  );
}

/**
 * The card a field sits in: its slug, so a result can tell two "Enabled"
 * rows apart, and a way to open it, so a field in a collapsed card is not
 * revealed behind its header. Groups chain to the card around them.
 */
export type SettingsRevealScope = {
  slug?: string;
  expand: () => void;
  parent?: SettingsRevealScope;
};

const SettingsRevealScopeContext = createContext<SettingsRevealScope | undefined>(undefined);

export function SettingsRevealScopeProvider(props: {
  scope: SettingsRevealScope;
  children: ReactNode;
}) {
  return (
    <SettingsRevealScopeContext.Provider value={props.scope}>
      {props.children}
    </SettingsRevealScopeContext.Provider>
  );
}

export function useSettingsRevealScope(): SettingsRevealScope | undefined {
  return useContext(SettingsRevealScopeContext);
}

/** A `SettingsSwitch` inside a field leaves the reveal to the field. */
const InSettingsFieldContext = createContext(false);
export const InSettingsFieldProvider = InSettingsFieldContext.Provider;

/** Open every collapsed card around a field, innermost first. */
export function expandSettingsRevealScopes(scope: SettingsRevealScope | undefined): void {
  for (let current = scope; current; current = current.parent) current.expand();
}

function nearestSlug(scope: SettingsRevealScope | undefined): string | undefined {
  for (let current = scope; current; current = current.parent) {
    if (current.slug !== undefined) return current.slug;
  }
  return undefined;
}

const FOCUSABLE = [
  "input:not([disabled]):not([type='hidden'])",
  "textarea:not([disabled])",
  "button:not([disabled])",
  "[role='switch']:not([disabled])",
  "[role='combobox']:not([disabled])",
  "[role='radio'][tabindex='0']:not([disabled])",
  "[tabindex='0']:not([disabled])",
].join(", ");

/**
 * Reveal a field or a standalone switch when a search result names it: open
 * its card, scroll it under the card's pinned header, outline it, and put
 * focus on its control. `highlight` picks what is outlined, from the
 * element `ref` holds.
 */
export function useSettingsFieldReveal(
  label: string,
  ref: RefObject<HTMLElement | null>,
  highlight: (element: HTMLElement) => HTMLElement = (element) => element,
) {
  const reveal = useContext(SettingsRevealContext);
  const scope = useContext(SettingsRevealScopeContext);
  const inField = useContext(InSettingsFieldContext);
  const highlightRef = useRef(highlight);
  useLayoutEffect(() => {
    highlightRef.current = highlight;
  });
  const request = reveal?.request;
  useEffect(() => {
    if (!request || !reveal || inField || request.kind !== "field" || request.label !== label) return;
    if (request.sectionSlug !== undefined && nearestSlug(scope) !== request.sectionSlug) return;
    const element = ref.current;
    if (!element || !reveal.claim(`${request.id}:field`)) return;
    expandSettingsRevealScopes(scope);
    // Not cancelled on cleanup: opening the card re-renders this field, and
    // a claimed request has to finish or nothing reveals it.
    window.requestAnimationFrame(() => {
      scrollUnderPinnedHeader(element);
      // A card that was closed animates open; settle the scroll once it has.
      window.setTimeout(() => scrollUnderPinnedHeader(element), 200);
      flashRevealed(highlightRef.current(element));
      const control = element.matches(FOCUSABLE) ? element : element.querySelector<HTMLElement>(FOCUSABLE);
      control?.focus({ preventScroll: true });
    });
  }, [inField, label, ref, request, reveal, scope]);
}

/**
 * Reveal a card when a search result names it, through `focus`, the card's
 * own way of being brought into view.
 */
export function useSettingsSectionReveal(
  match: { slug?: string; title: string; group: boolean },
  ref: RefObject<HTMLElement | null>,
  focus: () => void,
) {
  const reveal = useContext(SettingsRevealContext);
  const request = reveal?.request;
  const focusRef = useRef(focus);
  useLayoutEffect(() => {
    focusRef.current = focus;
  });
  useEffect(() => {
    if (!request || !reveal) return;
    // A card answers its own result, and stands in for a field that has not
    // rendered in time.
    const asFallback = request.kind === "field" && request.sectionFallback === true;
    if (request.kind !== "section" && !asFallback) return;
    const matches = asFallback
      ? !match.group && request.sectionSlug !== undefined && request.sectionSlug === match.slug
      : match.group
      ? request.group === true && request.label === match.title
      : request.group !== true
        && (request.sectionSlug !== undefined ? request.sectionSlug === match.slug : request.label === match.title);
    if (!matches || !ref.current || !reveal.claim(`${request.id}:section`)) return;
    focusRef.current();
    flashRevealed(ref.current);
  }, [match.group, match.slug, match.title, ref, request, reveal]);
}
