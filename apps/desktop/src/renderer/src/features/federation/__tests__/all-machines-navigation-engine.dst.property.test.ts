import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import type {
  NavigationDirectoryRow,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  resolveAllMachinesLocalDirectory,
  resolveAllMachinesLocalDirectoryKey,
  resolveAllMachinesPinMove,
} from "../all-machines-directory-actions";
import {
  AllMachinesNavigationEngine,
  type AllMachinesClock,
  type AllMachinesLocalInfo,
} from "../all-machines-navigation-engine";

type ScheduledTimer = {
  id: number;
  at: number;
  fn: () => void;
};

class VirtualClock implements AllMachinesClock {
  private currentMs: number;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.push({ id, at: this.currentMs + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = Number(handle);
    this.timers = this.timers.filter((t) => t.id !== id);
  }

  advance(deltaMs: number): void {
    const target = this.currentMs + Math.max(0, deltaMs);
    while (true) {
      let nextIdx = -1;
      for (let i = 0; i < this.timers.length; i += 1) {
        if (this.timers[i]!.at <= target) {
          if (nextIdx === -1 || this.timers[i]!.at < this.timers[nextIdx]!.at) {
            nextIdx = i;
          }
        }
      }
      if (nextIdx === -1) break;
      const timer = this.timers.splice(nextIdx, 1)[0]!;
      this.currentMs = Math.max(this.currentMs, timer.at);
      timer.fn();
    }
    this.currentMs = target;
  }

  jumpBackward(deltaMs: number): void {
    this.currentMs -= Math.max(0, deltaMs);
  }
}

function makePeer(
  id: string,
  label: string,
  overrides: Partial<FederationPeerSummary> = {},
): FederationPeerSummary {
  return {
    id,
    label,
    shortLabel: label,
    role: "client",
    status: "connected",
    capabilities: ["thread_navigation", "navigation_thread_filter_v2", "thread_detail"],
    ...overrides,
  };
}

function makeThread(
  id: string,
  patch: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `Thread ${id}`,
    titleSource: "derived",
    createdAt: 100,
    updatedAt: 200,
    linkedDirectories: [{ id: "repo", kind: "local", label: "PwrAgnt", path: "/repo/PwrAgnt" }],
    inbox: { inInbox: false },
    ...patch,
  };
}

function makeDirRow(
  key: string,
  label: string,
  repoKey: string,
  overrides: Partial<NavigationDirectoryRow> = {},
): NavigationDirectoryRow {
  return {
    key,
    kind: "directory",
    label,
    path: `/${label}`,
    repositoryKey: repoKey,
    repositoryKeys: [repoKey],
    counts: { total: 2, active: 1, unread: 1, review: 1 },
    pinnedRootCount: 0,
    unpinnedRootCount: 2,
    launchpadPresent: false,
    ...overrides,
  };
}

function makeGitState(patch: {
  dirtyFiles?: number;
  untrackedFiles?: number;
  unpushedCommits?: number;
}) {
  return {
    dirtyFiles: patch.dirtyFiles ?? 0,
    untrackedFiles: patch.untrackedFiles ?? 0,
    unpushedCommits: patch.unpushedCommits ?? 0,
    dirtyAdditions: 0,
    dirtyDeletions: 0,
  };
}

