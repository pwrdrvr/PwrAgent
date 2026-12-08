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
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";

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
  it("preserves post-dispose fencing, timer hygiene, token-bound retirement, and offline truthfulness under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArb, { minLength: 4, maxLength: 16 }),
        async (scheduler, ops) => {
          const clock = createSimulatedClock(1_700_000_000_000);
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

  it("fences in-flight threadFromPeer() after dispose() so no timers, cache entries, or interest callbacks resurrect", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    const fetchGate = deferred<NavigationSnapshot>();
    let disposed = false;
    const postDisposeInterests: unknown[] = [];

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      fetchSnapshot: () => fetchGate.promise,
      fetchArchivedThreads: async () => [],
      onPeerInterestChanged: (interests) => {
        if (disposed) postDisposeInterests.push(interests);
      },
      ttlMs: 10_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const readPromise = cache.threadFromPeer({
      target: remoteTarget(PEER_ID),
      backend: "codex",
      threadId: "t1",
    });
    await new Promise<void>((r) => setImmediate(r));

    cache.dispose();
    disposed = true;

    fetchGate.resolve(snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "t1", title: "Late" })]));
    await readPromise;

    expect(postDisposeInterests).toEqual([]);
    expect(cache.cachedRemoteThreads()).toEqual([]);
    expect(timers.active.size).toBe(0);
  });

  it("re-anchors TTL, pendingProviderChecks backoff, archived cache, and watch expiry across backward wall-clock jumps", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    let pinnedFetches = 0;
    let archivedFetches = 0;
    let throwPending = true;

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      hasNavigationSubscription: () => false,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async () => {
        pinnedFetches += 1;
        if (throwPending) throw new PinnedNavigationCoveragePending();
        return snapshotOf([stampedThread({ instanceId: PEER_ID, threadId: "t1", title: "Recovered" })]);
      },
      fetchArchivedThreads: async () => {
        archivedFetches += 1;
        return [];
      },
      ttlMs: 10_000,
      watchTtlMs: 10_000,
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

    // 4. Watched thread expiry also re-anchors across backward jumps.
    const watchRef = buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t2" });
    cache.resolveWatchedThreads([watchRef]);
    clock.jump(-3_600_000);
    cache.resolveWatchedThreads([watchRef]);
    clock.advance(10_000);
    timers.fireDue();
    expect(archivedFetches).toBe(0);
    cache.dispose();
  });

  it("narrows retained membership on forgetWatchedThreads() when pins remain and clears cached watched rows on expireWatchedThreads()", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    const interestsHistory: Array<{ instanceId: string; threadSelection: FederationThreadSelection }[]> = [];
    let fetchCount = 0;

    const cache = new RemoteThreadSummaryCache({
      peers: () => [makePeer(PEER_ID)],
      peerStatus: () => ({ status: "connected", label: "Peer A", capabilities: ["thread_navigation"] }),
      hasNavigationSubscription: () => true,
      fetchSnapshot: async () => snapshotOf([]),
      fetchPinnedSnapshot: async (_target, keys) => {
        fetchCount += 1;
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

    // Now drop all pins and watch only t2; once watch expires, cached rows must be purged.
    cache.readPinnedThreads([]);
    cache.resolveWatchedThreads([watch2]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(cache.cachedRemoteThreads().map((t) => t.id)).toContain("t2");

    clock.advance(5_000);
    timers.fireDue();
    expect(cache.cachedRemoteThreads()).toEqual([]);
    cache.dispose();
  });

  it("treats readPinnedThreads(), resolveWatchedThreads(), and invalidate() as no-ops after dispose() and invalidates archived cache on backward clock jumps", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    const timers = new VirtualTimerDriver(clock.now);
    let pinnedFetches = 0;
    let archivedFetches = 0;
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
      fetchArchivedThreads: async () => {
        archivedFetches += 1;
        return [stampedThread({ instanceId: PEER_ID, threadId: "t1", title: "Archived" })];
      },
      onPeerInterestChanged: (interests) => {
        if (disposed) postDisposeInterests.push(interests);
      },
      ttlMs: 10_000,
      watchTtlMs: 10_000,
      now: clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    // 1. Prove t1 archived (populates archivedCache at t0), then jump clock backward by 1 hour.
    const pin1 = makePin(PEER_ID, "t1", "tok-1");
    cache.readPinnedThreads([pin1]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(archivedFetches).toBe(1);

    clock.jump(-3_600_000);
    // Mounting a new pin2 triggers an archived probe on the same peer; backward clock jump
    // must NOT treat the t0 archivedCache entry as still fresh for 1 hour!
    const pin2 = makePin(PEER_ID, "t2", "tok-2");
    cache.readPinnedThreads([pin2]);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(archivedFetches).toBe(2);

    // 2. Dispose and verify mutators never resurrect fetches, timers, or interest callbacks.
    cache.dispose();
    disposed = true;
    const fetchesAtDispose = pinnedFetches;

    cache.readPinnedThreads([makePin(PEER_ID, "t3", "tok-3")]);
    cache.resolveWatchedThreads([buildFederatedThreadRef({ backend: "codex", instanceId: PEER_ID, threadId: "t4" })]);
    cache.invalidate(PEER_ID);
    await new Promise<void>((r) => setImmediate(r));

    expect(pinnedFetches).toBe(fetchesAtDispose);
    expect(postDisposeInterests).toEqual([]);
    expect(timers.active.size).toBe(0);
  });

  it("records thread names and clears refreshFailures even when a pin refresh discovers a new child and triggers follow-up invalidation", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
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
