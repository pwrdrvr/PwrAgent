import { createContext, useContext, useEffect, useState } from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadPrAutoFixState, ThreadPrCiWatchMark } from "@pwragent/shared/contracts/thread-pr-watches";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type {
  ThreadPullRequestWatchEvent,
  ThreadPullRequestWatchSummary,
} from "@pwragent/shared/contracts/thread-tools";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  pullRequestMatchesRepositoryKey,
} from "@pwragent/shared/contracts/navigation";
import { THREAD_PR_WATCH_CONTROL_CAPABILITY } from "@pwragent/shared/contracts/thread-pr-watches";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { resolveLifecycleState } from "../pr-status/pr-chip-state";
import {
  readThreadDependencyIndicator,
  ThreadDependencyIndicatorsContext,
} from "../thread-dependencies/useThreadDependencyIndicators";
import { mergeBuildWaitForPr } from "./merge-build-watches";

/**
 * What one PR chip says about the watches that wake its thread. Only a CI
 * watch draws the eye: a merge/close watch is near-permanent, and Auto-fix is
 * a thread setting the composer already shows. The hover card lists all three.
 */
export type PrChipWatch = {
  ci?: {
    /** The re-run's attempt this watch waits for, when PwrAgent requested it. */
    runAttempt?: number;
    createdAt: number;
    notifyOn: readonly ThreadPullRequestWatchEvent[];
  };
  terminal?: { createdAt: number };
  /**
   * The thread's active merge build watch on this PR: a Continue After
   * `merge_build` wait, with its latest build check.
   */
  mergeBuild?: ThreadDependency;
  /** Auto-fix starts a repair turn on this thread when the PR fails CI. */
  autoFix?: boolean;
  /**
   * Auto-fix is on for the thread, but main will not wake it for this PR:
   * the repair budget is paused, another thread owns this PR's repairs, the
   * project's Factory policy holds them, or the operator switched it off for
   * this PR here.
   */
  autoFixBlocked?: PrAutoFixBlock;
};

export type PrAutoFixBlock =
  | { reason: "paused" }
  | { reason: "handled_by_other_thread"; threadTitle?: string }
  | { reason: "switched_off" }
  /** This thread owns the repairs, but the project's Factory policy starts none. */
  | { reason: "held"; detail: string }
  /** The project's Forge Automation leaves the PR to its maintainers. */
  | { reason: "hands_off"; detail: string };

/**
 * One thread's active PR watches. A peer's row carries only its owner's CI
 * watch marks, so its `watches` is empty and `byPrKey` holds CI watches only.
 */
export type ThreadPrWatches = {
  /** Oldest first. */
  watches: readonly ThreadPullRequestWatchSummary[];
  /** Keyed by `buildPullRequestStatusKey`, the key every watch carries. */
  byPrKey: ReadonlyMap<string, PrChipWatch>;
  /**
   * What Auto-fix does for each of the thread's PRs, by PR key, as main
   * projects it. Absent when main sent no projection.
   */
  autoFixByPrKey?: ReadonlyMap<string, ThreadPrAutoFixState>;
  /** The thread's own active merge build waits, from Continue After. */
  mergeBuildWaits?: readonly ThreadDependency[];
};

export type ThreadPrWatchIndicatorsValue = {
  byThreadKey: ReadonlyMap<string, ThreadPrWatches>;
  /**
   * False when this instance's Git settings stop Auto-fix: background PR
   * polling or Auto-fix PR is off. Absent where this window cannot tell.
   */
  autoFixAvailable?: boolean;
  /**
   * Stops one watch, on the owner of `thread` when it is a peer's. Absent
   * where this window cannot stop watches. Check `canManageThreadPrWatches`
   * before offering it on a thread.
   */
  stop?: (
    watch: PrWatchStopTarget,
    thread?: Pick<NavigationThreadSummary, "federation">,
  ) => Promise<void>;
  /**
   * Arms a success and failure watch on one of the thread's PRs, as the
   * agent tool would, without a turn. Absent where this window cannot.
   */
  watchCi?: (thread: NavigationThreadSummary, pr: PrSummary) => Promise<void>;
  /**
   * Drafts a request for the agent to watch CI on a PR into that thread's
   * composer. It never sends. Absent where no composer can take it.
   */
  askAgentToWatchCi?: (thread: NavigationThreadSummary, pr: PrSummary) => void;
  /**
   * Watches a PR's merge build on the thread, waking it on pass or fail.
   * Absent where this window cannot change Continue After.
   */
  watchMergeBuild?: (thread: NavigationThreadSummary, pr: PrSummary) => Promise<void>;
  /** Stops one merge build watch, which also opts its PR out of the automatic one. */
  stopMergeBuild?: (thread: NavigationThreadSummary, wait: ThreadDependency) => Promise<void>;
};

