import type { AnimationEvent } from "react";
import { isCalmMotion } from "./appearance";

export type PinnableAnimation = {
  startTime: CSSNumberish | null;
  animationName?: string;
  transitionProperty?: string;
};

export type PinnableElement = {
  isConnected?: boolean;
  getAnimations?: () => readonly PinnableAnimation[];
};

export type SharedEpochAnimationConfig<TElement extends PinnableElement = Element> = {
  /** CSS selector for every live element whose animation shares the document epoch. */
  selector: string;
  /** CSS `@keyframes` name to pin; unrelated animations and transitions are left alone. */
  animationName: string;
  /**
   * Whether `element` uses a finite two-run animation under Calm motion
   * (`data-motion="calm"`). Under Calm motion, a finite animation pinned to
   * timeline 0 would count as finished on mount, so it keeps its own start
   * time and re-pins when Calm motion turns off.
   */
  respectsCalmMotion: (element: TElement) => boolean;
};

export type SharedEpochAnimationEnvironment<TElement extends PinnableElement = Element> = {
  isCalmMotion: () => boolean;
  queryElements: (selector: string) => Iterable<TElement>;
  scheduleFlush?: (flush: () => void) => void;
  onPin?: () => void;
};

type PendingAnimationWrite<TElement extends PinnableElement> = {
  element: TElement;
  animation: PinnableAnimation;
  cache: WeakMap<TElement, PinnableAnimation>;
};

export type SharedEpochAnimationController<TElement extends PinnableElement = Element> = {
  isPinned: (element: TElement) => boolean;
  pin: (element: TElement) => void;
  flush: () => void;
  repinAll: () => void;
  /** Phase 1 (read-only): collect unpinned target animations without mutating style. */
  collectReads: (elements: Iterable<TElement>) => PendingAnimationWrite<TElement>[];
};

export type SharedEpochAnimation = {
  pin: (element: Element) => void;
  ref: (element: HTMLElement | null) => void;
  onAnimationStart: (event: AnimationEvent<HTMLElement>) => void;
  repinAll: () => void;
};

function matchesTargetAnimation(animation: PinnableAnimation, animationName: string): boolean {
  if ("transitionProperty" in animation && animation.transitionProperty !== undefined) {
    return false;
  }
  if ("animationName" in animation && animation.animationName !== undefined) {
    return animation.animationName === animationName;
  }
  return true;
}

function applyAnimationWrites<TElement extends PinnableElement>(
  writes: readonly PendingAnimationWrite<TElement>[],
): void {
  for (const { element, animation, cache } of writes) {
    if (animation.startTime !== 0) {
      animation.startTime = 0;
    }
    cache.set(element, animation);
  }
}

/**
 * Pins matching CSS animations on live elements to the document timeline's
 * origin (`startTime = 0`) so every instance moves in phase on the compositor
 * with no React tick, timer, or root-level CSS variable.
 *
 * Reads (`getAnimations()`) and writes (`animation.startTime = 0`) are split
 * into two phases across each batch so mounting or re-pinning N elements
 * triggers one style recalculation instead of N interleaved read-write flushes.
 */
export function createSharedEpochAnimationController<TElement extends PinnableElement>(
  config: SharedEpochAnimationConfig<TElement>,
  env: SharedEpochAnimationEnvironment<TElement>,
): SharedEpochAnimationController<TElement> {
  // A canceled CSS animation loses its startTime. Keep its identity weakly so
  // the initial animationstart event can skip a second style query after the
  // ref has already pinned it, while a replacement animation still gets pinned.
  const pinnedAnimations = new WeakMap<TElement, PinnableAnimation>();
  const pendingElements = new Set<TElement>();
  let flushScheduled = false;

  const isPinned = (element: TElement): boolean =>
    pinnedAnimations.get(element)?.startTime === 0;

  const collectReads = (elements: Iterable<TElement>): PendingAnimationWrite<TElement>[] => {
    const writes: PendingAnimationWrite<TElement>[] = [];
    for (const element of elements) {
      if ("isConnected" in element && element.isConnected === false) {
        continue;
      }
      if (config.respectsCalmMotion(element) && env.isCalmMotion()) {
        continue;
      }
      if (isPinned(element) || typeof element.getAnimations !== "function") {
        continue;
      }
      for (const animation of element.getAnimations()) {
        if (!matchesTargetAnimation(animation, config.animationName)) {
          continue;
        }
        writes.push({ element, animation, cache: pinnedAnimations });
      }
    }
    return writes;
  };

  const flush = (): void => {
    flushScheduled = false;
    if (pendingElements.size === 0) {
      return;
    }
    const batch = [...pendingElements];
    pendingElements.clear();
    const writes = collectReads(batch);
    applyAnimationWrites(writes);
  };

  const pin = (element: TElement): void => {
    env.onPin?.();
    if (config.respectsCalmMotion(element) && env.isCalmMotion()) {
      return;
    }
    if (isPinned(element)) {
      return;
    }
    if (env.scheduleFlush) {
      pendingElements.add(element);
      if (!flushScheduled) {
        flushScheduled = true;
        env.scheduleFlush(flush);
      }
      return;
    }
    applyAnimationWrites(collectReads([element]));
  };

  const repinAll = (): void => {
    pendingElements.clear();
    flushScheduled = false;
    applyAnimationWrites(collectReads(env.queryElements(config.selector)));
  };

  return { isPinned, pin, flush, repinAll, collectReads };
}

