import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildFederatedThreadRef,
  type FederationRemoteTarget,
  type FederationThreadSelection,
} from "@pwragent/shared/contracts/federation";
import {
  buildThreadIdentityKey,
  type NavigationSnapshot,
  type NavigationThreadSummary,
  type RemoteThreadPin,
} from "@pwragent/shared/contracts/navigation";
import { PinnedNavigationCoveragePending } from "../federation/federation-collection-client";
import {
  RemoteThreadSummaryCache,
  type RemoteThreadSummaryPeer,
} from "../federation/remote-thread-summary-cache";
import { drainSchedulerUntil } from "./helpers/dst-kit";

/**
 * Un-spied virtual clock passed directly via `options.now`. Avoids mutating
 * global `Date.now` across Vitest worker tests and exposes any uninjected
 * `Date.now()` calls inside `RemoteThreadSummaryCache`.
 */
function createVirtualClock(initialMs: number) {
  let currentMs = initialMs;
  return {
    now: (): number => currentMs,
    advance(deltaMs: number): number {
      currentMs += deltaMs;
      return currentMs;
    },
    jump(deltaMs: number): number {
      currentMs += deltaMs;
      return currentMs;
    },
  };
}

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function remoteTarget(instanceId: string): FederationRemoteTarget {
  return { scope: "remote", instanceId };
}

function makePeer(
  instanceId: string,
  capabilities: RemoteThreadSummaryPeer["capabilities"] = [
    "thread_navigation",
    "navigation_group_invalidations",
  ],
): RemoteThreadSummaryPeer {
  return {
    target: remoteTarget(instanceId),
    label: `Peer ${instanceId}`,
    capabilities,
  };
}

function stampedThread(params: {
  instanceId: string;
  threadId: string;
  title: string;
  updatedAt?: number;
  settledAt?: number;
  threadStatus?: NavigationThreadSummary["threadStatus"];
  parentThreadId?: string;
}): NavigationThreadSummary {
  return {
    source: "codex",
    id: params.threadId,
    title: params.title,
    titleSource: "derived",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: params.updatedAt ?? 1_000,
    ...(params.settledAt !== undefined ? { settledAt: params.settledAt } : {}),
    ...(params.threadStatus ? { threadStatus: params.threadStatus } : {}),
    ...(params.parentThreadId ? { parentThreadId: params.parentThreadId } : {}),
    federation: {
      ref: buildFederatedThreadRef({
        backend: "codex",
        instanceId: params.instanceId,
        threadId: params.threadId,
      }),
      instanceLabel: `Peer ${params.instanceId}`,
      peerStatus: "connected",
      capabilities: ["thread_navigation"],
    },
  } as NavigationThreadSummary;
}

function makePin(
  instanceId: string,
  threadId: string,
  mountToken?: string,
  title = `Pin ${threadId}`,
): RemoteThreadPin {
  return {
    ref: buildFederatedThreadRef({
      backend: "codex",
      instanceId,
      threadId,
    }),
    addedAt: 1_000,
    instanceLabel: `Peer ${instanceId}`,
    ...(mountToken !== undefined ? { mountToken } : {}),
    summary: {
      id: threadId,
      source: "codex",
      title,
      titleSource: "derived",
      updatedAt: 1_000,
      linkedDirectories: [],
      threadStatus: "active",
      inbox: { inInbox: false },
    },
  };
}

function snapshotOf(threads: NavigationThreadSummary[]): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: 0,
    unchanged: false,
    threads,
    inboxThreadKeys: [],
    directories: [],
  } as unknown as NavigationSnapshot;
}