/** What Stop needs to name one watch on its owner. */
export type PrWatchStopTarget = Pick<ThreadPullRequestWatchSummary, "backend" | "threadId" | "watchId">;

export const ThreadPrWatchIndicatorsContext = createContext<ThreadPrWatchIndicatorsValue | undefined>(undefined);

const EMPTY: ReadonlyMap<string, ThreadPrWatches> = new Map();
// A poll can end, move or clear several watches at once; a burst becomes one
// list request.
const REFRESH_DEBOUNCE_MS = 150;

export function useThreadPrWatchIndicatorsContext(): ThreadPrWatchIndicatorsValue | undefined {
  return useContext(ThreadPrWatchIndicatorsContext);
}

/**
 * The thread's primary repository key when Auto-fix can repair its PRs, else
 * undefined. Main repairs only PRs on that repository, and only while the
 * thread opted in and Git settings let Auto-fix run. A peer's thread runs
 * under the peer's settings, which this window cannot read.
 */
export function resolveThreadAutoFixRepository(
  thread: Pick<NavigationThreadSummary, "prAutoDispatchEnabled" | "primaryGitRepository" | "federation">,
  autoFixAvailable: boolean | undefined,
): string | undefined {
  if (thread.prAutoDispatchEnabled !== true) return undefined;
  if (!thread.federation && autoFixAvailable === false) return undefined;
  return thread.primaryGitRepository;
}

export function useThreadAutoFixRepository(
  thread: Pick<NavigationThreadSummary, "prAutoDispatchEnabled" | "primaryGitRepository" | "federation"> | undefined,
): string | undefined {
  const context = useContext(ThreadPrWatchIndicatorsContext);
  return thread && resolveThreadAutoFixRepository(thread, context?.autoFixAvailable);
}

/**
 * A thread's watches: this instance's list for a local thread, the owner's
 * CI watch marks for a peer's. An owner that predates the marks sends none.
 */
export function useThreadPrWatches(
  thread: Pick<NavigationThreadSummary, "id" | "source" | "federation" | "prCiWatches"> | undefined,
): ThreadPrWatches | undefined {
  const context = useContext(ThreadPrWatchIndicatorsContext);
  // Merge build watches are Continue After waits, listed with the others.
  const dependencies = useContext(ThreadDependencyIndicatorsContext);
  if (!context || !thread) return undefined;
  const watches = thread.federation
    ? summarizePeerPrCiWatches(thread.prCiWatches)
    : context.byThreadKey.get(buildThreadIdentityKey(thread.source, thread.id));
  return withMergeBuildWaits(watches, readThreadDependencyIndicator(dependencies, thread)?.mergeBuildWaits);
}

const EMPTY_THREAD_WATCHES: ThreadPrWatches = { watches: [], byPrKey: new Map() };
const withMergeBuildWaitsCache = new WeakMap<ThreadPrWatches, WeakMap<readonly ThreadDependency[], ThreadPrWatches>>();

/**
 * A thread's watches with its merge build waits. One object per pair, so an
 * unchanged thread keeps its chips' props.
 */
export function withMergeBuildWaits(
  watches: ThreadPrWatches | undefined,
  waits: readonly ThreadDependency[] | undefined,
): ThreadPrWatches | undefined {
  if (!waits?.length) return watches;
  const base = watches ?? EMPTY_THREAD_WATCHES;
  let byWaits = withMergeBuildWaitsCache.get(base);
  if (!byWaits) {
    byWaits = new WeakMap();
    withMergeBuildWaitsCache.set(base, byWaits);
  }
  let combined = byWaits.get(waits);
  if (!combined) {
    combined = { ...base, mergeBuildWaits: waits };
    byWaits.set(waits, combined);
  }
  return combined;
}

const peerWatchesCache = new WeakMap<readonly ThreadPrCiWatchMark[], ThreadPrWatches>();

/**
 * A peer row's CI watch marks as a chip reads them. One object per marks
 * array, so a row that kept its marks keeps its chip's props.
 */