function makePage(
  query: NavigationQueryRequest["query"],
  data: {
    directories?: NavigationDirectoryRow[];
    entries?: NavigationThreadSummary[];
    total?: number;
    uncommitted?: number;
    unpushed?: number;
  },
): NavigationQueryPage {
  return {
    protocol: 2,
    queryKey: JSON.stringify(query),
    generation: "g1",
    ownerEpoch: "e1",
    countsRevision: "c1",
    coverage: { state: "complete" },
    counts: {
      total: data.total ?? (data.entries?.length ?? 0),
      active: 1,
      unread: 1,
      review: 1,
      threadStates: { active: 1, review: 1 },
      ...(data.uncommitted !== undefined || data.unpushed !== undefined
        ? {
            threadGitStates: {
              uncommitted: data.uncommitted ?? 0,
              unpushed: data.unpushed ?? 0,
              unknown: 0,
            },
          }
        : {}),
    },
    directories: data.directories,
    entries: (data.entries ?? []).map((row, idx) => ({
      orderKey: String(idx).padStart(4, "0"),
      row: {
        ...row,
        ref: { backend: row.source, threadId: row.id },
        rowRevision: `rev-${row.id}`,
        ordinaryChildCount: 0,
        nativeSubAgentGroupPresent: false,
        queueCount: 0,
        queueState: "ready" as const,
      },
      placement: { kind: "root" as const },
    })),
    complete: true,
  };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("AllMachinesNavigationEngine DST & scaling audit", () => {
  const localInfo: AllMachinesLocalInfo = {
    instanceId: "local-m5",
    label: "M5 Max",
    shortLabel: "M5 Max",
  };

  it("scaling: agent event storm on one owner triggers zero queries on unrelated peers and zero double-fetches on equal topology", async () => {
    const clock = new VirtualClock();
    const queryCountByOwner = new Map<string, number>();
    const peers = [makePeer("m2", "M2 Max"), makePeer("m4", "M4 Mini"), makePeer("docker", "Docker")];

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-m5";
        queryCountByOwner.set(ownerId, (queryCountByOwner.get(ownerId) ?? 0) + 1);
        if (req.query.kind === "directory-index") {
          return makePage(req.query, {
            total: 2,
            directories: [
              makeDirRow(`dir:/${ownerId}/app`, "PwrAgnt", "github.com/pwrdrvr/pwragent"),
              // Empty 0-thread directory must NOT trigger a directory page query!
              makeDirRow(`dir:/${ownerId}/empty`, "EmptyRepo", "github.com/pwrdrvr/empty", {
                counts: { total: 0, active: 0, unread: 0, review: 0 },
              }),
            ],
          });
        }
        return makePage(req.query, { entries: [makeThread(`${ownerId}-t1`)] });
      },
    });

    engine.setTopology(localInfo, peers);
    await flushMicrotasks();

    // Each of the 4 owners fetched directory-index (1) + non-empty dir (1) = 2 RPCs. Empty dir skipped!
    expect(queryCountByOwner.get("local-m5")).toBe(2);
    expect(queryCountByOwner.get("m2")).toBe(2);
    expect(queryCountByOwner.get("m4")).toBe(2);
    expect(queryCountByOwner.get("docker")).toBe(2);

    // 20 identical topology pushes must trigger ZERO queries!
    for (let i = 0; i < 20; i += 1) {
      engine.setTopology({ ...localInfo }, peers.map((p) => ({ ...p })));
    }
    await flushMicrotasks();
    expect(queryCountByOwner.get("local-m5")).toBe(2);
    expect(queryCountByOwner.get("m2")).toBe(2);

    // 100 rapid agent events from local-m5 must coalesce into ONE refresh on local-m5
    // and ZERO queries on m2, m4, docker!
    for (let i = 0; i < 100; i += 1) {
      engine.onAgentEvent({ federationTarget: { scope: "local" } });
    }
    clock.advance(300);
    await flushMicrotasks();

    expect(queryCountByOwner.get("local-m5")).toBe(4);
    expect(queryCountByOwner.get("m2")).toBe(2);
    expect(queryCountByOwner.get("m4")).toBe(2);
    expect(queryCountByOwner.get("docker")).toBe(2);

    // Narrowing machineFilter to ["local-m5", "m2"] triggers ZERO queries on any owner
    // (already current for queryEpoch) and excludes m4/docker from future queries.
    engine.setQueryParams({
      browseMode: "directories",
      machineFilter: { include: ["local-m5", "m2"] },
    });
    await flushMicrotasks();
    expect(queryCountByOwner.get("m4")).toBe(2);
    expect(queryCountByOwner.get("docker")).toBe(2);

    // Refreshing now only touches included owners.
    engine.refreshNow();
    await flushMicrotasks();
    expect(queryCountByOwner.get("local-m5")).toBe(6);
    expect(queryCountByOwner.get("m2")).toBe(4);
    expect(queryCountByOwner.get("m4")).toBe(2);
    expect(queryCountByOwner.get("docker")).toBe(2);

    engine.dispose();
  });

  it("DST: noisy local events never starve or cancel a slow remote peer query", async () => {
    const clock = new VirtualClock();
    const pendingRemoteResolvers: Array<() => void> = [];

    const engine = new AllMachinesNavigationEngine({
      clock,
      staleTimeoutMs: 12_000,
      queryPage: (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-m5";
        if (ownerId === "m2") {
          return new Promise<NavigationQueryPage>((resolve) => {
            pendingRemoteResolvers.push(() => {
              if (req.query.kind === "directory-index") {
                resolve(makePage(req.query, {
                  total: 1,
                  directories: [makeDirRow("dir:/m2/app", "PwrAgnt", "github.com/pwrdrvr/pwragent")],
                }));
              } else {
                resolve(makePage(req.query, { entries: [makeThread("m2-slow-1")] }));
              }
            });
          });
        }
        if (req.query.kind === "directory-index") {
          return Promise.resolve(makePage(req.query, {
            total: 1,
            directories: [makeDirRow("dir:/m5/app", "PwrAgnt", "github.com/pwrdrvr/pwragent")],
          }));
        }
        return Promise.resolve(makePage(req.query, { entries: [makeThread("m5-1")] }));
      },
    });

    engine.setTopology(localInfo, [makePeer("m2", "M2 Max")]);
    await flushMicrotasks();

    // Local emits 5 bursts over 5 seconds while m2's index query is still in flight.
    for (let burst = 0; burst < 5; burst += 1) {
      engine.onAgentEvent({ federationTarget: { scope: "local" } });
      clock.advance(1_000);
      await flushMicrotasks();
    }

    // m2's original directory-index query must NOT have been cancelled or re-issued!
    expect(pendingRemoteResolvers).toHaveLength(1);
    pendingRemoteResolvers.shift()!();
    await flushMicrotasks();
    // Now m2's directory page resolves.
    expect(pendingRemoteResolvers).toHaveLength(1);
    pendingRemoteResolvers.shift()!();
    await flushMicrotasks();

    const snap = engine.getSnapshot();
    expect(snap.threads.map((t) => t.id).sort()).toEqual(["m2-slow-1", "m5-1"]);
    expect(snap.staleMachineIds.size).toBe(0);
    engine.dispose();
  });

  it("DST: first-load peer timeout marks peer stale immediately and tolerates backward clock jumps", async () => {
    const clock = new VirtualClock(1_700_000_000_000);
    const engine = new AllMachinesNavigationEngine({
      clock,
      staleTimeoutMs: 5_000,
      queryPage: (req) => {
        if (req.federationTarget?.scope === "remote") {
          return new Promise<NavigationQueryPage>(() => undefined); // never answers
        }
        return Promise.resolve(makePage(req.query, { directories: [], entries: [] }));
      },
    });

    engine.setTopology(localInfo, [makePeer("m2", "M2 Max")]);
    await flushMicrotasks();
    expect(engine.getSnapshot().staleMachineIds.has("m2")).toBe(false);

    // Advance past staleTimeoutMs -> m2 marked stale even on first-ever load!
    clock.advance(5_001);
    await flushMicrotasks();
    expect(engine.getSnapshot().staleMachineIds.has("m2")).toBe(true);
    expect(engine.getSnapshot().machinesById.get("m2")?.status).toBe("stale");

    // Backward NTP clock jump must never produce a negative staleSinceMs.
    clock.jumpBackward(60_000);
    const staleMs = engine.getSnapshot().machinesById.get("m2")?.staleSinceMs ?? -1;
    expect(staleMs).toBeGreaterThanOrEqual(0);
    engine.dispose();
  });

  it("MBT: mixed v2 + older v1 owner sums both owners' filter match counts accurately", async () => {
    const clock = new VirtualClock();
    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-m5";
        if (req.query.kind === "directory-index") {
          if (ownerId === "local-m5") {
            return makePage(req.query, {
              total: 2,
              unpushed: 2,
              directories: [
                makeDirRow("dir:/m5/app", "PwrAgnt", "github.com/pwrdrvr/pwragent", {
                  ...(req.query.threadFilter ? { threadFilterMatchCount: 2 } : {}),
                }),
              ],
            });
          }
          // Older v1 peer: sends no threadFilterMatchCount and no threadGitStates
          return makePage(req.query, {
            total: 2,
            directories: [makeDirRow("dir:/v1/app", "PwrAgnt", "github.com/pwrdrvr/pwragent")],
          });
        }
        if (ownerId === "local-m5") {
          return makePage(req.query, {
            entries: [
              makeThread("m5-1", { gitWorkingState: makeGitState({ unpushedCommits: 2 }) }),
              makeThread("m5-2", { gitWorkingState: makeGitState({ unpushedCommits: 1 }) }),
            ],
          });
        }
        // Older v1 peer returns 2 rows, only 1 of which has unpushedCommits > 0
        return makePage(req.query, {
          entries: [
            makeThread("v1-match", { gitWorkingState: makeGitState({ unpushedCommits: 3 }) }),
            makeThread("v1-clean", { gitWorkingState: makeGitState({}) }),
          ],
        });
      },
    });

    engine.setTopology(localInfo, [
      makePeer("v1-peer", "Old Mac", {
        capabilities: ["thread_navigation", "thread_detail"], // NO navigation_thread_filter_v2
      }),
    ]);
    engine.setQueryParams({
      browseMode: "directories",
      directoryFilter: { git: { include: ["unpushed"] } },
    });
    await flushMicrotasks();

    const snap = engine.getSnapshot();
    expect(snap.threads.map((t) => t.id).sort()).toEqual(["m5-1", "m5-2", "v1-match"]);
    expect(snap.filterMatches?.total).toBe(3);
    expect(snap.hasPartialCounts).toBe(true);
    expect(snap.filterCardNote).toContain("Old Mac");
    engine.dispose();
  });

  it("DST property: randomized fc.scheduler interleavings preserve monotonic fencing, offline eviction, and filter parity", async () => {
    type Op =
      | { kind: "filter"; git?: "uncommitted" | "unpushed" }
      | { kind: "machineFilter"; subset: string[] }
      | { kind: "disconnect"; peerId: string }
      | { kind: "reconnect"; peerId: string }
      | { kind: "agentEvent"; peerId: string }
      | { kind: "advanceClock"; ms: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("filter" as const),
        git: fc.constantFrom(undefined, "uncommitted" as const, "unpushed" as const),
      }),
      fc.record({
        kind: fc.constant("machineFilter" as const),
        subset: fc.subarray(["local-m5", "m2", "m4"]),
      }),
      fc.record({
        kind: fc.constant("disconnect" as const),
        peerId: fc.constantFrom("m2", "m4"),
      }),
      fc.record({
        kind: fc.constant("reconnect" as const),
        peerId: fc.constantFrom("m2", "m4"),
      }),
      fc.record({
        kind: fc.constant("agentEvent" as const),
        peerId: fc.constantFrom("local-m5", "m2", "m4"),
      }),
      fc.record({
        kind: fc.constant("advanceClock" as const),
        ms: fc.constantFrom(100, 300, 15_000),
      }),
    );

    const numRuns = Number(process.env.MBT_RUNS ?? 25);
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 4, maxLength: 16, size: "max" }),
        async (scheduler, ops) => {
          const clock = new VirtualClock();
          const connected = new Set<string>(["m2", "m4"]);
          const buildPeers = (): FederationPeerSummary[] => [
            makePeer("m2", "M2 Max", { status: connected.has("m2") ? "connected" : "disconnected" }),
            makePeer("m4", "M4 Mini", {
              status: connected.has("m4") ? "connected" : "disconnected",
              capabilities: ["thread_navigation", "thread_detail"], // v1 peer
            }),
          ];

          let activeGitFilter: "uncommitted" | "unpushed" | undefined;
          let activeMachineSubset: string[] = [];

          const engine = new AllMachinesNavigationEngine({
            clock,
            queryPage: scheduler.scheduleFunction(async (req: NavigationQueryRequest) => {
              const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-m5";
              const rows: NavigationThreadSummary[] = [
                makeThread(`${ownerId}-dirty`, {
                  gitWorkingState: makeGitState({ dirtyFiles: 1 }),
                }),
                makeThread(`${ownerId}-ahead`, {
                  gitWorkingState: makeGitState({ unpushedCommits: 2 }),
                }),
              ];
              if (req.query.kind === "directory-index") {
                const filterGit = req.query.threadFilter?.git?.include?.[0];
                const matchCount = filterGit ? 1 : undefined;
                return makePage(req.query, {
                  total: rows.length,
                  directories: [
                    makeDirRow(`dir:/${ownerId}/app`, "PwrAgnt", "github.com/pwrdrvr/pwragent", {
                      ...(matchCount !== undefined ? { threadFilterMatchCount: matchCount } : {}),
                    }),
                  ],
                });
              }
              const filterGit = req.query.kind === "directory" ? req.query.threadFilter?.git?.include?.[0] : undefined;
              const filtered = filterGit === "uncommitted"
                ? rows.filter((r) => (r.gitWorkingState?.dirtyFiles ?? 0) > 0)
                : filterGit === "unpushed"
                  ? rows.filter((r) => (r.gitWorkingState?.unpushedCommits ?? 0) > 0)
                  : rows;
              return makePage(req.query, { entries: filtered });
            }),
          });

          engine.setTopology(localInfo, buildPeers());

          const checkInvariants = () => {
            const snap = engine.getSnapshot();
            // Disconnected peers must NEVER appear in active threads!
            for (const row of snap.threads) {
              const ownerId = row.federation?.ref.target.scope === "remote"
                ? row.federation.ref.target.instanceId
                : "local-m5";
              if (ownerId !== "local-m5") {
                expect(connected.has(ownerId)).toBe(true);
              }
              if (activeMachineSubset.length > 0) {
                expect(activeMachineSubset.includes(ownerId)).toBe(true);
              }
              // Under an active git filter, NO stale/unmatching row may ever appear!
              if (activeGitFilter === "uncommitted") {
                expect((row.gitWorkingState?.dirtyFiles ?? 0) > 0).toBe(true);
              } else if (activeGitFilter === "unpushed") {
                expect((row.gitWorkingState?.unpushedCommits ?? 0) > 0).toBe(true);
              }
            }
          };

          for (const op of ops) {
            if (op.kind === "filter") {
              activeGitFilter = op.git;
              engine.setQueryParams({
                browseMode: "directories",
                directoryFilter: op.git ? { git: { include: [op.git] } } : undefined,
                machineFilter: activeMachineSubset.length ? { include: activeMachineSubset } : undefined,
              });
            } else if (op.kind === "machineFilter") {
              activeMachineSubset = op.subset;
              engine.setQueryParams({
                browseMode: "directories",
                directoryFilter: activeGitFilter ? { git: { include: [activeGitFilter] } } : undefined,
                machineFilter: activeMachineSubset.length ? { include: activeMachineSubset } : undefined,
              });
            } else if (op.kind === "disconnect") {
              connected.delete(op.peerId);
              engine.setTopology(localInfo, buildPeers());
            } else if (op.kind === "reconnect") {
              connected.add(op.peerId);
              engine.setTopology(localInfo, buildPeers());
            } else if (op.kind === "agentEvent") {
              engine.onAgentEvent({
                federationTarget: op.peerId === "local-m5"
                  ? { scope: "local" }
                  : { scope: "remote", instanceId: op.peerId },
              });
            } else if (op.kind === "advanceClock") {
              clock.advance(op.ms);
            }

            if (scheduler.count() > 0) {
              await scheduler.waitOne();
            }
            checkInvariants();
          }

          // Drain remaining scheduled tasks cleanly.
          for (let step = 0; step < 200 && scheduler.count() > 0; step += 1) {
            await scheduler.waitOne();
            checkInvariants();
          }
          checkInvariants();
          engine.dispose();
        },
      ),
      { numRuns },
    );
  });

  it("does not leak stale directory threads when switching from Directories to another lens while queries are in flight", async () => {
    const clock = new VirtualClock();
    let holdInbox = false;
    const inboxResolvers: Array<() => void> = [];

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: (req) => {
        if (req.query.kind === "directory-index") {
          return Promise.resolve(makePage(req.query, {
            total: 1,
            directories: [makeDirRow("dir:/m5/app", "PwrAgnt", "github.com/pwrdrvr/pwragent")],
          }));
        }
        if (req.query.kind === "directory") {
          return Promise.resolve(makePage(req.query, { entries: [makeThread("dir-only-thread")] }));
        }
        if (holdInbox) {
          return new Promise<NavigationQueryPage>((resolve) => {
            inboxResolvers.push(() => resolve(makePage(req.query, { entries: [makeThread("inbox-thread")] })));
          });
        }
        return Promise.resolve(makePage(req.query, { entries: [makeThread("inbox-thread")] }));
      },
    });

    engine.setTopology(localInfo, []);
    await flushMicrotasks();
    expect(engine.getSnapshot().threads.map((t) => t.id)).toEqual(["dir-only-thread"]);

    // Switch to inbox while inbox query is still pending: directory thread must NOT leak!
    holdInbox = true;
    engine.setQueryParams({ browseMode: "inbox" });
    await flushMicrotasks();
    expect(engine.getSnapshot().threads).toEqual([]);

    // Once inbox query settles, only the inbox thread appears.
    inboxResolvers.forEach((fn) => fn());
    await flushMicrotasks();
    expect(engine.getSnapshot().threads.map((t) => t.id)).toEqual(["inbox-thread"]);
    engine.dispose();
  });

  it("loads window-local drafts across local and remote owners on the Drafts lens", async () => {
    const clock = new VirtualClock();
    const exactRequests: NavigationQueryRequest[] = [];

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        if (req.query.kind === "directory-index") {
          return makePage(req.query, { total: 2, directories: [] });
        }
        if (req.query.kind === "exact") {
          exactRequests.push(req);
          return makePage(req.query, {
            entries: req.query.identities.map((id) => makeThread(id.threadId)),
          });
        }
        return makePage(req.query, { entries: [] });
      },
    });

    engine.setTopology(localInfo, [makePeer("m2", "M2 Max")]);
    engine.setQueryParams({
      browseMode: "drafts",
      draftIdentities: [
        { backend: "codex", threadId: "local-draft" },
        { backend: "codex", threadId: "remote-draft", ownerInstanceId: "m2" },
      ],
    });
    await flushMicrotasks();

    expect(exactRequests).toHaveLength(2);
    expect(engine.getSnapshot().threads.map((t) => t.id).sort()).toEqual(["local-draft", "remote-draft"]);
    engine.dispose();
  });

  it("preserves per-turn Attention rank order instead of re-sorting running threads by updatedAt", async () => {
    const clock = new VirtualClock();
    let olderTurnUpdatedAt = 100;

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        if (req.query.kind === "directory-index") {
          return makePage(req.query, { total: 2, directories: [] });
        }
        return makePage(req.query, {
          entries: [
            makeThread("newer-turn", { threadStatus: "active", updatedAt: 500 }),
            makeThread("older-turn", { threadStatus: "active", updatedAt: olderTurnUpdatedAt }),
          ],
        });
      },
    });

    engine.setTopology(localInfo, []);
    engine.setQueryParams({ browseMode: "attention", attentionPromoteOnTurnEnd: true });
    await flushMicrotasks();
    expect(engine.getSnapshot().threads.map((t) => t.id)).toEqual(["newer-turn", "older-turn"]);

    // Older active turn streams an update with a much newer updatedAt: its rank MUST NOT jump ahead!
    olderTurnUpdatedAt = 9_999;
    engine.refreshNow();
    await flushMicrotasks();
    expect(engine.getSnapshot().threads.map((t) => t.id)).toEqual(["newer-turn", "older-turn"]);
    engine.dispose();
  });

  it("keeps active >= activeRemote across merged owner and project counts (regression for -8 local active)", async () => {
    const clock = new VirtualClock();
    const peerA = makePeer("peer-a", "M2 Max");
    const peerB = makePeer("peer-b", "M4 Mini");

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-mac";
        if (req.query.kind === "directory-index") {
          if (ownerId === "local-mac") {
            return {
              ...makePage(req.query, {
                total: 2,
                directories: [
                  makeDirRow("dir:local", "PwrAgnt", "github.com/pwrdrvr/pwragent", {
                    pinnedRank: "1",
                    counts: { total: 2, active: 0, unread: 1, review: 1 },
                  }),
                ],
              }),
              counts: { total: 2, active: 0, unread: 1, review: 1 },
            };
          }
          const remoteActive = ownerId === "peer-a" ? 5 : 3;
          return {
            ...makePage(req.query, {
              total: remoteActive,
              directories: [
                makeDirRow(`dir:${ownerId}`, "PwrAgnt", "github.com/pwrdrvr/pwragent", {
                  counts: { total: remoteActive, active: remoteActive, unread: 0, review: 0 },
                }),
              ],
            }),
            counts: { total: remoteActive, active: remoteActive, unread: 0, review: 0 },
          };
        }
        return makePage(req.query, { entries: [] });
      },
    });

    engine.setTopology(localInfo, [peerA, peerB]);
    engine.setQueryParams({ browseMode: "directories" });
    await flushMicrotasks();

    const snap = engine.getSnapshot();
    // 0 local active + 5 + 3 remote active => active = 8, activeRemote = 8, local = active - activeRemote = 0.
    expect(snap.ownerCounts?.active).toBe(8);
    expect(snap.ownerCounts?.activeRemote).toBe(8);
    expect((snap.ownerCounts?.active ?? 0) - (snap.ownerCounts?.activeRemote ?? 0)).toBe(0);

    // Consolidated directory summary carries counts + local pinnedRank for project rail & headers.
    expect(snap.directories).toHaveLength(1);
    expect(snap.directories[0]?.pinnedRank).toBe("1");
    expect(snap.directories[0]?.counts).toMatchObject({
      total: 10,
      active: 8,
      activeRemote: 8,
      review: 1,
    });
    engine.dispose();
  });

  it("loads expanded Directories on demand (even past #25) without fetching collapsed projects or re-fetching directory-index", async () => {
    const clock = new VirtualClock();
    const peer = makePeer("peer-a", "M2 Max");
    const indexCalls: string[] = [];
    const dirCalls: Array<{ owner: string; key: string }> = [];

    const makeManyDirs = (prefix: string) =>
      Array.from({ length: 35 }, (_, idx) => {
        const name = idx === 34 ? "PwrAgnt" : `proj-${String(idx).padStart(2, "0")}`;
        return makeDirRow(`directory:/${prefix}/${name}`, name, `github.com/pwrdrvr/${name.toLowerCase()}`, {
          counts: { total: 2, active: 0, unread: 1, review: 1 },
        });
      });

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-mac";
        if (req.query.kind === "directory-index") {
          indexCalls.push(ownerId);
          return makePage(req.query, { total: 70, directories: makeManyDirs(ownerId) });
        }
        if (req.query.kind === "directory") {
          dirCalls.push({ owner: ownerId, key: req.query.directoryKey });
          return makePage(req.query, {
            entries: [makeThread(`t-${ownerId}-${req.query.directoryKey}`)],
          });
        }
        return makePage(req.query, { entries: [] });
      },
    });

    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [] });
    engine.setTopology(localInfo, [peer]);
    await flushMicrotasks();

    // Collapsed Directories issues ONLY directory-index per owner (zero directory page fan-out).
    expect(indexCalls).toEqual(["local-mac", "peer-a"]);
    expect(dirCalls).toHaveLength(0);

    // Expanding the 35th project ("PwrAgnt") fetches ONLY PwrAgnt across both owners without re-fetching directory-index.
    const pwrAgntKey = "consolidated:repo:github.com/pwrdrvr/pwragnt";
    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [pwrAgntKey] });
    await flushMicrotasks();

    expect(indexCalls).toEqual(["local-mac", "peer-a"]);
    expect(dirCalls).toEqual([
      { owner: "local-mac", key: "directory:/local-mac/PwrAgnt" },
      { owner: "peer-a", key: "directory:/peer-a/PwrAgnt" },
    ]);
    const pwrAgntDir = engine.getSnapshot().directories.find((d) => d.key === pwrAgntKey);
    expect(pwrAgntDir?.threadKeys).toHaveLength(2);
    engine.dispose();
  });

  it("prunes legacy v1 peer directories with zero active/review counts during multi-state active+review filtering", async () => {
    const clock = new VirtualClock();
    const v1Peer = makePeer("peer-v1", "Legacy Peer", {
      capabilities: ["thread_navigation"],
    });
    const fetchedKeys: string[] = [];

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-mac";
        if (req.query.kind === "directory-index") {
          if (ownerId === "local-mac") {
            return makePage(req.query, { total: 0, directories: [] });
          }
          return makePage(req.query, {
            total: 30,
            directories: [
              makeDirRow("dir:idle-1", "IdleOne", "github.com/org/idle1", {
                counts: { total: 10, active: 0, unread: 0, review: 0 },
              }),
              makeDirRow("dir:idle-2", "IdleTwo", "github.com/org/idle2", {
                counts: { total: 10, active: 0, unread: 0, review: 0 },
              }),
              makeDirRow("dir:hot", "HotRepo", "github.com/org/hot", {
                counts: { total: 10, active: 1, unread: 1, review: 1 },
              }),
            ],
          });
        }
        if (req.query.kind === "directory") {
          fetchedKeys.push(req.query.directoryKey);
          return makePage(req.query, {
            entries: [makeThread("hot-1", { threadStatus: "active" })],
          });
        }
        return makePage(req.query, { entries: [] });
      },
    });

    engine.setTopology(localInfo, [v1Peer]);
    engine.setQueryParams({
      browseMode: "directories",
      directoryFilter: { states: { include: ["active", "review"] } },
    });
    await flushMicrotasks();

    // Only dir:hot had active/review > 0; dir:idle-1 and dir:idle-2 were pruned without RPCs.
    expect(fetchedKeys).toEqual(["dir:hot"]);
    engine.dispose();
  });

  it("resolves consolidated directory keys to local owner keys for pin/preference mutations and marks remote-only groups unconfigured", async () => {
    const clock = new VirtualClock();
    const peer = makePeer("peer-a", "M2 Max");

    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (req) => {
        const ownerId = req.federationTarget?.scope === "remote" ? req.federationTarget.instanceId : "local-mac";
        if (req.query.kind === "directory-index") {
          return makePage(req.query, {
            total: 2,
            directories: ownerId === "local-mac"
              ? [makeDirRow("directory:/local/PwrAgnt", "PwrAgnt", "github.com/pwrdrvr/pwragent")]
              : [
                  makeDirRow("directory:/peer/PwrAgnt", "PwrAgnt", "github.com/pwrdrvr/pwragent"),
                  makeDirRow("directory:/peer/RemoteOnly", "RemoteOnly", "github.com/pwrdrvr/remote-only"),
                ],
          });
        }
        return makePage(req.query, { entries: [] });
      },
    });

    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [] });
    engine.setTopology(localInfo, [peer]);
    await flushMicrotasks();

    const snap = engine.getSnapshot();
    const sharedDir = snap.directories.find((d) => d.label === "PwrAgnt")!;
    const remoteOnlyDir = snap.directories.find((d) => d.label === "RemoteOnly")!;

    expect(sharedDir.localAvailability).toBeUndefined();
    expect(remoteOnlyDir.localAvailability).toBe("unconfigured");
    expect(remoteOnlyDir.peerProject).toEqual({
      target: { scope: "remote", instanceId: "peer-a" },
      directoryKey: "directory:/peer/RemoteOnly",
    });

    // Local pin resolution maps consolidated:* -> directory:/local/PwrAgnt and returns undefined for remote-only.
    expect(resolveAllMachinesLocalDirectoryKey(sharedDir.key, snap.consolidatedGroups)).toBe("directory:/local/PwrAgnt");
    expect(resolveAllMachinesLocalDirectoryKey(remoteOnlyDir.key, snap.consolidatedGroups)).toBeUndefined();
    expect(resolveAllMachinesLocalDirectory(sharedDir, snap.consolidatedGroups)?.key).toBe("directory:/local/PwrAgnt");
    expect(resolveAllMachinesLocalDirectory(remoteOnlyDir, snap.consolidatedGroups)).toBeUndefined();
    expect(
      resolveAllMachinesPinMove({ key: sharedDir.key, direction: "up" }, snap.consolidatedGroups),
    ).toEqual({ key: "directory:/local/PwrAgnt", direction: "up" });
    engine.dispose();
  });
});