async function replayWorkingStateNotices(scheduler: fc.Scheduler, mounts: number, unrelated: number,
  newer: "unrelated" | "working-state" | "membership") {
  const clock = createVirtualClock(1_700_000_000_000);
  const timers = new VirtualTimerDriver(clock.now);
  let reads = 0;
  let pathVisits = 0;
  let path = "/mounted/0";
  let observation = 1;
  const pins = Array.from({ length: mounts }, (_, i) => makePin(PEER_ID, `mount-${i}`));
  const cache = new RemoteThreadSummaryCache({
    peers: () => [makePeer(PEER_ID)],
    peerStatus: () => ({ status: "connected" }),
    hasNavigationSubscription: () => true,
    fetchSnapshot: async () => snapshotOf([]),
    fetchPinnedSnapshot: () => {
      reads++;
      const observedPath = path;
      const snapshot = snapshotOf(pins.map(({ ref }, i) => ({
        ...stampedThread({ instanceId: PEER_ID, threadId: ref.threadId, title: ref.threadId }),
        gitWorkingStateFetchedAt: observation,
        get projectKey() {
          pathVisits++;
          return i === 0 ? observedPath : `/mounted/${i}`;
        },
      })));
      return scheduler.schedule(Promise.resolve(snapshot), `owner page ${reads}`);
    },
    fetchArchivedThreads: async () => [],
    now: clock.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  const drain = async () => {
    // Drain the leading observation, then let a fenced read's trailing
    // window run. Never advance into the owner's ten-second RPC timeout.
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
    for (let i = 0; i < 2 && timers.active.size; i++) {
      clock.advance(1_000);
      timers.fireDue();
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
    }
    expect(timers.active.size).toBe(0);
  };
  const row = () => cache.cachedRemoteThreads().find(({ id }) => id === "mount-0");
  const notice = (worktreePath: string) => cache.invalidate(PEER_ID, { backend: "codex", notification: {
    method: "navigation/invalidated", params: { sourceMethod: "navigation/threadGitWorkingState/updated", worktreePath },
  } });
  try {
    cache.readPinnedThreads(pins);
    await drain();
    expect(reads).toBe(1);
    expect(row()?.gitWorkingStateFetchedAt).toBe(1);

    pathVisits = 0;
    for (let i = 0; i < unrelated; i++) notice(`/unrelated/${i}`);
    expect(reads).toBe(1);
    const warmVisits = pathVisits;

    observation++;
    notice(path);
    expect(scheduler.count()).toBe(1);
    if (newer === "working-state") observation++;
    if (newer === "membership") {
      // A relationship change withdraws the old proof while a response is pending.
      path = "/new-checkout";
      observation++;
      cache.invalidate(PEER_ID, { backend: "codex", notification: { method: "navigation/invalidated",
        params: { sourceMethod: "navigation/liveIndex/reconciled" } } });
    }
    notice(newer === "unrelated" ? "/unrelated/in-flight" : path);
    expect(row()?.gitWorkingStateFetchedAt).toBe(1);
    await drain();
    expect(row()?.gitWorkingStateFetchedAt).toBe(observation);
    expect(row()?.projectKey).toBe(path);
    const refreshReads = reads - 1;

    // Probe the new snapshot rather than relying on the old path index.
    observation++;
    notice(path);
    await drain();
    expect(row()?.gitWorkingStateFetchedAt).toBe(observation);
    return { warmVisits, refreshReads };
  } finally {
    cache.dispose();
  }
}

type VirtualTimer = {
  id: number;
  fireAt: number;
  cancelled: boolean;
  callback: () => void;
};

class VirtualTimerDriver {
  private nextId = 1;
  readonly active = new Map<number, VirtualTimer>();

  constructor(private readonly now: () => number) {}

  setTimeout = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    const entry: VirtualTimer = {
      id,
      fireAt: this.now() + Math.max(0, ms),
      cancelled: false,
      callback,
    };
    this.active.set(id, entry);
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (timer: ReturnType<typeof setTimeout>): void => {
    const id = timer as unknown as number;
    const entry = this.active.get(id);
    if (entry) {
      entry.cancelled = true;
      this.active.delete(id);
    }
  };

  fireDue(): number {
    let fired = 0;
    const current = this.now();
    for (const entry of [...this.active.values()].sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)) {
      if (entry.cancelled || entry.fireAt > current) continue;
      this.active.delete(entry.id);
      entry.callback();
      fired += 1;
    }
    return fired;
  }
}

type DstOp =
  | { kind: "readPins"; threadIds: string[]; bumpToken: boolean }
  | { kind: "watchThreads"; threadIds: string[] }
  | { kind: "forgetWatched" }
  | { kind: "threadFromPeer"; threadId: string }
  | { kind: "invalidatePeer" }
  | { kind: "toggleConnected"; connected: boolean }
  | { kind: "setFetchMode"; mode: "ok" | "fail" | "pending" }
  | { kind: "markOwnerState"; threadId: string; state: "active" | "settled" | "archived" }
  | { kind: "advanceClock"; deltaMs: number }
  | { kind: "jumpClockBackward"; deltaMs: number }
  | { kind: "dispose" };

const THREAD_IDS = ["t1", "t2", "t3"] as const;
const PEER_ID = "peer-a";

const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("readPins" as const),
    threadIds: fc.subarray([...THREAD_IDS]),
    bumpToken: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("watchThreads" as const),
    threadIds: fc.subarray([...THREAD_IDS]),
  }),
  fc.constant({ kind: "forgetWatched" as const }),
  fc.record({
    kind: fc.constant("threadFromPeer" as const),
    threadId: fc.constantFrom(...THREAD_IDS),
  }),
  fc.constant({ kind: "invalidatePeer" as const }),
  fc.record({
    kind: fc.constant("toggleConnected" as const),
    connected: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("setFetchMode" as const),
    mode: fc.constantFrom("ok" as const, "fail" as const, "pending" as const),
  }),
  fc.record({
    kind: fc.constant("markOwnerState" as const),
    threadId: fc.constantFrom(...THREAD_IDS),
    state: fc.constantFrom("active" as const, "settled" as const, "archived" as const),
  }),
  fc.record({
    kind: fc.constant("advanceClock" as const),
    deltaMs: fc.constantFrom(500, 5_000, 15_000, 60_000),
  }),
  fc.record({
    kind: fc.constant("jumpClockBackward" as const),
    deltaMs: fc.constantFrom(10_000, 3_600_000),
  }),
  fc.constant({ kind: "dispose" as const }),
);

