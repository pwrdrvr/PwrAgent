import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { SettingsRevealTarget } from "./settings-search";
import {
  SettingsRevealController,
  settingsFieldRevealMatches,
  settingsSectionRevealMatches,
  type SettingsRevealClaim,
  type SettingsRevealRequest,
} from "./settings-reveal-controller";

export type { SettingsRevealClaim, SettingsRevealRequest } from "./settings-reveal-controller";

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

/** A card opens over 120 ms (`.settings-section__body-clip`); scroll after. */
const OPEN_SETTLE_MS = 160;
/** Frames to wait for an opened card to stop being `inert`. */
const INTERACTIVE_WAIT_FRAMES = 20;

/**
 * Run `then` once `element` is out of every collapsed card and group: a
 * card that was just told to open is still `inert` until React commits it,
 * and focus asked for before that is silently refused. On the open page that
 * commit can land after the next frame.
 */
export function whenInteractive(element: HTMLElement, then: () => void) {
  const attempt = (frame: number) => {
    if (element.closest("[inert]") && frame < INTERACTIVE_WAIT_FRAMES) {
      window.requestAnimationFrame(() => attempt(frame + 1));
      return;
    }
    then();
  };
  window.requestAnimationFrame(() => attempt(0));
}

/**
 * The screen's reveal requests: the live one, a way to claim it, and a way to
 * issue a new one. The lifecycle (card fallback, expiry, replacement) is
 * `SettingsRevealController`'s, on the window's timers.
 */
export function useSettingsRevealRequests() {
  const [request, setRequest] = useState<SettingsRevealRequest>();
  const [controller] = useState(() => new SettingsRevealController(
    {
      setTimeout: (run, ms) => window.setTimeout(run, ms),
      clearTimeout: (handle) => window.clearTimeout(handle),
    },
    setRequest,
  ));
  useEffect(() => () => controller.dispose(), [controller]);
  const claim = useCallback((key: SettingsRevealClaim) => controller.claim(key), [controller]);
  const issue = useCallback((target: SettingsRevealTarget) => {
    controller.issue(target);
  }, [controller]);
  return { request, claim, issue };
}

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
 * Whether a pending search result names one of these labels, for a control
 * that is not mounted until its container opens (a connection row's drawer).
 * The container opens on `true`, and the control's own
 * `useSettingsFieldReveal` takes the reveal from there.
 */
export function useSettingsRevealNames(labels: readonly string[]): boolean {
  const reveal = useContext(SettingsRevealContext);
  const scope = useContext(SettingsRevealScopeContext);
  const request = reveal?.request;
  if (!request) return false;
  const slug = nearestSlug(scope);
  return labels.some((label) => settingsFieldRevealMatches(request, label, slug));
}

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
    if (!request || !reveal || inField || !settingsFieldRevealMatches(request, label, nearestSlug(scope))) return;
    const element = ref.current;
    if (!element || !reveal.claim(`${request.id}:field`)) return;
    // Inside a collapsed card or group now, so one is about to animate open.
    const opening = Boolean(element.closest("[inert]"));
    expandSettingsRevealScopes(scope);
    // Native disclosures keep descendants mounted but unfocusable. Open
    // every enclosing disclosure before measuring or focusing the field.
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    // Not cancelled on cleanup: opening the card re-renders this field, and
    // a claimed request has to finish or nothing reveals it.
    whenInteractive(element, () => {
      // One scroll, once the opening card has its full height: scrolling
      // during its transition landed short and jumped again after.
      if (opening) window.setTimeout(() => scrollUnderPinnedHeader(element), OPEN_SETTLE_MS);
      else scrollUnderPinnedHeader(element);
      const row = highlightRef.current(element);
      flashRevealed(row);
      const control = element.matches(FOCUSABLE) ? element : element.querySelector<HTMLElement>(FOCUSABLE);
      if (control) {
        control.focus({ preventScroll: true });
      } else {
        // Its control is disabled (a parent switch is off), and a disabled
        // control takes no focus. The row takes it instead, so the setting
        // and its reason are read out and Tab continues from here rather
        // than from the search field.
        if (!row.hasAttribute("tabindex")) row.tabIndex = -1;
        row.focus({ preventScroll: true });
      }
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
    // A card answers its own result, and stands in for a field that has not
    // rendered in time.
    const card = { slug: match.slug, title: match.title, group: match.group };
    if (!request || !reveal || !settingsSectionRevealMatches(request, card)) return;
    if (!ref.current || !reveal.claim(`${request.id}:section`)) return;
    focusRef.current();
    flashRevealed(ref.current);
  }, [match.group, match.slug, match.title, ref, request, reveal]);
}
