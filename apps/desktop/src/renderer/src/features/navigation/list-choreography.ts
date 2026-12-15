/**
 * When a sidebar list may change shape. A list's rows, their order, and who
 * belongs to it (its structure) change only here; row content such as times,
 * chips and cookies stays live. See docs/thread-navigation-rules.md#list-choreography.
 *
 * - While the operator is on the list (pointer on a row, or keyboard focus in
 *   it) nothing structural changes, except that a departure already in flight
 *   finishes. A row that stops matching stays and is marked as leaving.
 * - A leaving row ships once it has shown its leaving mark for a beat and the
 *   list has been released for a moment. Its departure plays first; the list
 *   commits once the departure has lifted the row out of its slot.
 * - Any other structural change (re-sorts, arrivals) commits at most once per
 *   pace window, so a burst of updates reads as one move.
 * - Sticky rows (the open thread) never depart; they keep their place and
 *   their mark until they stop being sticky.
 *
 * Pure: the caller supplies the clock, keeps the bookkeeping, and runs the
 * side effects the decision names.
 */

export type ListChoreographyTiming = {
  /** Minimum time between two structural commits that are not departures. */
  paceMs: number;
  /** How long a leaving row shows its mark before it may ship. */
  beatMs: number;
  /** How long after a release before a departure may start. */
  graceMs: number;
  /** One departure's full animation. */
  departMs: number;
  /** The part of `departMs` before the list commits (the envelope has lifted). */
  liftMs: number;
  /** Delay between successive departures in one batch. */
  staggerMs: number;
};

export const LIST_CHOREOGRAPHY_TIMING: ListChoreographyTiming = {
  paceMs: 2_500,
  beatMs: 900,
  graceMs: 250,
  departMs: 2_800,
  liftMs: 1_180,
  staggerMs: 140,
};

/** Timing under Reduce Motion: no envelope, no slide; the beat still holds. */
export const REDUCED_LIST_CHOREOGRAPHY_TIMING: ListChoreographyTiming = {
  ...LIST_CHOREOGRAPHY_TIMING,
  departMs: 0,
  liftMs: 0,
  staggerMs: 0,
};

/** Every delay at zero: a release settles at once, as before choreography. */
export const IMMEDIATE_LIST_CHOREOGRAPHY_TIMING: ListChoreographyTiming = {
  paceMs: 0,
  beatMs: 0,
  graceMs: 0,
  departMs: 0,
  liftMs: 0,
  staggerMs: 0,
};

/** Every delay is zero: a structural change can commit in the render that sees it. */
export function isImmediateListChoreographyTiming(timing: ListChoreographyTiming): boolean {
  return timing.paceMs === 0 && timing.beatMs === 0 && timing.graceMs === 0 && timing.liftMs === 0;
}

let timingOverride: ListChoreographyTiming | undefined;

/**
 * Renderer tests run with `IMMEDIATE_LIST_CHOREOGRAPHY_TIMING` (set in the
 * test setup) unless they exercise choreography; production never sets it.
 */
export function setListChoreographyTimingOverride(timing: ListChoreographyTiming | undefined): void {
  timingOverride = timing;
}

export function listChoreographyTiming(motion: "full" | "calm" | "reduced"): ListChoreographyTiming {
  return timingOverride ?? (motion === "reduced" ? REDUCED_LIST_CHOREOGRAPHY_TIMING : LIST_CHOREOGRAPHY_TIMING);
}

export type ListChoreographyClock = {
  /** When the last structural commit happened. */
  lastCommitAt: number;
  /** When each leaving row was first seen leaving. */
  markedAt: ReadonlyMap<string, number>;
  /** When the operator last released the list. */
  releasedAt: number;
  /** A departure in flight: the list commits at this time. */
  departingUntil?: number;
};

export const INITIAL_LIST_CHOREOGRAPHY_CLOCK: ListChoreographyClock = {
  lastCommitAt: Number.NEGATIVE_INFINITY,
  markedAt: new Map(),
  releasedAt: Number.NEGATIVE_INFINITY,
};

export type ListChoreographyDecision =
  /** Show the latest structure now. */
  | { kind: "commit" }
  /** Keep the shown structure; evaluate again at `wakeAt` when one is given. */
  | { kind: "hold"; wakeAt?: number }
  /** Start these departures now, keep the shown structure, and commit at `commitAt`. */
  | { kind: "depart"; keys: string[]; commitAt: number };

export function decideListChoreography(input: {
  now: number;
  /** The operator is on the list. */
  held: boolean;
  /** The latest structure (with sticky rows kept) differs from the shown one. */
  structureChanged: boolean;
  /** Shown rows the latest structure no longer holds. */
  leavingKeys: readonly string[];
  /** Rows that never depart. */
  stickyKeys: ReadonlySet<string>;
  clock: ListChoreographyClock;
  timing: ListChoreographyTiming;
}): ListChoreographyDecision {
  const { now, clock, timing } = input;
  // A departure in flight finishes even if the operator comes back: its row
  // is already hidden, and holding would leave a blank slot under them.
  if (clock.departingUntil !== undefined) {
    return now < clock.departingUntil
      ? { kind: "hold", wakeAt: clock.departingUntil }
      : { kind: "commit" };
  }
  if (input.held) return { kind: "hold" };
  const departing = input.leavingKeys.filter((key) => !input.stickyKeys.has(key));
  if (departing.length > 0) {
    const lastMarked = Math.max(...departing.map((key) => clock.markedAt.get(key) ?? now));
    const due = Math.max(lastMarked + timing.beatMs, clock.releasedAt + timing.graceMs);
    if (now < due) return { kind: "hold", wakeAt: due };
    return {
      kind: "depart",
      keys: departing,
      commitAt: now + timing.liftMs + timing.staggerMs * (departing.length - 1),
    };
  }
  if (!input.structureChanged) return { kind: "commit" };
  const due = clock.lastCommitAt + timing.paceMs;
  return now < due ? { kind: "hold", wakeAt: due } : { kind: "commit" };
}

/** The operator released the list: stamp it before deciding, so the grace counts from now. */
export function releaseListChoreographyClock(clock: ListChoreographyClock, now: number): ListChoreographyClock {
  return { ...clock, releasedAt: now };
}

/**
 * Bookkeeping after a decision. `markedAt` follows the leaving set: a key is
 * stamped the first time it is seen leaving and forgotten when it matches
 * again (or once it has gone).
 */
export function advanceListChoreographyClock(
  clock: ListChoreographyClock,
  params: {
    now: number;
    leavingKeys: readonly string[];
    decision?: ListChoreographyDecision;
    /** The commit changed the structure (a content-only commit does not count). */
    committedStructure?: boolean;
  },
): ListChoreographyClock {
  const leaving = new Set(params.leavingKeys);
  let markedAt: Map<string, number> | undefined;
  for (const key of leaving) {
    if (clock.markedAt.has(key)) continue;
    markedAt ??= new Map(clock.markedAt);
    markedAt.set(key, params.now);
  }
  for (const key of clock.markedAt.keys()) {
    if (leaving.has(key)) continue;
    markedAt ??= new Map(clock.markedAt);
    markedAt.delete(key);
  }
  let next: ListChoreographyClock = markedAt ? { ...clock, markedAt } : clock;
  const decision = params.decision;
  if (decision?.kind === "depart") {
    next = { ...next, departingUntil: decision.commitAt };
  } else if (decision?.kind === "commit") {
    if (next.departingUntil !== undefined) {
      const { departingUntil: _done, ...rest } = next;
      next = rest;
    }
    if (params.committedStructure) next = { ...next, lastCommitAt: params.now };
  }
  return next;
}
