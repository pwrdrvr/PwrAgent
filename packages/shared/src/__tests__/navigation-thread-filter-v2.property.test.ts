import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  NavigationGitFilterKind,
  NavigationThreadFilter,
} from "../contracts/navigation";
import type { ThreadGitWorkingState } from "../contracts/normalized-app-server";
import {
  addNavigationThreadGitCounts,
  cycleNavigationThreadFilterGit,
  cycleNavigationThreadFilterState,
  NAVIGATION_DIRECTORY_STATE_KINDS,
  navigationThreadGitKinds,
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
  wireNavigationThreadFilter,
  type NavigationDirectoryStateKind,
} from "../navigation-thread-filter";
import { NAVIGATION_GIT_FILTER_KINDS } from "../contracts/navigation";

type SyntheticThread = {
  threadStatus: "active" | "idle";
  inbox: { inInbox: boolean };
  hasOpenQuestion?: boolean;
  queueHeld?: true;
  dependencyWaiting?: true;
  gitWorkingState?: ThreadGitWorkingState;
  reactions?: string[];
};

const TRI_STATES = ["neutral", "include", "exclude"] as const;

function oraclePasses(thread: SyntheticThread, filter: NavigationThreadFilter | undefined): boolean {
  if (!filter) return true;
  const active = thread.threadStatus === "active";
  // To review is the Attention rule: an idle thread that is unread or that
  // holds work only the operator can release (a held queue).
  const review = !active && (thread.inbox.inInbox || thread.queueHeld === true);
  const carriedStates = new Set<string>();
  if (active) carriedStates.add("active");
  if (review) carriedStates.add("review");
  if (thread.hasOpenQuestion) carriedStates.add("question");
  if (thread.queueHeld) carriedStates.add("held");
  if (thread.dependencyWaiting) carriedStates.add("waiting");

  const stateIncludes = new Set<string>([
    ...(filter.state ? [filter.state] : []),
    ...(filter.states?.include ?? []),
  ]);
  const stateExcludes = new Set<string>(filter.states?.exclude ?? []);
  for (const ex of stateExcludes) stateIncludes.delete(ex);
  for (const ex of stateExcludes) {
    if (carriedStates.has(ex)) return false;
  }
  if (stateIncludes.size > 0 && ![...stateIncludes].some((k) => carriedStates.has(k))) {
    return false;
  }

  const gitIncludes = new Set<string>(filter.git?.include ?? []);
  const gitExcludes = new Set<string>(filter.git?.exclude ?? []);
  for (const ex of gitExcludes) gitIncludes.delete(ex);
  if (gitIncludes.size > 0 || gitExcludes.size > 0) {
    if (!thread.gitWorkingState) {
      if (gitIncludes.size > 0) return false;
    } else {
      const carriedGit = new Set<string>();
      if (thread.gitWorkingState.dirtyFiles > 0 || thread.gitWorkingState.untrackedFiles > 0) {
        carriedGit.add("uncommitted");
      }
      if (thread.gitWorkingState.unpushedCommits > 0) {
        carriedGit.add("unpushed");
      }
      for (const ex of gitExcludes) {
        if (carriedGit.has(ex)) return false;
      }
      if (gitIncludes.size > 0 && ![...gitIncludes].some((k) => carriedGit.has(k))) {
        return false;
      }
    }
  }

  const rxIncludes = new Set<string>(filter.reactions?.include ?? []);
  const rxExcludes = new Set<string>(filter.reactions?.exclude ?? []);
  for (const ex of rxExcludes) rxIncludes.delete(ex);
  const carriedRx = new Set<string>(thread.reactions ?? []);
  for (const ex of rxExcludes) {
    if (carriedRx.has(ex)) return false;
  }
  if (rxIncludes.size > 0 && ![...rxIncludes].some((k) => carriedRx.has(k))) {
    return false;
  }
  return true;
}

