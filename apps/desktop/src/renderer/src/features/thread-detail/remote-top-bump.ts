/**
 * Pure state machine for intentional "bump the top edge twice" pagination on
 * bounded remote transcripts.
 *
 * A single upward flick into `scrollTop === 0` (including macOS trackpad
 * momentum events) arms the top-edge indicator without issuing a network read.
 * A second deliberate upward scroll after a short pause triggers loading the
 * earlier page, then resets back to idle so inertia never cascades across
 * multiple remote pages.
 */

export const REMOTE_TOP_BUMP_EDGE_PX = 2;
export const REMOTE_TOP_BUMP_GESTURE_GAP_MS = 180;
export const REMOTE_TOP_BUMP_ARM_WINDOW_MS = 2_500;
export const REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX = 8;
export const REMOTE_TOP_BUMP_SECOND_MIN_DELTA_PX = 4;

export type RemoteTopBumpPhase = "idle" | "bumping" | "armed" | "confirming";

export type RemoteTopBumpState = {
  phase: RemoteTopBumpPhase;
  accumulatedDelta: number;
  lastWheelAt: number;
};

export const INITIAL_REMOTE_TOP_BUMP_STATE: RemoteTopBumpState = {
  phase: "idle",
  accumulatedDelta: 0,
  lastWheelAt: 0,
};

export type RemoteTopBumpWheelInput = {
  deltaY: number;
  deltaX?: number;
  ctrlKey?: boolean;
  scrollTop: number;
  nestedCanScrollUp?: boolean;
  canLoadOlder: boolean;
  now: number;
};

export type RemoteTopBumpStepResult = {
  state: RemoteTopBumpState;
  armed: boolean;
  triggerLoadOlder: boolean;
};

export function isRemoteTopBumpArmed(state: RemoteTopBumpState): boolean {
  return state.phase === "armed" || state.phase === "confirming";
}

export function expireRemoteTopBump(
  state: RemoteTopBumpState,
  now: number,
): RemoteTopBumpState {
  if (state.phase === "idle") {
    return state;
  }
  if (now - state.lastWheelAt > REMOTE_TOP_BUMP_ARM_WINDOW_MS) {
    return INITIAL_REMOTE_TOP_BUMP_STATE;
  }
  return state;
}

export function stepRemoteTopBumpWheel(
  current: RemoteTopBumpState,
  input: RemoteTopBumpWheelInput,
): RemoteTopBumpStepResult {
  if (!input.canLoadOlder) {
    return {
      state: INITIAL_REMOTE_TOP_BUMP_STATE,
      armed: false,
      triggerLoadOlder: false,
    };
  }

  const state = expireRemoteTopBump(current, input.now);

  if (input.ctrlKey) {
    return {
      state,
      armed: isRemoteTopBumpArmed(state),
      triggerLoadOlder: false,
    };
  }

  const absX = Math.abs(input.deltaX ?? 0);
  const absY = Math.abs(input.deltaY);
  if (absX > absY) {
    return {
      state,
      armed: isRemoteTopBumpArmed(state),
      triggerLoadOlder: false,
    };
  }

  if (
    input.deltaY > 0
    || input.scrollTop > REMOTE_TOP_BUMP_EDGE_PX
    || input.nestedCanScrollUp
  ) {
    return {
      state: INITIAL_REMOTE_TOP_BUMP_STATE,
      armed: false,
      triggerLoadOlder: false,
    };
  }

  if (input.deltaY === 0) {
    return {
      state,
      armed: isRemoteTopBumpArmed(state),
      triggerLoadOlder: false,
    };
  }

  const upDelta = -input.deltaY;

  if (state.phase === "idle") {
    const nextPhase: RemoteTopBumpPhase = upDelta >= REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX
      ? "armed"
      : "bumping";
    const nextState: RemoteTopBumpState = {
      phase: nextPhase,
      accumulatedDelta: upDelta,
      lastWheelAt: input.now,
    };
    return {
      state: nextState,
      armed: nextPhase === "armed",
      triggerLoadOlder: false,
    };
  }

  const gap = input.now - state.lastWheelAt;

  if (state.phase === "bumping") {
    const accumulatedDelta = gap >= REMOTE_TOP_BUMP_GESTURE_GAP_MS
      ? upDelta
      : state.accumulatedDelta + upDelta;
    const nextPhase: RemoteTopBumpPhase = accumulatedDelta >= REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX
      ? "armed"
      : "bumping";
    const nextState: RemoteTopBumpState = {
      phase: nextPhase,
      accumulatedDelta,
      lastWheelAt: input.now,
    };
    return {
      state: nextState,
      armed: nextPhase === "armed",
      triggerLoadOlder: false,
    };
  }

  if (state.phase === "armed") {
    if (gap < REMOTE_TOP_BUMP_GESTURE_GAP_MS) {
      // Same continuous gesture or momentum tail — stay armed, never trigger.
      const nextState: RemoteTopBumpState = {
        phase: "armed",
        accumulatedDelta: state.accumulatedDelta + upDelta,
        lastWheelAt: input.now,
      };
      return {
        state: nextState,
        armed: true,
        triggerLoadOlder: false,
      };
    }

    if (upDelta >= REMOTE_TOP_BUMP_SECOND_MIN_DELTA_PX) {
      return {
        state: INITIAL_REMOTE_TOP_BUMP_STATE,
        armed: false,
        triggerLoadOlder: true,
      };
    }

    const nextState: RemoteTopBumpState = {
      phase: "confirming",
      accumulatedDelta: upDelta,
      lastWheelAt: input.now,
    };
    return {
      state: nextState,
      armed: true,
      triggerLoadOlder: false,
    };
  }

  // state.phase === "confirming"
  const secondDelta = gap >= REMOTE_TOP_BUMP_GESTURE_GAP_MS
    ? upDelta
    : state.accumulatedDelta + upDelta;
  if (secondDelta >= REMOTE_TOP_BUMP_SECOND_MIN_DELTA_PX) {
    return {
      state: INITIAL_REMOTE_TOP_BUMP_STATE,
      armed: false,
      triggerLoadOlder: true,
    };
  }
  const nextState: RemoteTopBumpState = {
    phase: "confirming",
    accumulatedDelta: secondDelta,
    lastWheelAt: input.now,
  };
  return {
    state: nextState,
    armed: true,
    triggerLoadOlder: false,
  };
}

/**
 * Returns true if any scrollable element strictly inside `boundary` covering
 * `target` still has room to scroll upward, so wheeling inside a code block or
 * diff does not arm/trigger top-edge remote pagination.
 */
export function canNestedAncestorScrollUp(
  target: EventTarget | null,
  boundary: HTMLElement,
): boolean {
  let current: Element | null = target instanceof Element ? target : null;
  while (current && current !== boundary) {
    if (current instanceof HTMLElement && current.scrollTop > 0 && current.scrollHeight > current.clientHeight) {
      const overflowY = getComputedStyle(current).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}