export function summarizePeerPrCiWatches(
  marks: readonly ThreadPrCiWatchMark[] | undefined,
): ThreadPrWatches | undefined {
  if (!marks?.length) return undefined;
  const cached = peerWatchesCache.get(marks);
  if (cached) return cached;
  const byPrKey = new Map<string, PrChipWatch>();
  for (const mark of [...marks].sort((left, right) => left.createdAt - right.createdAt)) {
    byPrKey.set(mark.prKey, {
      ci: {
        ...(mark.runAttempt !== undefined ? { runAttempt: mark.runAttempt } : {}),
        createdAt: mark.createdAt,
        notifyOn: mark.notifyOn,
      },
    });
  }
  const summary: ThreadPrWatches = { watches: NO_WATCH_SUMMARIES, byPrKey };
  peerWatchesCache.set(marks, summary);
  return summary;
}

const NO_WATCH_SUMMARIES: readonly ThreadPullRequestWatchSummary[] = [];

/**
 * Whether this window can stop and arm the thread's watches. A local thread
 * needs a local window. A peer's owner must accept the request, which it
 * says by advertising the control capability and granting turn control.
 * An older owner's watches stay read-only.
 */
export function canManageThreadPrWatches(
  context: Pick<ThreadPrWatchIndicatorsValue, "stop"> | undefined,
  thread: Pick<NavigationThreadSummary, "federation">,
): boolean {
  if (!context?.stop) return false;
  if (!thread.federation) return !readRendererFederationTarget();
  const capabilities = thread.federation.capabilities ?? [];
  return capabilities.includes(THREAD_PR_WATCH_CONTROL_CAPABILITY)
    && capabilities.includes("turn_control");
}

/**
 * Lists this instance's active PR watches and refreshes on every
 * `thread/prWatches/updated` event. A failed refresh keeps the last list: a
 * chip losing its eye would read as the watch having ended.
 */
export function useThreadPrWatchIndicators(desktopApi?: DesktopApi): ReadonlyMap<string, ThreadPrWatches> {
  const [indicators, setIndicators] = useState(EMPTY);
  useEffect(() => {
    if (!desktopApi?.manageThreadPrWatches || readRendererFederationTarget()?.scope === "remote") {
      setIndicators(EMPTY);
      return;
    }
    let disposed = false;
    let latest = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const sequence = ++latest;
      try {
        const response = await desktopApi.manageThreadPrWatches!({ action: "active" });
        if (disposed || sequence !== latest || !response.ok) return;
        const next = summarizeThreadPrWatches(response.active ?? [], response.autoFix);
        // Rows read this through context; an unchanged thread keeps its entry,
        // and an unchanged list keeps its identity, so no chip re-renders.
        setIndicators((current) => reuseUnchanged(current, next));
      } catch {
        // Keep the last list; the next update event retries.
      }
    };
    void refresh();
    const unsubscribe = desktopApi.onAgentEvent?.((event) => {
      if (event.federationTarget?.scope === "remote" || event.notification.method !== "thread/prWatches/updated") return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), REFRESH_DEBOUNCE_MS);
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [desktopApi]);
  return indicators;
}

export function isCiWatch(watch: ThreadPullRequestWatchSummary): boolean {
  return (watch.kind ?? "checks") === "checks";
}

/** The attempt a CI watch waits for. Rows from before `runAttempt` carry it on the baseline. */
export function readWatchRunAttempt(watch: ThreadPullRequestWatchSummary): number | undefined {
  return watch.runAttempt ?? watch.baseline?.runAttempt;
}

/**
 * `autoFix` is main's Auto-fix projection, absent from an owner that predates
 * it. A thread with Auto-fix states and no watch still gets an entry.
 */