describe("navigation-thread-filter v2", () => {
  it("supports the operator examples: In progress + To review, Working tree AND, and unknown Git status", () => {
    const runningClean: SyntheticThread = {
      threadStatus: "active",
      inbox: { inInbox: false },
      gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0 },
    };
    const unreadUnpushed: SyntheticThread = {
      threadStatus: "idle",
      inbox: { inInbox: true },
      gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 2 },
    };
    const idleDirty: SyntheticThread = {
      threadStatus: "idle",
      inbox: { inInbox: false },
      gitWorkingState: { dirtyFiles: 3, dirtyAdditions: 10, dirtyDeletions: 1, untrackedFiles: 0, unpushedCommits: 0 },
    };
    const unknownGit: SyntheticThread = {
      threadStatus: "idle",
      inbox: { inInbox: true },
    };

    // In progress OR To review
    let filter: NavigationThreadFilter | undefined;
    filter = cycleNavigationThreadFilterState(filter, "active");
    filter = cycleNavigationThreadFilterState(filter, "review");
    expect(passesNavigationThreadFilter(runningClean, filter)).toBe(true);
    expect(passesNavigationThreadFilter(unreadUnpushed, filter)).toBe(true);
    expect(passesNavigationThreadFilter(idleDirty, filter)).toBe(false);

    // (In progress OR To review) AND Unpushed
    const withUnpushed = cycleNavigationThreadFilterGit(filter, "unpushed");
    expect(passesNavigationThreadFilter(runningClean, withUnpushed)).toBe(false);
    expect(passesNavigationThreadFilter(unreadUnpushed, withUnpushed)).toBe(true);
    expect(passesNavigationThreadFilter(unknownGit, withUnpushed)).toBe(false);

    // Exclude unpushed: unknown Git status passes (not hidden without evidence)
    const excludeUnpushed = cycleNavigationThreadFilterGit(withUnpushed, "unpushed");
    expect(excludeUnpushed?.git).toEqual({ exclude: ["unpushed"] });
    expect(passesNavigationThreadFilter(unreadUnpushed, excludeUnpushed)).toBe(false);
    expect(passesNavigationThreadFilter(runningClean, excludeUnpushed)).toBe(true);
    expect(passesNavigationThreadFilter(unknownGit, excludeUnpushed)).toBe(true);

    // 3rd click returns unpushed to neutral
    const backToNeutral = cycleNavigationThreadFilterGit(excludeUnpushed, "unpushed");
    expect(backToNeutral?.git).toBeUndefined();
    expect(backToNeutral?.states).toEqual({ include: ["active", "review"] });
  });

  it("folds legacy v1 state into states.include and downgrades accurately for v1 owners", () => {
    const normalized = normalizeNavigationThreadFilter({ state: "review" });
    expect(normalized).toEqual({ states: { include: ["review"] } });

    // Single state include -> v1 owner handles it authoritatively
    expect(wireNavigationThreadFilter(normalized, false)).toEqual({
      threadFilter: { state: "review" },
      viewerFilters: false,
    });

    // Multi-state include -> v1 owner gets no state, viewer filters locally
    const multi = normalizeNavigationThreadFilter({ states: { include: ["active", "review"] }, reactions: { include: ["🚀"] } });
    expect(wireNavigationThreadFilter(multi, false)).toEqual({
      threadFilter: { reactions: { include: ["🚀"] } },
      viewerFilters: true,
    });

    // Git filter -> v1 owner gets no git/state, viewer filters locally; v2 owner gets full filter
    const withGit = normalizeNavigationThreadFilter({ states: { include: ["active"] }, git: { include: ["unpushed"] } });
    expect(wireNavigationThreadFilter(withGit, false)).toEqual({
      threadFilter: undefined,
      viewerFilters: true,
    });
    expect(wireNavigationThreadFilter(withGit, true)).toEqual({
      threadFilter: withGit,
      viewerFilters: false,
    });
  });

  it("counts uncommitted, unpushed, and unknown working-tree states accurately", () => {
    const counts = { uncommitted: 0, unpushed: 0, unknown: 0 };
    addNavigationThreadGitCounts(counts, undefined);
    addNavigationThreadGitCounts(counts, null);
    addNavigationThreadGitCounts(counts, {
      dirtyFiles: 2, dirtyAdditions: 5, dirtyDeletions: 1, untrackedFiles: 0, unpushedCommits: 1,
    });
    addNavigationThreadGitCounts(counts, {
      dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 1, unpushedCommits: 0,
    });
    addNavigationThreadGitCounts(counts, {
      dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
    });
    expect(counts).toEqual({ uncommitted: 2, unpushed: 1, unknown: 2 });
    expect(navigationThreadGitKinds(undefined)).toBeUndefined();
  });

  it("counts a read, held thread as To review, so excluding To review hides it", () => {
    // Shrunk counterexample: the oracle once read To review as unread only.
    const heldRead: SyntheticThread = {
      threadStatus: "idle", inbox: { inInbox: false }, hasOpenQuestion: false, queueHeld: true,
      dependencyWaiting: undefined, reactions: [],
      gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0 },
    };
    const excludeReview: NavigationThreadFilter = { states: { include: [], exclude: ["review"] } };
    expect(passesNavigationThreadFilter(heldRead, excludeReview)).toBe(false);
    expect(oraclePasses(heldRead, excludeReview)).toBe(false);
  });

  it("matches the independent oracle across generated threads and tri-state filters", () => {
    const subsetStates = ["active", "review", "question", "held", "waiting"] as const satisfies readonly NavigationDirectoryStateKind[];
    const triArb = <K extends string>(keys: readonly K[]) =>
      fc.tuple(...keys.map(() => fc.constantFrom(...TRI_STATES))).map((modes) => {
        const include: K[] = [];
        const exclude: K[] = [];
        keys.forEach((k, i) => {
          if (modes[i] === "include") include.push(k);
          else if (modes[i] === "exclude") exclude.push(k);
        });
        return { include, exclude };
      });

    const threadArb: fc.Arbitrary<SyntheticThread> = fc.record({
      threadStatus: fc.constantFrom("active" as const, "idle" as const),
      inbox: fc.record({ inInbox: fc.boolean() }),
      hasOpenQuestion: fc.boolean(),
      queueHeld: fc.option(fc.constant(true as const), { nil: undefined }),
      dependencyWaiting: fc.option(fc.constant(true as const), { nil: undefined }),
      gitWorkingState: fc.option(
        fc.record({
          dirtyFiles: fc.integer({ min: 0, max: 3 }),
          dirtyAdditions: fc.constant(0),
          dirtyDeletions: fc.constant(0),
          untrackedFiles: fc.integer({ min: 0, max: 2 }),
          unpushedCommits: fc.integer({ min: 0, max: 3 }),
        }),
        { nil: undefined },
      ),
      reactions: fc.subarray(["🚀", "👀"]),
    });

    const filterArb: fc.Arbitrary<NavigationThreadFilter> = fc.record({
      states: triArb(subsetStates),
      git: triArb(NAVIGATION_GIT_FILTER_KINDS),
      reactions: triArb(["🚀", "👀"] as const),
    });

    fc.assert(
      fc.property(threadArb, filterArb, (thread, rawFilter) => {
        const normalized = normalizeNavigationThreadFilter(rawFilter);
        expect(passesNavigationThreadFilter(thread, normalized)).toBe(oraclePasses(thread, rawFilter));
        expect(passesNavigationThreadFilter(thread, rawFilter)).toBe(oraclePasses(thread, rawFilter));
      }),
      { numRuns: 100 },
    );

    // Every canonical state kind is recognized.
    for (const kind of NAVIGATION_DIRECTORY_STATE_KINDS) {
      const cycled = cycleNavigationThreadFilterState(undefined, kind);
      expect(cycled?.states?.include).toEqual([kind]);
    }
    for (const gitKind of NAVIGATION_GIT_FILTER_KINDS as readonly NavigationGitFilterKind[]) {
      const cycled = cycleNavigationThreadFilterGit(undefined, gitKind);
      expect(cycled?.git?.include).toEqual([gitKind]);
    }
  });
});