type RegisteredEpochEntry = {
  selector: string;
  controller: SharedEpochAnimationController<Element>;
  pendingElements: Set<Element>;
};

const registeredEntries = new Set<RegisteredEpochEntry>();
let globalFlushScheduled = false;
let watchedMatchMedia: typeof window.matchMedia | undefined;
let watchedDocumentElement: Element | undefined;

function flushPendingSharedEpochPins(): void {
  globalFlushScheduled = false;
  const writes: PendingAnimationWrite<Element>[] = [];
  // Phase 1: read all queued elements across every registered animation before
  // mutating any animation's startTime, avoiding N forced UpdateLayoutTree flushes.
  for (const entry of registeredEntries) {
    if (entry.pendingElements.size === 0) {
      continue;
    }
    const batch = [...entry.pendingElements];
    entry.pendingElements.clear();
    writes.push(...entry.controller.collectReads(batch));
  }
  // Phase 2: pin every collected animation in one write pass.
  applyAnimationWrites(writes);
}

function scheduleSharedEpochPin(entry: RegisteredEpochEntry, element: Element): void {
  ensureMotionWatchers();
  if (entry.controller.isPinned(element)) {
    return;
  }
  entry.pendingElements.add(element);
  if (!globalFlushScheduled) {
    globalFlushScheduled = true;
    queueMicrotask(flushPendingSharedEpochPins);
  }
}

function repinAllRegistered(): void {
  if (typeof document === "undefined") {
    return;
  }
  const writes: PendingAnimationWrite<Element>[] = [];
  for (const entry of registeredEntries) {
    entry.pendingElements.clear();
    writes.push(...entry.controller.collectReads(document.querySelectorAll(entry.selector)));
  }
  applyAnimationWrites(writes);
}

/**
 * Re-pins live elements when `prefers-reduced-motion` turns back off.
 *
 * `app.css` drops looping animations under Reduce Motion, and the browser
 * CANCELS them rather than pausing them. Turning the preference back off
 * therefore builds a NEW animation whose `startTime` is the moment of the
 * flip, which would leave marks already on screen permanently out of phase
 * with marks mounted afterwards (PR #1187).
 *
 * The live set is read off the DOM rather than kept in a module-level registry
 * of mounted elements so detached nodes can never leak.
 */
function ensureReducedMotionWatcher(): void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return;
  }
  if (watchedMatchMedia === window.matchMedia) {
    return;
  }
  watchedMatchMedia = window.matchMedia;
  const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  reducedMotionQuery.addEventListener("change", () => {
    if (reducedMotionQuery.matches) {
      return;
    }
    repinAllRegistered();
  });
}

/**
 * Re-pins live elements when Calm motion turns off. Calm animations keep their
 * mount-time start, so turning Calm off would leave each one looping on its
 * own phase.
 */
function ensureCalmMotionWatcher(): void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return;
  }
  if (watchedDocumentElement === document.documentElement) {
    return;
  }
  watchedDocumentElement = document.documentElement;
  new MutationObserver(() => {
    if (isCalmMotion()) {
      return;
    }
    repinAllRegistered();
  }).observe(document.documentElement, { attributeFilter: ["data-motion"] });
}

function ensureMotionWatchers(): void {
  ensureReducedMotionWatcher();
  ensureCalmMotionWatcher();
}

/**
 * Registers a CSS keyframe animation to share the document timeline's origin
 * across every mounted instance, including after DOM moves (`insertBefore`),
 * `display: none` toggles, Reduce Motion flips, and Calm motion toggles.
 */
export function createSharedEpochAnimation(
  config: SharedEpochAnimationConfig<Element>,
): SharedEpochAnimation {
  const controller = createSharedEpochAnimationController(config, {
    isCalmMotion,
    queryElements: (selector) => (
      typeof document === "undefined" ? [] : document.querySelectorAll(selector)
    ),
    onPin: ensureMotionWatchers,
  });

  const entry: RegisteredEpochEntry = {
    selector: config.selector,
    controller,
    pendingElements: new Set<Element>(),
  };
  registeredEntries.add(entry);
  ensureMotionWatchers();

  const pin = (element: Element): void => {
    scheduleSharedEpochPin(entry, element);
  };

  const ref = (element: HTMLElement | null): void => {
    if (element) {
      scheduleSharedEpochPin(entry, element);
    }
  };

  const onAnimationStart = (event: AnimationEvent<HTMLElement>): void => {
    if (event.animationName === config.animationName) {
      scheduleSharedEpochPin(entry, event.currentTarget);
    }
  };

  return {
    pin,
    ref,
    onAnimationStart,
    repinAll: controller.repinAll,
  };
}