export function summarizeThreadPrWatches(
  watches: readonly ThreadPullRequestWatchSummary[],
  autoFix?: readonly ThreadPrAutoFixState[],
): ReadonlyMap<string, ThreadPrWatches> {
  const byThread = new Map<string, ThreadPullRequestWatchSummary[]>();
  for (const watch of watches) {
    const key = buildThreadIdentityKey(watch.backend, watch.threadId);
    const items = byThread.get(key);
    if (items) items.push(watch);
    else byThread.set(key, [watch]);
  }
  const autoFixByThread = new Map<string, Map<string, ThreadPrAutoFixState>>();
  for (const state of autoFix ?? []) {
    const key = buildThreadIdentityKey(state.backend, state.threadId);
    if (!byThread.has(key)) byThread.set(key, []);
    const states = autoFixByThread.get(key) ?? new Map<string, ThreadPrAutoFixState>();
    states.set(state.prKey, state);
    autoFixByThread.set(key, states);
  }
  const summaries = new Map<string, ThreadPrWatches>();
  for (const [key, items] of byThread) {
    items.sort((left, right) => left.createdAt - right.createdAt);
    const byPrKey = new Map<string, PrChipWatch>();
    for (const watch of items) {
      const current = byPrKey.get(watch.prKey) ?? {};
      const runAttempt = readWatchRunAttempt(watch);
      byPrKey.set(watch.prKey, isCiWatch(watch)
        ? {
            ...current,
            ci: {
              ...(runAttempt !== undefined ? { runAttempt } : {}),
              createdAt: watch.createdAt,
              notifyOn: watch.notifyOn,
            },
          }
        : { ...current, terminal: { createdAt: watch.createdAt } });
    }
    summaries.set(key, {
      watches: items,
      byPrKey,
      ...(autoFix ? { autoFixByPrKey: autoFixByThread.get(key) ?? NO_AUTO_FIX_STATES } : {}),
    });
  }
  return summaries;
}

const NO_AUTO_FIX_STATES: ReadonlyMap<string, ThreadPrAutoFixState> = new Map();

const AUTO_FIX_ONLY: PrChipWatch = { autoFix: true };
const NO_CHIP_WATCH: PrChipWatch = {};
const SWITCHED_OFF: PrAutoFixBlock = { reason: "switched_off" };
const withSwitchedOffCache = new WeakMap<PrChipWatch, PrChipWatch>();
// One object per watch entry, so a chip keeps its props across row renders.
const withAutoFixCache = new WeakMap<PrChipWatch, PrChipWatch>();
// Keyed by main's Auto-fix state object, which keeps its identity while the
// thread's entry is unchanged, then by the watch entry.
const withBlockedAutoFixCache = new WeakMap<ThreadPrAutoFixState, WeakMap<PrChipWatch, PrChipWatch>>();

/**
 * The chip's `watch` prop. Identity is stable for unchanged data, so the
 * memoized chip bails out when only its row re-rendered.
 * `autoFixRepository` comes from `resolveThreadAutoFixRepository`.
 * Transcript links provide the attachment separately because the status cache
 * has the current lifecycle but does not own the thread's attachment metadata.
 */
export function resolvePrChipWatch(
  watches: ThreadPrWatches | undefined,
  pr: PrSummary,
  autoFixRepository: string | undefined,
  attachment: PrSummary = pr,
): PrChipWatch | undefined {
  const chip = resolveCiChipWatch(watches, pr, autoFixRepository, attachment);
  const mergeBuild = mergeBuildWaitForPr(watches?.mergeBuildWaits, pr);
  if (!mergeBuild) return chip;
  const key = chip ?? NO_CHIP_WATCH;
  let byWait = withMergeBuildCache.get(key);
  if (!byWait) {
    byWait = new WeakMap();
    withMergeBuildCache.set(key, byWait);
  }
  let combined = byWait.get(mergeBuild);
  if (!combined) {
    combined = { ...chip, mergeBuild };
    byWait.set(mergeBuild, combined);
  }
  return combined;
}

const withMergeBuildCache = new WeakMap<PrChipWatch, WeakMap<ThreadDependency, PrChipWatch>>();

function resolveCiChipWatch(
  watches: ThreadPrWatches | undefined,
  pr: PrSummary,
  autoFixRepository: string | undefined,
  attachment: PrSummary,
): PrChipWatch | undefined {
  const prKey = buildPullRequestStatusKey(pr);
  const base = watches?.byPrKey.get(prKey);
  // Auto-fix repairs open PRs on the primary workspace's repository only; it
  // means nothing on a merged card or a linked directory's PR.
  if (
    resolveLifecycleState(pr) !== "open"
    || !pullRequestMatchesRepositoryKey(attachment, autoFixRepository)
  ) return base;
  // Switched off for this PR here: the thread is no candidate, so main sends
  // no state for it, and no entry would otherwise read as active.
  if (attachment.autoFixOff === true) {
    const key = base ?? NO_CHIP_WATCH;
    let switchedOff = withSwitchedOffCache.get(key);
    if (!switchedOff) {
      switchedOff = { ...base, autoFixBlocked: SWITCHED_OFF };
      withSwitchedOffCache.set(key, switchedOff);
    }
    return switchedOff;
  }
  // Main says when it will not repair here. No entry yet reads as active:
  // the candidate list catches up on main's next refresh.
  const autoFixState = watches?.autoFixByPrKey?.get(prKey);
  if (autoFixState && (autoFixState.state !== "active" || autoFixState.hold)) {
    return withBlockedAutoFix(base, autoFixState);
  }
  if (!base) return AUTO_FIX_ONLY;
  let combined = withAutoFixCache.get(base);
  if (!combined) {
    combined = { ...base, autoFix: true };
    withAutoFixCache.set(base, combined);
  }
  return combined;
}