describe("RemoteThreadSummaryCache DST", () => {
  it.each(["dirty timer", "pending provider"] as const)("does not let a removed mount's %s delay a new mount", async (cause) => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    const reads: string[][] = [];
    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected" }),
      hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async (_target, keys) => {
        reads.push(keys);
        if (cause === "pending provider" && keys.includes("codex:first")) throw new PinnedNavigationCoveragePending();
        const threadId = keys.includes("codex:first") ? "first" : "second";
        return snapshotOf([stampedThread({ instanceId: PEER_ID, threadId, title: threadId })]);
      },
      fetchArchivedThreads: async () => [],
      now: clock.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    });
    try {
      cache.readPinnedThreads([makePin(PEER_ID, "first")]);
      await new Promise<void>(resolve => setImmediate(resolve));
      const notices = cause === "dirty timer" ? 2 : 0;
      for (let i = 0; i < notices; i++) {
        cache.invalidate(PEER_ID, { backend: "codex", notification: { method: "navigation/invalidated",
          params: { sourceMethod: "thread/name/updated", threadId: "first" } } });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      cache.readPinnedThreads([]);
      cache.readPinnedThreads([makePin(PEER_ID, "second")]);
      expect(reads.at(-1)).toEqual(["codex:second"]);
      await new Promise<void>(resolve => setImmediate(resolve));
      clock.advance(1_000);
      expect(timers.fireDue()).toBe(0);
      expect(cache.cachedRemoteThreads().map(row => row.id)).toEqual(["second"]);
    } finally { cache.dispose(); }
  });

  it("does not rebuild unrelated subscriptions for a settled row edit", async () => {
    const owners = ["owner-a", "owner-b", "owner-c"];
    const pins = owners.map(owner => makePin(owner, "root"));
    let title = "before";
    let subscriptions = 0;
    const reads: string[] = [];
    const cache = new RemoteThreadSummaryCache({
      peers: () => owners.map(owner => makePeer(owner)),
      peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async ({ instanceId }) => {
        reads.push(instanceId);
        return snapshotOf([stampedThread({ instanceId, threadId: "root", title })]);
      },
      fetchArchivedThreads: async () => [],
      onPeerInterestChanged: interests => { subscriptions += interests.length; },
    });
    try {
      cache.readPinnedThreads(pins);
      await new Promise<void>(resolve => setImmediate(resolve));
      const cold = subscriptions;
      reads.length = subscriptions = 0;
      title = "after";
      cache.invalidate("owner-a", { backend: "codex", notification: { method: "navigation/invalidated",
        params: { sourceMethod: "thread/name/updated", threadId: "root" } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cache.readPinnedThreads(pins).threads.map(row => row.title)).toEqual(["after", "before", "before"]);
      expect(reads).toEqual(["owner-a"]);
      expect(subscriptions).toBe(0);
      // Initial broad demand and one narrowing after concurrent replies.
      expect(cold).toBe(2 * owners.length);
    } finally { cache.dispose(); }
  });

  it("publishes one broad subscription set before widening several mounts together", async () => {
    const owners = ["owner-a", "owner-b", "owner-c", "owner-d"];
    const pins = owners.map(owner => makePin(owner, "root"));
    const widened = [...pins, ...owners.map(owner => makePin(owner, "added"))];
    const publications: string[][] = [];
    const cache = new RemoteThreadSummaryCache({
      peers: () => owners.map(owner => makePeer(owner)),
      peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async ({ instanceId }, keys) => snapshotOf(["root", "added"]
        .filter(id => keys.includes("codex:" + id))
        .map(threadId => stampedThread({ instanceId, threadId, title: threadId }))),
      fetchArchivedThreads: async () => [],
      onPeerInterestChanged: interests => publications.push(interests.map(({ threadSelection }) =>
        threadSelection.kind === "all" ? "all" : threadSelection.threads.map(row => row.threadId).join(","))),
    });
    try {
      cache.readPinnedThreads(pins);
      await new Promise<void>(resolve => setImmediate(resolve));
      publications.length = 0;
      cache.readPinnedThreads(widened);
      expect(publications).toEqual([owners.map(() => "all")]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(publications).toEqual([owners.map(() => "all"), owners.map(() => "added,root")]);
      expect(cache.readPinnedThreads(widened).refreshed).toHaveLength(widened.length);
    } finally { cache.dispose(); }
  });

  it("reconciles unchanged mounts once per change in subscription capabilities", async () => {
    const pins = [makePin(PEER_ID, "root")];
    const peer = makePeer(PEER_ID, ["thread_navigation", "event_subscriptions", "navigation_group_invalidations"]);
    const interests: string[] = [];
    let gatewayGroups = true;
    const cache = new RemoteThreadSummaryCache({
      peers: () => [peer],
      routeSupportsGroupInvalidations: () => gatewayGroups,
      peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async () => snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "root", title: "root" })]),
      fetchArchivedThreads: async () => [],
      onPeerInterestChanged: owners => interests.push(owners[0]?.threadSelection.kind ?? "none"),
    });
    try {
      cache.readPinnedThreads(pins);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(interests.at(-1)).toBe("threads");
      interests.length = 0;
      peer.capabilities = ["thread_navigation", "event_subscriptions"];
      for (let i = 0; i < 8; i++) cache.readPinnedThreads(pins);
      expect(interests).toEqual(["all"]);
      peer.capabilities.push("navigation_group_invalidations");
      cache.readPinnedThreads(pins);
      expect(interests).toEqual(["all", "threads"]);
      peer.capabilities = ["thread_navigation", "navigation_group_invalidations"];
      cache.readPinnedThreads(pins);
      peer.capabilities.push("event_subscriptions");
      cache.readPinnedThreads(pins);
      expect(interests).toHaveLength(4);
      gatewayGroups = false;
      expect(cache.reconcileMountedSubscriptions()).toBe(true);
      expect(cache.reconcileMountedSubscriptions()).toBe(false);
      gatewayGroups = true;
      expect(cache.reconcileMountedSubscriptions()).toBe(true);
      expect(interests.slice(4)).toEqual(["all", "threads"]);
    } finally { cache.dispose(); }
  });

  it("publishes identical replacement rows on remount after a retained archive check is fenced", async () => {
    const scheduler = fc.schedulerFor([1, 2, 3]);
    const publications: string[] = [];
    const row = stampedThread({ instanceId: PEER_ID, threadId: "root", title: "Owner" });
    const pins = [makePin(PEER_ID, "root", "new")];
    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: () => scheduler.schedule(Promise.resolve(snapshotOf([row])), "mounted rows"),
      fetchArchivedThreads: () => scheduler.schedule(Promise.resolve([]), "archive"),
      onPinnedSummariesRefreshed: owner => publications.push(owner),
    });
    try {
      cache.readPinnedThreads([makePin(PEER_ID, "root", "old"), makePin(PEER_ID, "missing")]);
      await scheduler.waitOne();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(scheduler.count()).toBe(1);
      // A separate exact lookup keeps the committed snapshot alive through unmount.
      expect(await cache.threadFromPeer({ target: remoteTarget(PEER_ID), backend: "codex", threadId: "root" })).toEqual(row);
      cache.readPinnedThreads([]);
      expect(cache.readPinnedThreads(pins).refreshed).toHaveLength(0);
      expect(publications).toEqual([]);
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
      expect(publications).toEqual([PEER_ID]);
      expect(cache.readPinnedThreads(pins).refreshed).toHaveLength(1);
    } finally { cache.dispose(); }
  });

  it("fences a pending archive proof when the last pin is removed and another mounted", async () => {
    const scheduler = fc.schedulerFor([1, 2, 3]);
    const reads: string[][] = [];
    const publications: string[][] = [];
    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: (_target, keys) => {
        reads.push(keys);
        const rows = keys.includes("codex:second")
          ? [stampedThread({ instanceId: PEER_ID, threadId: "second", title: "Current" })] : [];
        return scheduler.schedule(Promise.resolve(snapshotOf(rows)), "mounted rows");
      },
      fetchArchivedThreads: () => scheduler.schedule(Promise.resolve([{ source: "codex" as const, id: "first" }]), "archive"),
      onPinnedSummariesRefreshed: () => publications.push(cache.cachedRemoteThreads().map(row => row.id)),
    });
    try {
      cache.readPinnedThreads([makePin(PEER_ID, "first")]);
      await scheduler.waitOne();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(scheduler.count()).toBe(1);
      cache.readPinnedThreads([]);
      cache.readPinnedThreads([makePin(PEER_ID, "second")]);
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
      expect(reads).toEqual([["codex:first"], ["codex:second"]]);
      expect(publications).toEqual([["second"]]);
    } finally { cache.dispose(); }
  });

  it("indexes the mounted worktree paths once across unrelated notices", async () => {
    const { warmVisits } = await replayWorkingStateNotices(fc.schedulerFor([1, 2, 3, 4]), 8, 8, "working-state");
    expect(warmVisits).toBeLessThanOrEqual(8);
  });

  it("keeps the mounted membership proof while a worktree observation is in flight", async () => {
    const { refreshReads } = await replayWorkingStateNotices(fc.schedulerFor([1, 2, 3, 4]), 1, 1, "unrelated");
    expect(refreshReads).toBe(1);
  });

  it("keeps the latest mounted workspace observation across invalidation schedules", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 12 }), fc.integer({ min: 2, max: 15 }),
      fc.constantFrom("unrelated", "working-state", "membership"), async (scheduler, mounts, unrelated, newer) => {
        const { warmVisits, refreshReads } = await replayWorkingStateNotices(scheduler, mounts, unrelated, newer);
        expect(warmVisits).toBeLessThanOrEqual(mounts);
        expect(refreshReads).toBe(newer === "unrelated" ? 1 : 2);
      }), { numRuns: dstRunCount(5) });
  });

  it("preserves post-dispose fencing, timer hygiene, token-bound retirement, and offline truthfulness under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArb, { minLength: 4, maxLength: 16 }),
        async (scheduler, ops) => {
          const clock = createVirtualClock(1_700_000_000_000);
          const timers = new VirtualTimerDriver(clock.now);
          let connected = true;
          let fetchMode: "ok" | "fail" | "pending" = "ok";
          let disposed = false;
          const postDisposeViolations: string[] = [];
          const tokenSeq = new Map<string, number>();
          const ownerState = new Map<string, "active" | "settled" | "archived">([
            ["t1", "active"],
            ["t2", "active"],
            ["t3", "active"],
          ]);

          const currentOwnerRows = (): NavigationThreadSummary[] =>
            [...ownerState.entries()]
              .filter(([, state]) => state !== "archived")
              .map(([threadId, state]) =>
                stampedThread({
                  instanceId: PEER_ID,
                  threadId,
                  title: `Title ${threadId} @ ${clock.now()}`,
                  updatedAt: clock.now(),
                  threadStatus: state === "active" ? "active" : "idle",
                  ...(state === "settled" ? { settledAt: clock.now() } : {}),
                }),
              );

          const cache = new RemoteThreadSummaryCache({
            peers: () => (connected ? [makePeer(PEER_ID)] : []),
            peerStatus: () => ({
              status: connected ? "connected" : "disconnected",
              label: `Peer ${PEER_ID}`,
              capabilities: connected ? ["thread_navigation"] : [],
            }),
            hasNavigationSubscription: () => connected,
            fetchSnapshot: async () => {
              await scheduler.schedule(Promise.resolve(), "fetchSnapshot");
              if (fetchMode === "fail") throw new Error("peer unreachable");
              if (fetchMode === "pending") throw new PinnedNavigationCoveragePending();
              return snapshotOf(currentOwnerRows());
            },
            fetchPinnedSnapshot: async (_target, keys) => {
              await scheduler.schedule(Promise.resolve(), `fetchPinned:${keys.length}`);
              if (fetchMode === "fail") throw new Error("peer unreachable");
              if (fetchMode === "pending") throw new PinnedNavigationCoveragePending();
              const wanted = new Set(keys);
              return snapshotOf(
                currentOwnerRows().filter((row) =>
                  wanted.has(buildThreadIdentityKey(row.source, row.id)),
                ),
              );
            },
            fetchArchivedThreads: async (_target, _backend, threadIds) => {
              await scheduler.schedule(Promise.resolve(), `fetchArchived:${threadIds.length}`);
              return threadIds
                .filter((id) => ownerState.get(id) === "archived")
                .map((id) => ({ source: "codex" as const, id }));
            },
            onPeerInterestChanged: () => {
              if (disposed) postDisposeViolations.push("onPeerInterestChanged");
            },
            onPinnedSummariesRefreshed: () => {
              if (disposed) postDisposeViolations.push("onPinnedSummariesRefreshed");
            },
            onArchivedMountsRemoved: () => {
              if (disposed) postDisposeViolations.push("onArchivedMountsRemoved");
            },
            ttlMs: 10_000,
            peerTimeoutMs: 10_000,
            watchTtlMs: 10_000,
            now: clock.now,
            setTimeout: timers.setTimeout,
            clearTimeout: timers.clearTimeout,
          });

          const tokenFor = (id: string, bump: boolean): string => {
            const next = (tokenSeq.get(id) ?? 0) + (bump ? 1 : 0);
            tokenSeq.set(id, next);
            return `tok-${id}-${next}`;
          };

          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];

          for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i]!;
            pendingOps += 1;
            const run = scheduler
              .schedule(Promise.resolve(), `op:${i}:${op.kind}`)
              .then(async () => {
                switch (op.kind) {
                  case "readPins": {
                    const pins = op.threadIds.map((id) =>
                      makePin(PEER_ID, id, tokenFor(id, op.bumpToken)),
                    );
                    const result = cache.readPinnedThreads(pins);
                    if (disposed) {
                      expect(result.threads).toEqual([]);
                      expect(result.archived).toEqual([]);
                    } else if (!connected) {
                      for (const row of result.threads) {
                        expect(row.threadStatus).not.toBe("active");
                      }
                    }
                    break;
                  }
                  case "watchThreads": {
                    const refs = op.threadIds.map((id) =>
                      buildFederatedThreadRef({
                        backend: "codex",
                        instanceId: PEER_ID,
                        threadId: id,
                      }),
                    );
                    const rows = cache.resolveWatchedThreads(refs);
                    if (disposed) expect(rows).toEqual([]);
                    break;
                  }
                  case "forgetWatched":
                    cache.forgetWatchedThreads(PEER_ID);
                    break;
                  case "threadFromPeer":
                    await cache.threadFromPeer({
                      target: remoteTarget(PEER_ID),
                      backend: "codex",
                      threadId: op.threadId,
                    });
                    break;
                  case "invalidatePeer":
                    cache.invalidate(PEER_ID);
                    break;
                  case "toggleConnected":
                    connected = op.connected;
                    if (!connected) {
                      for (const row of cache.cachedRemoteThreads()) {
                        expect(row.threadStatus).not.toBe("active");
                      }
                    }
                    break;
                  case "setFetchMode":
                    fetchMode = op.mode;
                    break;
                  case "markOwnerState":
                    ownerState.set(op.threadId, op.state);
                    break;
                  case "advanceClock":
                    clock.advance(op.deltaMs);
                    timers.fireDue();
                    break;
                  case "jumpClockBackward":
                    clock.jump(-op.deltaMs);
                    timers.fireDue();
                    break;
                  case "dispose":
                    cache.dispose();
                    disposed = true;
                    break;
                }
              })
              .finally(() => {
                pendingOps -= 1;
              });
            opPromises.push(run);
          }

          await drainSchedulerUntil(scheduler, () => pendingOps === 0 && scheduler.count() === 0, 500);
          await Promise.allSettled(opPromises);

          if (!disposed) {
            cache.dispose();
            disposed = true;
          }
          await drainSchedulerUntil(scheduler, () => scheduler.count() === 0, 200);
          clock.advance(120_000);
          timers.fireDue();

          expect(postDisposeViolations).toEqual([]);
          expect(timers.active.size).toBe(0);
          expect(cache.cachedRemoteThreads()).toEqual([]);
        },
      ),
      { numRuns: dstRunCount(35) },
    );
  });

  it("fences in-flight threadFromPeer(), searchForJump(), and acknowledgeArchiveDeletion() after dispose()", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    const fetchGate = deferred<NavigationSnapshot>();
    let disposed = false;
    let searchPeerCalls = 0;
    let progressCalls = 0;
    const postDisposeInterests: unknown[] = [];
    const removedMounts: unknown[] = [];

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      fetchSnapshot: () => fetchGate.promise,
      fetchPinnedSnapshot: async () => snapshotOf([]),
      fetchArchivedThreads: async () => [stampedThread({ instanceId: PEER_ID, threadId: "t-arch", title: "Archived" })],
      searchPeer: async () => {
        searchPeerCalls += 1;
        return [stampedThread({ instanceId: PEER_ID, threadId: "t-search", title: "Search hit" })];
      },
      onPeerInterestChanged: (interests) => {
        if (disposed) postDisposeInterests.push(interests);
      },
      onArchivedMountsRemoved: (refs) => {
        removedMounts.push(...refs);
      },
      ttlMs: 10_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    // Prove t-arch archived before dispose() so we capture the acknowledgeArchiveDeletion closure.
    const archPin = makePin(PEER_ID, "t-arch", "tok-arch");
    cache.readPinnedThreads([archPin]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    const preDisposeRead = cache.readPinnedThreads([archPin]);
    expect(preDisposeRead.archived.map((ref) => ref.threadId)).toEqual(["t-arch"]);
    expect(preDisposeRead.acknowledgeArchiveDeletion).toBeTypeOf("function");

    const readPromise = cache.threadFromPeer({
      target: remoteTarget(PEER_ID),
      backend: "codex",
      threadId: "t1",
    });
    await new Promise<void>((r) => setImmediate(r));

    cache.dispose();
    disposed = true;

    // 1. Resolving an in-flight threadFromPeer() must not resurrect cache or interest callbacks.
    fetchGate.resolve(snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "t1", title: "Late" })]));
    await readPromise;

    // 2. Post-dispose searchForJump() must short-circuit without calling searchPeer, onProgress, or scheduling timers.
    const searchResult = await cache.searchForJump({ query: "Search" }, () => {
      progressCalls += 1;
    });
    expect(searchResult).toEqual({ results: [] });
    expect(searchPeerCalls).toBe(0);
    expect(progressCalls).toBe(0);

    // 3. Post-dispose acknowledgeArchiveDeletion() closure must not emit onArchivedMountsRemoved.
    preDisposeRead.acknowledgeArchiveDeletion?.({ ref: archPin.ref, mountToken: "tok-arch" });
    expect(removedMounts).toEqual([]);

    expect(postDisposeInterests).toEqual([]);
    expect(cache.cachedRemoteThreads()).toEqual([]);
    expect(timers.active.size).toBe(0);
  });

  it("re-anchors TTL, pendingProviderChecks backoff, archivedCache, watch expiry, and awaitPeerSnapshot timeout across backward wall-clock jumps", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    let pinnedFetches = 0;
    let archivedFetches = 0;
    let throwPending = true;
    let returnEmptyPins = false;

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      hasNavigationSubscription: () => false,
      fetchSnapshot: () => new Promise<NavigationSnapshot>(() => {}),
      fetchPinnedSnapshot: async (_target, keys) => {
        pinnedFetches += 1;
        if (throwPending) throw new PinnedNavigationCoveragePending();
        if (returnEmptyPins) return snapshotOf([]);
        return snapshotOf(
          keys.map((key) => {
            const threadId = key.split(":")[1]!;
            return stampedThread({ instanceId: PEER_ID, threadId, title: `Recovered ${threadId}` });
          }),
        );
      },
      fetchArchivedThreads: async () => {
        archivedFetches += 1;
        // Return [] (negative archive hit) so archivedCache caches the negative proof at t0.
        return [];
      },
      searchPeer: async () => {
        // Jump clock backward by 1 hour before falling back to legacy threadsForPeer -> awaitPeerSnapshot.
        clock.jump(-3_600_000);
        const error = new Error("method_not_found") as Error & { code?: string };
        error.code = "method_not_found";
        throw error;
      },
      ttlMs: 10_000,
      watchTtlMs: 10_000,
      peerTimeoutMs: 5_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const pin = makePin(PEER_ID, "t1", "tok-1");
    // 1. Trigger PinnedNavigationCoveragePending -> arms pendingProviderChecks at now + 10_000.
    cache.readPinnedThreads([pin]);
    await new Promise<void>((r) => setImmediate(r));
    expect(pinnedFetches).toBe(1);

    // 2. Step clock backward by 1 hour. Re-anchoring must bound the retry window to ttlMs (10s), not 1 hour + 10s.
    throwPending = false;
    clock.jump(-3_600_000);
    cache.readPinnedThreads([pin]);
    await new Promise<void>((r) => setImmediate(r));
    expect(pinnedFetches).toBe(1);

    clock.advance(10_000);
    cache.readPinnedThreads([pin]);
    await new Promise<void>((r) => setImmediate(r));
    expect(pinnedFetches).toBe(2);

    // 3. With a cached snapshot at t0, a backward clock jump must treat TTL as expired rather than fresh for 1 hour.
    clock.jump(-3_600_000);
    cache.readPinnedThreads([pin]);
    await new Promise<void>((r) => setImmediate(r));
    expect(pinnedFetches).toBe(3);

    // 4. Negative archivedCache entry for the SAME pin must expire on backward clock jump (not stay fresh for 1 hour).
    returnEmptyPins = true;
    clock.advance(10_000);
    cache.readPinnedThreads([pin]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(archivedFetches).toBe(1);

    clock.jump(-3_600_000);
    // Re-read the SAME pin without invalidate(): TTL expiry re-runs proveArchivedPins while archivedCache still holds t0.
    cache.readPinnedThreads([pin]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(archivedFetches).toBe(2);

    // 5. Watched-thread expiry re-anchors an untouched watch across backward clock jumps.
    returnEmptyPins = false;
    cache.readPinnedThreads([]);
    const watch1 = buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t2" });
    const watch2 = buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t3" });
    cache.resolveWatchedThreads([watch1]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(cache.cachedRemoteThreads().map((t) => t.id)).toContain("t2");

    // Jump backward by 1 hour, then watch a DIFFERENT ref (watch2) so watch1.expiresAt is NOT
    // overwritten by resolveWatchedThreads() and must be re-anchored by scheduleWatchedExpiry().
    clock.jump(-3_600_000);
    cache.resolveWatchedThreads([watch2]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(cache.cachedRemoteThreads().map((t) => t.id)).toContain("t2");

    // Advancing watchTtlMs (10s) and firing timers must expire BOTH watch1 and watch2 (not leave watch1 alive for 1 hour).
    clock.advance(10_000);
    timers.fireDue();
    expect(cache.cachedRemoteThreads()).toEqual([]);

    // 6. awaitPeerSnapshot clamps deadline timeout to peerTimeoutMs (5s) when clock jumps backward before fallback.
    let jumpDone = false;
    const jumpPromise = cache.searchForJump({ query: "anything" }).then((res) => {
      jumpDone = true;
      return res;
    });
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(jumpDone).toBe(false);
    clock.advance(5_000);
    timers.fireDue();
    expect(await jumpPromise).toEqual({ results: [] });
    expect(jumpDone).toBe(true);

    cache.dispose();
  });

  it("narrows retained membership on forgetWatchedThreads() when pins remain, clears cached rows on expireWatchedThreads(), and fences in-flight pin/watch fetches after demand clears", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    const interestsHistory: Array<{ instanceId: string; threadSelection: FederationThreadSelection }[]> = [];
    let fetchCount = 0;
    let gatedFetch: ReturnType<typeof deferred<NavigationSnapshot>> | undefined;

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async (_target, keys) => {
        fetchCount += 1;
        if (gatedFetch) {
          return await gatedFetch.promise;
        }
        const rows = keys.map((key) => {
          const threadId = key.split(":")[1]!;
          return stampedThread({ instanceId: PEER_ID, threadId, title: `Thread ${threadId}` });
        });
        return snapshotOf(rows);
      },
      fetchArchivedThreads: async () => [],
      onPeerInterestChanged: (interests) => {
        interestsHistory.push(interests);
      },
      ttlMs: 10_000,
      watchTtlMs: 5_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const pin1 = makePin(PEER_ID, "t1", "tok-1");
    const watch2 = buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t2" });

    cache.readPinnedThreads([pin1]);
    cache.resolveWatchedThreads([watch2]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    const fetchesBeforeForget = fetchCount;

    // Forgetting watched threads while pin1 remains must invalidate and re-narrow membership to [t1]
    // instead of leaving cache.selection stuck wider than mountedSelectionKey (which would keep { kind: "all" } forever).
    cache.forgetWatchedThreads(PEER_ID);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(fetchCount).toBeGreaterThan(fetchesBeforeForget);
    const latestSelection = interestsHistory.at(-1)?.find((entry) => entry.instanceId === PEER_ID)?.threadSelection;
    expect(latestSelection).toEqual({
      kind: "threads",
      threads: [{ backend: "codex", threadId: "t1" }],
    });

    // Drop all pins and watch only t2; once watch expires, cached rows must be purged.
    cache.readPinnedThreads([]);
    cache.resolveWatchedThreads([watch2]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(cache.cachedRemoteThreads().map((t) => t.id)).toContain("t2");

    clock.advance(5_000);
    timers.fireDue();
    expect(cache.cachedRemoteThreads()).toEqual([]);

    // In-flight watch fetch resolving AFTER forgetWatchedThreads() must NOT resurrect the deleted cache entry.
    gatedFetch = deferred<NavigationSnapshot>();
    cache.resolveWatchedThreads([watch2]);
    await new Promise<void>((r) => setImmediate(r));
    cache.forgetWatchedThreads(PEER_ID);
    gatedFetch.resolve(snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "t2", title: "Ghost Watch" })]));
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(cache.cachedRemoteThreads()).toEqual([]);

    // Same for an in-flight watch fetch resolving AFTER expireWatchedThreads().
    gatedFetch = deferred<NavigationSnapshot>();
    cache.resolveWatchedThreads([watch2]);
    await new Promise<void>((r) => setImmediate(r));
    clock.advance(5_000);
    timers.fireDue();
    gatedFetch.resolve(snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "t2", title: "Expired Ghost" })]));
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(cache.cachedRemoteThreads()).toEqual([]);

    cache.dispose();
  });

  it("treats readPinnedThreads(), resolveWatchedThreads(), and invalidate() as no-ops after dispose()", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    let pinnedFetches = 0;
    const postDisposeInterests: unknown[] = [];
    let disposed = false;

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      hasNavigationSubscription: () => false,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async () => {
        pinnedFetches += 1;
        return snapshotOf([]);
      },
      fetchArchivedThreads: async () => [],
      onPeerInterestChanged: (interests) => {
        if (disposed) postDisposeInterests.push(interests);
      },
      ttlMs: 10_000,
      watchTtlMs: 10_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    cache.readPinnedThreads([makePin(PEER_ID, "t1", "tok-1")]);
    await new Promise<void>((r) => setImmediate(r));
    expect(pinnedFetches).toBe(1);

    cache.dispose();
    disposed = true;

    cache.readPinnedThreads([makePin(PEER_ID, "t3", "tok-3")]);
    cache.resolveWatchedThreads([buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t4" })]);
    cache.invalidate(PEER_ID);
    await new Promise<void>((r) => setImmediate(r));

    expect(pinnedFetches).toBe(1);
    expect(postDisposeInterests).toEqual([]);
    expect(timers.active.size).toBe(0);
  });

  it("prunes pin-only mountTokens and proofs against pinned keys (not watched+pinned keys) during strict-shrink", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    let connected = true;

    const cache = new RemoteThreadSummaryCache({
      peers: () => (connected ? [makePeer(PEER_ID)] : []),
      peerStatus: () => ({
        status: connected ? "connected" : "disconnected",
        label: "Peer A",
        capabilities: connected ? ["thread_navigation"] : [],
      }),
      hasNavigationSubscription: () => connected,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async (_target, keys) =>
        snapshotOf(
          keys.map((key) => {
            const threadId = key.split(":")[1]!;
            return stampedThread({ instanceId: PEER_ID, threadId, title: `Old ${threadId}` });
          }),
        ),
      fetchArchivedThreads: async () => [],
      ttlMs: 10_000,
      watchTtlMs: 60_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const watch1 = buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t1" });
    const pin1 = makePin(PEER_ID, "t1", "tok-1", "Pin1 Old");
    const pin2 = makePin(PEER_ID, "t2", "tok-2", "Pin2");
    const pin3 = makePin(PEER_ID, "t3", "tok-3", "Pin3");

    // Mount t1 as BOTH pinned and watched, alongside pinned t2 and t3.
    cache.resolveWatchedThreads([watch1]);
    cache.readPinnedThreads([pin1, pin2, pin3]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    // Strict shrink removes pin1 and pin3 while t1 remains watched (mounted keys shrink {t1,t2,t3} -> {t1,t2},
    // pinned keys shrink {t1,t2,t3} -> {t2}). t1's mountToken must be pruned even though t1 is still watched!
    cache.readPinnedThreads([pin2]);

    // Peer disconnects and user re-pins t1 with a fresh pin summary (same token or legacy undefined token).
    connected = false;
    const pin1Fresh = makePin(PEER_ID, "t1", "tok-1", "Fresh Pin1 Title");
    cache.readPinnedThreads([pin1Fresh, pin2]);
    // Second render before any fresh owner read: if stale mountToken survived strict-shrink,
    // sameObservedMount would be true and serve stale "Old t1" instead of pin1Fresh's fallback!
    const secondRead = cache.readPinnedThreads([pin1Fresh, pin2]);
    expect(secondRead.threads.find((thread) => thread.id === "t1")?.title).toBe("Fresh Pin1 Title");
    cache.dispose();
  });

  it("records thread names and clears refreshFailures even when a pin refresh discovers a new child and triggers follow-up invalidation", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    let connected = true;
    let attempt = 0;

    const cache = new RemoteThreadSummaryCache({
      peers: () => (connected ? [makePeer(PEER_ID)] : []),
      peerStatus: () => ({
        status: connected ? "connected" : "disconnected",
        label: "Peer A",
        capabilities: connected ? ["thread_navigation"] : [],
      }),
      hasNavigationSubscription: () => connected,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async () => {
        attempt += 1;
        if (attempt === 1) {
          return snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "t1", title: "Root v1" })]);
        }
        if (attempt === 2) {
          throw new Error("transient outage");
        }
        // Attempt 3 recovers AND discovers a new child c1, triggering early-return invalidate().
        // Immediately disconnect after delivering attempt 3 so the follow-up refresh cannot run.
        connected = false;
        return snapshotOf([
          stampedThread({ instanceId: PEER_ID, threadId: "t1", title: "Root v2" }),
          stampedThread({ instanceId: PEER_ID, threadId: "c1", title: "Discovered Child", parentThreadId: "t1" }),
        ]);
      },
      fetchArchivedThreads: async () => [],
      ttlMs: 10_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const pin1 = makePin(PEER_ID, "t1", "tok-1");
    cache.readPinnedThreads([pin1]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    // Attempt 2 fails -> marks peer degraded (refreshFailures).
    cache.invalidate(PEER_ID);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    // Attempt 3 succeeds with a newly discovered child and then peer disconnects.
    cache.invalidate(PEER_ID);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    // The newly discovered child's name must have been recorded before early return.
    expect(
      cache.cachedThreadNameFromPeer({
        target: remoteTarget(PEER_ID),
        backend: "codex",
        threadId: "c1",
      })?.title,
    ).toBe("Discovered Child");

    // Reconnecting without an extra fetch yet must NOT dim the row as degraded from attempt 2.
    connected = true;
    const rows = cache.readPinnedThreads([pin1]).threads;
    expect(rows.find((row) => row.id === "t1")?.federation?.peerStatus).toBe("connected");
    cache.dispose();
  });
});
