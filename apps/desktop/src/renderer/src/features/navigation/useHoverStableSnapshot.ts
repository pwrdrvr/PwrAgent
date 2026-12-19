import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";
import type { FocusEventHandler, MouseEventHandler, PointerEventHandler } from "react";
import {
  INITIAL_LIST_CHOREOGRAPHY_CLOCK,
  advanceListChoreographyClock,
  decideListChoreography,
  isImmediateListChoreographyTiming,
  keptListChoreographyKeys,
  releaseListChoreographyClock,
  type ListChoreographyTiming,
} from "./list-choreography";

const HOVER_STABLE_ROW_SELECTOR = "[data-hover-stable-row]";
const HOVER_STABLE_RELEASE_SELECTOR = "[data-hover-stable-release]";

function closestHoverStableRow(target: EventTarget | null): Element | null {
  return target instanceof Element
    ? target.closest(HOVER_STABLE_ROW_SELECTOR)
    : null;
}

/**
 * Paced, animated structure changes for a hover-stable list
 * (`list-choreography.ts`). Without it the hook shows the latest value as soon
 * as the operator leaves the rows.
 */
export type HoverStableChoreography<T> = {
  /** Seed newly visible structure without releasing or reordering the rest of the list. */
  admitArrivals?: (shown: T, latest: T, held: boolean) => T;
  sameStructure: (a: T, b: T) => boolean;
  /** Rows `shown` holds that `latest` no longer does. */
  leavingKeys: (shown: T, latest: T) => string[];
  /** `latest` with `keys` put back where `shown` had them. */
  withSticky: (shown: T, latest: T, keys: ReadonlySet<string>) => T;
  /** Rows that never depart: the open thread. */
  stickyKeys: ReadonlySet<string>;
  timing: ListChoreographyTiming;
  /** Read layout before a structural commit; the result reaches `animateCommit`. */
  measure?: () => unknown;
  animateCommit?: (before: unknown) => void;
  /** Start the departure of these shown rows; the list commits after `timing.liftMs`. */
  depart?: (keys: string[]) => void;
  /** Called after every structural commit. */
  settle?: () => void;
  now?: () => number;
};

function closestHoverStableRelease(target: EventTarget | null): Element | null {
  return target instanceof Element
    ? target.closest(HOVER_STABLE_RELEASE_SELECTOR)
    : null;
}

/**
 * Hold one rendered navigation snapshot while the pointer rests on its rows.
 *
 * Every lens keeps computing its authoritative order in the parent. This hook
 * only delays when that newest snapshot becomes visible, so an update cannot
 * replace the card under a stationary pointer between pointer-down and click.
 * A caller can hydrate non-positional fields from the latest value while the
 * structure is frozen. Leaving the row area reveals the latest snapshot in
 * one render.
 *
 * A command the operator chose is the opposite of background churn: its
 * result must appear under the pointer that chose it. `reveal` shows the
 * latest value until that result has landed, then freezes again on the value
 * that contains it. It never drops the freeze. A released list stays live
 * until the next `pointerover`, and a resting pointer may not produce one, so
 * the first background re-sort after the command would move rows under it.
 */
