import type { AnimationEvent } from "react";
import { isCalmMotion } from "./appearance";

export type PinnableAnimation = {
  startTime: CSSNumberish | null;
  animationName?: string;
  transitionProperty?: string;
};

export type PinnableElement = {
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
  onPin?: () => void;
};

export type SharedEpochAnimationController<TElement extends PinnableElement = Element> = {
  pin: (element: TElement) => void;
  repinAll: () => void;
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

/**
 * Pins matching CSS animations on live elements to the document timeline's
 * origin (`startTime = 0`) so every instance moves in phase on the compositor
 * with no React tick, timer, or root-level CSS variable.
 */
export function createSharedEpochAnimationController<TElement extends PinnableElement>(
  config: SharedEpochAnimationConfig<TElement>,
  env: SharedEpochAnimationEnvironment<TElement>,
): SharedEpochAnimationController<TElement> {
  // A canceled CSS animation loses its startTime. Keep its identity weakly so
  // the initial animationstart event can skip a second style query after the
  // ref has already pinned it, while a replacement animation still gets pinned.
  const pinnedAnimations = new WeakMap<TElement, PinnableAnimation>();

  const pin = (element: TElement): void => {
    env.onPin?.();
    if (config.respectsCalmMotion(element) && env.isCalmMotion()) {
      return;
    }
    if (pinnedAnimations.get(element)?.startTime === 0) {
      return;
    }
    if (typeof element.getAnimations !== "function") {
      return;
    }

    for (const animation of element.getAnimations()) {
      if (!matchesTargetAnimation(animation, config.animationName)) {
        continue;
      }
      if (animation.startTime !== 0) {
        animation.startTime = 0;
      }
      pinnedAnimations.set(element, animation);
    }
  };

  const repinAll = (): void => {
    for (const element of env.queryElements(config.selector)) {
      pin(element);
    }
  };

  return { pin, repinAll };
}

const repinCallbacks = new Set<() => void>();
let watchedMatchMedia: typeof window.matchMedia | undefined;
let watchedDocumentElement: Element | undefined;

function repinAllRegistered(): void {
  for (const repin of repinCallbacks) {
    repin();
  }
}

/**
 * Re-pins live elements when `prefers-reduced-motion` changes.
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
  window
    .matchMedia("(prefers-reduced-motion: reduce)")
    .addEventListener("change", repinAllRegistered);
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

  repinCallbacks.add(controller.repinAll);
  ensureMotionWatchers();

  const ref = (element: HTMLElement | null): void => {
    if (element) {
      controller.pin(element);
    }
  };

  const onAnimationStart = (event: AnimationEvent<HTMLElement>): void => {
    if (event.animationName === config.animationName) {
      controller.pin(event.currentTarget);
    }
  };

  return {
    pin: controller.pin,
    ref,
    onAnimationStart,
    repinAll: controller.repinAll,
  };
}