function withBlockedAutoFix(
  base: PrChipWatch | undefined,
  state: ThreadPrAutoFixState,
): PrChipWatch {
  let byBase = withBlockedAutoFixCache.get(state);
  if (!byBase) {
    byBase = new WeakMap();
    withBlockedAutoFixCache.set(state, byBase);
  }
  const key = base ?? NO_CHIP_WATCH;
  let combined = byBase.get(key);
  if (!combined) {
    const title = state.handledBy?.title?.trim();
    combined = {
      ...base,
      autoFixBlocked: state.state === "paused"
        ? { reason: "paused" }
        : state.state === "active"
        ? { reason: "held", detail: state.hold ?? "" }
        : { reason: "handled_by_other_thread", ...(title ? { threadTitle: title } : {}) },
    };
    byBase.set(key, combined);
  }
  return combined;
}

/**
 * Whether Watch CI can arm a watch on this PR: an open PR on the thread's
 * primary repository, which is the only kind main watches.
 */
export function canWatchPrCi(
  thread: Pick<NavigationThreadSummary, "primaryGitRepository">,
  pr: PrSummary,
): boolean {
  return resolveLifecycleState(pr) === "open"
    && pullRequestMatchesRepositoryKey(pr, thread.primaryGitRepository);
}

/** The composer text "Ask Agent to Watch CI" drafts. */
export function buildWatchCiRequestText(pr: Pick<PrSummary, "number">): string {
  return `Watch CI on #${pr.number} and wake this thread when it finishes, pass or fail.`;
}

function reuseUnchanged(
  current: ReadonlyMap<string, ThreadPrWatches>,
  next: ReadonlyMap<string, ThreadPrWatches>,
): ReadonlyMap<string, ThreadPrWatches> {
  let changed = current.size !== next.size;
  const merged = new Map<string, ThreadPrWatches>();
  for (const [key, entry] of next) {
    const previous = current.get(key);
    if (
      previous
      && sameWatches(previous.watches, entry.watches)
      && sameAutoFixStates(previous.autoFixByPrKey, entry.autoFixByPrKey)
    ) {
      merged.set(key, previous);
    } else {
      merged.set(key, entry);
      changed = true;
    }
  }
  return changed ? merged : current;
}

function sameWatches(
  left: readonly ThreadPullRequestWatchSummary[],
  right: readonly ThreadPullRequestWatchSummary[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((watch, index) => {
    const other = right[index]!;
    return watch.watchId === other.watchId
      && watch.headSha === other.headSha
      && watch.createdAt === other.createdAt
      && watch.notifyOn.join(",") === other.notifyOn.join(",")
      && watch.baseline?.outcome === other.baseline?.outcome
      && watch.baseline?.runAttempt === other.baseline?.runAttempt
      && watch.runAttempt === other.runAttempt
      && watch.baseline?.failedCheckUrl === other.baseline?.failedCheckUrl
      && watch.prTitle === other.prTitle;
  });
}

function sameAutoFixStates(
  left: ReadonlyMap<string, ThreadPrAutoFixState> | undefined,
  right: ReadonlyMap<string, ThreadPrAutoFixState> | undefined,
): boolean {
  if (!left || !right) return left === right;
  if (left.size !== right.size) return false;
  for (const [prKey, state] of left) {
    const other = right.get(prKey);
    if (
      !other
      || state.state !== other.state
      || state.hold !== other.hold
      || state.handledBy?.backend !== other.handledBy?.backend
      || state.handledBy?.threadId !== other.handledBy?.threadId
      || state.handledBy?.title !== other.handledBy?.title
    ) return false;
  }
  return true;
}