export function useHoverStableSnapshot<T>(params: {
  hydrateFrozenValue?: (frozenValue: T, latestValue: T) => T;
  scope: string;
  /**
   * Ids of the reads the latest value is still waiting for. A command can
   * settle before the read it invalidated replaces the list, so a revealed
   * command keeps showing the latest value until each read outstanding when
   * it settled has landed once. Reads invalidated later are background churn
   * and do not extend the wait.
   */
  outstandingReads?: readonly string[];
  value: T;
  choreography?: HoverStableChoreography<T>;
}): {
  /** Shown rows the latest value no longer holds (choreography only). */
  leavingKeys: readonly string[];
  onBlurCapture: FocusEventHandler<HTMLDivElement>;
  onFocusCapture: FocusEventHandler<HTMLDivElement>;
  onClickCapture: MouseEventHandler<HTMLDivElement>;
  onPointerCancel: PointerEventHandler<HTMLDivElement>;
  onPointerLeave: PointerEventHandler<HTMLDivElement>;
  onPointerOut: PointerEventHandler<HTMLDivElement>;
  onPointerOver: PointerEventHandler<HTMLDivElement>;
  release: () => void;
  reveal: <Result>(operation: () => Result) => Result;
  value: T;
} {
  const latestValueRef = useRef(params.value);
  latestValueRef.current = params.value;
  const frozenValueRef = useRef(params.value);
  const hoveringRowRef = useRef(false);
  const scopeRef = useRef(params.scope);
  const pendingRevealsRef = useRef(0);
  // "settling": a revealed command just settled; the next render records
  // which reads it left outstanding. A set: those reads, until each lands.
  const awaitedReadsRef = useRef<"settling" | Set<string>>(undefined);
  const [, renderLatestValue] = useReducer((revision: number) => revision + 1, 0);
  const choreography = params.choreography;
  const choreographyRef = useRef(choreography);
  choreographyRef.current = choreography;
  // The committed structure under choreography: what the operator sees.
  const shownValueRef = useRef(params.value);
  const clockRef = useRef(INITIAL_LIST_CHOREOGRAPHY_CLOCK);
  const releasedRef = useRef(false);
  const flushRef = useRef(false);
  const focusHeldRef = useRef(false);
  // The list the keyboard focus hold belongs to, to check it still has focus.
  const focusContainerRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<{ at: number; id: ReturnType<typeof setTimeout> }>(undefined);
  const measuredRef = useRef<{ before: unknown }>(undefined);
  // The same leaving rows keep the same array, so what the list derives
  // from them (the rows' leaving context) does not change every render.
  const leavingKeysRef = useRef<readonly string[]>(NO_LEAVING_KEYS);

  // Read before the wait below can end, so the render in which the awaited
  // read lands is still revealed and the freeze takes the value that has it.
  const revealing =
    pendingRevealsRef.current > 0
    || awaitedReadsRef.current !== undefined;
  if (awaitedReadsRef.current) {
    const outstanding = new Set(params.outstandingReads);
    const awaited = awaitedReadsRef.current === "settling"
      ? outstanding
      : new Set([...awaitedReadsRef.current].filter((id) => outstanding.has(id)));
    awaitedReadsRef.current = awaited.size > 0 ? awaited : undefined;
  }

  if (scopeRef.current !== params.scope) {
    scopeRef.current = params.scope;
    hoveringRowRef.current = false;
    focusHeldRef.current = false;
    frozenValueRef.current = params.value;
    shownValueRef.current = params.value;
    clockRef.current = INITIAL_LIST_CHOREOGRAPHY_CLOCK;
    // Rows hidden for a departure in the old list are shown again.
    flushRef.current = true;
  }
  if (revealing && hoveringRowRef.current) {
    frozenValueRef.current = params.value;
  }
  // A command's result shows at once, as does everything when a caller
  // releases the list on purpose (a jump or a reveal).
  if (choreography && (revealing || flushRef.current)) {
    shownValueRef.current = params.value;
  }

  // The pointer left the rows: under choreography the list now settles at
  // its own pace. Without it, this shows the latest value.
  const softRelease = useCallback(() => {
    if (!hoveringRowRef.current) return;
    hoveringRowRef.current = false;
    if (!focusHeldRef.current) releasedRef.current = true;
    renderLatestValue();
  }, []);

  // A caller releasing the list on purpose wants the latest value now.
  const release = useCallback(() => {
    const wasHeld = hoveringRowRef.current || focusHeldRef.current;
    hoveringRowRef.current = false;
    focusHeldRef.current = false;
    if (choreographyRef.current) {
      flushRef.current = true;
      renderLatestValue();
      return;
    }
    if (wasHeld) renderLatestValue();
  }, []);

  const reveal = useCallback(<Result>(operation: () => Result): Result => {
    // The command invalidated its reads before it settled, so the render
    // this schedules sees them outstanding and keeps waiting for them.
    const settle = (): void => {
      pendingRevealsRef.current -= 1;
      awaitedReadsRef.current = "settling";
      renderLatestValue();
    };
    // Counted before the operation runs: a synchronous state update inside
    // it must already render revealed.
    pendingRevealsRef.current += 1;
    let result: Result;
    try {
      result = operation();
    } catch (error) {
      settle();
      throw error;
    }
    if (isPromiseLike(result)) {
      result.then(settle, settle);
    } else {
      settle();
    }
    return result;
  }, []);

  const onPointerOver = useCallback<PointerEventHandler<HTMLDivElement>>(
    (event) => {
      if (
        event.pointerType === "touch"
        || !closestHoverStableRow(event.target)
        || hoveringRowRef.current
      ) {
        return;
      }
      frozenValueRef.current = latestValueRef.current;
      hoveringRowRef.current = true;
    },
    [],
  );

  const onPointerOut = useCallback<PointerEventHandler<HTMLDivElement>>(
    (event) => {
      if (!hoveringRowRef.current || !closestHoverStableRow(event.target)) {
        return;
      }
      const nextRow = closestHoverStableRow(event.relatedTarget);
      if (nextRow && event.currentTarget.contains(nextRow)) {
        return;
      }
      softRelease();
    },
    [softRelease],
  );

  // Keyboard focus on a row holds the list as the pointer does. Only focus the
  // keyboard moved there: a click focuses the row too, and the list must
  // still settle once the pointer leaves.
  const onFocusCapture = useCallback<FocusEventHandler<HTMLDivElement>>((event) => {
    if (!choreographyRef.current || !closestHoverStableRow(event.target)) return;
    const target = event.target as Element;
    let keyboard: boolean;
    try {
      keyboard = target.matches(":focus-visible");
    } catch {
      // An engine without :focus-visible cannot tell; do not hold.
      keyboard = false;
    }
    if (!keyboard || focusHeldRef.current) return;
    focusHeldRef.current = true;
    focusContainerRef.current = event.currentTarget;
  }, []);

  const onBlurCapture = useCallback<FocusEventHandler<HTMLDivElement>>((event) => {
    if (!focusHeldRef.current) return;
    const nextRow = closestHoverStableRow(event.relatedTarget);
    if (nextRow && event.currentTarget.contains(nextRow)) return;
    focusHeldRef.current = false;
    if (!hoveringRowRef.current) {
      releasedRef.current = true;
      renderLatestValue();
    }
  }, []);

  const onClickCapture = useCallback<MouseEventHandler<HTMLDivElement>>(
    (event) => {
      if (closestHoverStableRelease(event.target)) {
        release();
      }
    },
    [release],
  );

  // Leaving the rows ends a wait for a read that may never arrive, such as
  // one that failed and left its page stale. Re-entry freezes again.
  const onPointerLeave = useCallback<PointerEventHandler<HTMLDivElement>>(() => {
    awaitedReadsRef.current = undefined;
    // The operator has moved on to something else with the pointer: a
    // keyboard focus resting on a row no longer holds the list either.
    if (focusHeldRef.current && choreographyRef.current) {
      focusHeldRef.current = false;
      if (!hoveringRowRef.current) {
        releasedRef.current = true;
        renderLatestValue();
      }
    }
    softRelease();
  }, [softRelease]);

  // Choreography: decide after each render, with the clock, whether the shown
  // structure may change. Render itself only reads the committed structure.
  useEffect(() => {
    const current = choreographyRef.current;
    if (!current) return;
    if (flushRef.current) {
      flushRef.current = false;
      clockRef.current = advanceListChoreographyClock(INITIAL_LIST_CHOREOGRAPHY_CLOCK, {
        now: current.now?.() ?? performance.now(), leavingKeys: [],
      });
      current.settle?.();
      return;
    }
    const now = current.now?.() ?? performance.now();
    const latest = latestValueRef.current;
    // A focused row can leave the DOM (a command removed it) without a blur.
    if (focusHeldRef.current) {
      const container = focusContainerRef.current;
      const active = typeof document === "undefined" ? null : document.activeElement;
      if (!container || !active || !container.contains(active) || !closestHoverStableRow(active)) {
        focusHeldRef.current = false;
        if (!hoveringRowRef.current) releasedRef.current = true;
      }
    }
    let wakeAt: number | undefined;
    // A decision due now is taken now: with zero delays a release settles in
    // this pass, and a departure that lifts at once commits in it too.
    for (let pass = 0; pass < 3; pass += 1) {
      const shown = shownValueRef.current;
      const leavingKeys = current.leavingKeys(shown, latest);
      const kept = keptListChoreographyKeys(leavingKeys, current.stickyKeys, clockRef.current);
      const target = kept.size > 0 ? current.withSticky(shown, latest, kept) : latest;
      const structureChanged = !current.sameStructure(shown, target);
      const endingDeparture = clockRef.current.departingUntil !== undefined;
      if (releasedRef.current) {
        releasedRef.current = false;
        clockRef.current = releaseListChoreographyClock(clockRef.current, now);
      }
      const decision = decideListChoreography({
        now,
        held: hoveringRowRef.current || focusHeldRef.current,
        structureChanged,
        leavingKeys,
        stickyKeys: current.stickyKeys,
        clock: clockRef.current,
        timing: current.timing,
      });
      clockRef.current = advanceListChoreographyClock(clockRef.current, {
        now,
        leavingKeys,
        decision,
        committedStructure: decision.kind === "commit" && structureChanged,
      });
      wakeAt = undefined;
      if (decision.kind === "commit") {
        if (structureChanged) {
          measuredRef.current ??= { before: current.measure?.() };
          shownValueRef.current = target;
          renderLatestValue();
        } else if (endingDeparture) {
          // The rows it sent off match again (or are open now): nothing
          // moves, but their hidden slots must show again.
          current.settle?.();
        }
        break;
      }
      if (decision.kind === "depart") {
        current.depart?.(decision.keys);
        wakeAt = decision.commitAt;
      } else {
        wakeAt = decision.wakeAt;
      }
      if (wakeAt === undefined || wakeAt > now) break;
    }
    if (wakeAt === undefined || wakeAt <= now) {
      if (timerRef.current) clearTimeout(timerRef.current.id);
      timerRef.current = undefined;
      return;
    }
    if (timerRef.current?.at === wakeAt) return;
    if (timerRef.current) clearTimeout(timerRef.current.id);
    timerRef.current = {
      at: wakeAt,
      id: setTimeout(() => {
        timerRef.current = undefined;
        renderLatestValue();
      }, Math.max(0, wakeAt - now)),
    };
  });

  // A structural commit just painted: slide rows from where they were.
  useLayoutEffect(() => {
    const measured = measuredRef.current;
    if (!measured) return;
    measuredRef.current = undefined;
    choreographyRef.current?.animateCommit?.(measured.before);
    choreographyRef.current?.settle?.();
  });

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current.id);
  }, []);

  if (choreography) {
    const latest = params.value;
    const held = hoveringRowRef.current || focusHeldRef.current;
    const shown = choreography.admitArrivals?.(shownValueRef.current, latest,
      held || clockRef.current.departingUntil !== undefined) ?? shownValueRef.current;
    shownValueRef.current = shown;
    const nextLeavingKeys = choreography.leavingKeys(shown, latest);
    const previousLeavingKeys = leavingKeysRef.current;
    const leavingKeys = nextLeavingKeys.length === previousLeavingKeys.length
      && nextLeavingKeys.every((key, index) => key === previousLeavingKeys[index])
      ? previousLeavingKeys
      : nextLeavingKeys;
    leavingKeysRef.current = leavingKeys;
    const keptSticky = new Set(leavingKeys.filter((key) => choreography.stickyKeys.has(key)));
    const target = keptSticky.size > 0 ? choreography.withSticky(shown, latest, keptSticky) : latest;
    let value: T;
    if (!held && isImmediateListChoreographyTiming(choreography.timing)) {
      // Nothing to wait for and nothing to animate: commit in this render.
      shownValueRef.current = target;
      value = target;
    } else if (choreography.sameStructure(shown, target)) {
      // Nothing structural to wait for: content stays live.
      shownValueRef.current = target;
      value = target;
    } else {
      value = params.hydrateFrozenValue?.(shown, latest) ?? shown;
    }
    return {
      leavingKeys,
      onBlurCapture,
      onFocusCapture,
      onClickCapture,
      onPointerCancel: softRelease,
      onPointerLeave,
      onPointerOut,
      onPointerOver,
      release,
      reveal,
      value,
    };
  }

  return {
    leavingKeys: NO_LEAVING_KEYS,
    onBlurCapture,
    onFocusCapture,
    onClickCapture,
    onPointerCancel: release,
    onPointerLeave,
    onPointerOut,
    onPointerOver,
    release,
    reveal,
    value: hoveringRowRef.current && !revealing
      ? params.hydrateFrozenValue?.(frozenValueRef.current, params.value)
        ?? frozenValueRef.current
      : params.value,
  };
}

const NO_LEAVING_KEYS: readonly string[] = [];

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | null | undefined)?.then === "function";
}
