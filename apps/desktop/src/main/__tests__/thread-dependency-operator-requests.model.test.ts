import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY,
  type ManageThreadDependenciesRequest,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import {
  hintPeerRequestChange, invalidatePeerActiveDependencies, readPeerActiveDependencies, type ThreadDependenciesFederationRuntime,
} from "../app-server/thread-dependencies-federation";
import {
  PeerOperatorRequests, PeerRequestHints, PeerRequestSupport, threadsWithOperatorRequests,
} from "../app-server/thread-dependency-operator-requests";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rule (docs/thread-dependencies.md, "Holding a wait open"): waits live on
 * the `rail` machine and name threads on the `tank` machine. Whenever the two
 * are connected and quiet, the tank threads marked as waiting on the operator
 * are exactly those a standing wait holds on them, through repeated holds,
 * several waiters, marks, cancels, disconnects and a restart of either
 * machine. While apart, tank keeps what it last saw. A tank that predates
 * requests marks nothing, and rail keeps the request on its waiting thread:
 * a standing request is always marked on exactly one machine's rows.
 *
 * Each step finishes before the next here. What happens when they overlap is
 * in `thread-dependency-operator-requests.dst.property.test.ts`.
 */

const RAIL: FederationRemoteTarget = { scope: "remote", instanceId: "rail" };
const TANK: FederationRemoteTarget = { scope: "remote", instanceId: "tank" };
const WAITERS = ["rail-1", "rail-2"] as const;
const WORKERS = ["wagon-1", "wagon-2"] as const;

const BASE: FederationCapability[] = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, "turn_control",
  THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY];

/** Calls to a peer rest between each other; here time passes at once. */
const soon = (_ms: number, task: () => void) => {
  queueMicrotask(task);
  return () => undefined;
};

function createWorld(tankShowsRequests: boolean) {
  const tankCaps: FederationCapability[] = tankShowsRequests ? [...BASE, THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY] : BASE;
  let connected = true;
  let clock = 1_000;
  const work = new Set<Promise<unknown>>();
  const track = (promise: Promise<unknown>) => {
    const settled = promise.catch(() => undefined).finally(() => work.delete(settled));
    work.add(settled);
  };
  const quiet = async () => { while (work.size) await Promise.all(work); };
  const store = new MemoryThreadDependencyStore();
  const runtimeTo = (peer: FederationRemoteTarget, capabilities: FederationCapability[],
    serve: (request: ManageThreadDependenciesRequest) => Promise<{ dependencies: ThreadDependency[] }>): ThreadDependenciesFederationRuntime => ({
    connectedPeerTargets: () => connected ? [{ target: peer, capabilities }] : [],
    remoteTargetSupportsCapability: (target, capability) => connected && target.instanceId === peer.instanceId && capabilities.includes(capability),
    remoteBackend: () => ({ manageThreadDependencies: async (request) => {
      if (!connected) throw new Error("disconnected");
      return await serve(request);
    } }),
  });

  const published: string[] = [];
  const startTank = () => {
    const toRail = runtimeTo(RAIL, BASE, async () => ({ dependencies: rail.coordinator.active() }));
    const requests = new PeerOperatorRequests({
      localInstanceId: () => "tank", read: (instanceId) => readPeerActiveDependencies(toRail, instanceId),
      changed: (threads) => { published.push(...threads.map((thread) => thread.threadId)); }, later: soon,
    });
    return { toRail, requests };
  };
  const startRail = () => {
    const toTank = runtimeTo(TANK, tankCaps, async (request) => {
      if (request.action === "check_notices" && tankShowsRequests) {
        invalidatePeerActiveDependencies(tank.toRail, "rail");
        track(tank.requests.refresh("rail"));
      }
      return { dependencies: [] };
    });
    const hints = new PeerRequestHints(store.active());
    const support = new PeerRequestSupport(() => toTank.connectedPeerTargets()
      .map(({ target, capabilities }) => ({ instanceId: target.instanceId, supported: capabilities.includes(THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY) })));
    const coordinator = new ThreadDependencyCoordinator({
      store, now: () => ++clock,
      readThread: async () => ({ turns: [], prs: [] }),
      submit: async () => ({ status: "started", turnId: `turn-${++clock}` }),
      changed: async (dependency) => { for (const change of hints.changed(dependency)) track(hintPeerRequestChange(toTank, change, "rail")); },
    });
    return { coordinator, support };
  };
  let rail = startRail();
  let tank = startTank();
  const meet = () => {
    invalidatePeerActiveDependencies(tank.toRail, "rail");
    if (tankShowsRequests) track(tank.requests.refresh("rail"));
  };
  return {
    store, published, quiet,
    rail: () => rail, tank: () => tank,
    connect: () => { if (!connected) { connected = true; meet(); } },
    disconnect: () => { connected = false; },
    restartRail: () => { rail = startRail(); if (connected) meet(); },
    restartTank: () => { tank = startTank(); if (connected) meet(); },
    isConnected: () => connected,
    railRows: () => threadsWithOperatorRequests(store.operatorHeldPrerequisites(),
      { shownByPeer: (id) => rail.support.has(id), threadsHeldByPeers: () => [] }).map((row) => row.threadId).sort(),
    tankRows: () => tank.requests.threads().map((row) => row.threadId).sort(),
  };
}

type World = ReturnType<typeof createWorld>;
type Op =
  | { kind: "register"; waiter: number; }
  | { kind: "hold"; waiter: number; worker: number; note: number; operator: boolean }
  | { kind: "markDone"; waiter: number; worker: number }
  | { kind: "cancel"; waiter: number }
  | { kind: "connect" | "disconnect" | "restartRail" | "restartTank" };

const waitOf = (world: World, waiter: number) =>
  world.store.active().find((item) => item.threadId === WAITERS[waiter] && item.status === "waiting");

async function run(world: World, op: Op): Promise<void> {
  const { coordinator } = world.rail();
  if (op.kind === "register") {
    if (waitOf(world, op.waiter)) return;
    await coordinator.manage({ action: "create", backend: "codex", threadId: WAITERS[op.waiter]!, continuation: "Continue.",
      conditions: WORKERS.map((threadId) => ({ backend: "codex" as const, threadId, when: "marked_done" as const, target: TANK })) }, undefined, "agent:rail");
    return;
  }
  if (op.kind === "hold" || op.kind === "markDone") {
    const wait = waitOf(world, op.waiter);
    if (!wait) return;
    await coordinator.manage({ action: op.kind === "hold" ? "hold" : "mark_done", backend: "codex", threadId: wait.threadId,
      dependencyId: wait.id, conditionIndex: op.worker, note: op.kind === "hold" ? `Ask ${op.note}` : "Done",
      ...(op.kind === "hold" && op.operator ? { blockedOn: "operator" as const } : {}) }, undefined, "peer:tank").catch(() => undefined);
    return;
  }
  if (op.kind === "cancel") {
    const wait = waitOf(world, op.waiter);
    if (wait) await coordinator.manage({ action: "cancel", backend: "codex", threadId: wait.threadId, dependencyId: wait.id });
    return;
  }
  world[op.kind]();
}

/** The oracle: read the stored waits directly, with none of the code under test. */
function standing(world: World): { workers: string[]; waiters: string[] } {
  const workers = new Set<string>();
  const waiters = new Set<string>();
  for (const item of world.store.rows.values()) {
    if (item.status !== "waiting") continue;
    for (const entry of item.evidence) {
      if (entry.state !== "waiting" || entry.hold?.blockedOn !== "operator") continue;
      workers.add(entry.condition.threadId);
      waiters.add(item.threadId);
    }
  }
  return { workers: [...workers].sort(), waiters: [...waiters].sort() };
}

async function replay(ops: readonly Op[], tankShowsRequests: boolean): Promise<World> {
  const world = createWorld(tankShowsRequests);
  let lastSeen: string[] = [];
  for (const [step, op] of ops.entries()) {
    await run(world, op);
    await world.quiet();
    const label = `${step} ${JSON.stringify(op)}`;
    const { workers, waiters } = standing(world);
    if (!tankShowsRequests) {
      expect(world.tankRows(), `${label}: older tank`).toEqual([]);
      expect(world.railRows(), `${label}: rail keeps the request`).toEqual(waiters);
      continue;
    }
    if (op.kind === "restartTank") lastSeen = [];
    if (world.isConnected()) lastSeen = workers;
    expect(world.tankRows(), `${label}: tank rows`).toEqual(lastSeen);
    // Rail marks its own row only before it has ever met tank since it started.
    if (world.isConnected()) expect(world.railRows(), `${label}: rail rows`).toEqual([]);
  }
  return world;
}

const waiter = fc.nat(WAITERS.length - 1);
const worker = fc.nat(WORKERS.length - 1);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("register" as const), waiter }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("hold" as const), waiter, worker, note: fc.nat(1), operator: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("markDone" as const), waiter, worker }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), waiter }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("connect" as const, "disconnect" as const, "restartRail" as const, "restartTank" as const) }) },
);

describe("requests from a peer's waits", () => {
  const held: Op[] = [
    { kind: "register", waiter: 0 }, { kind: "register", waiter: 1 },
    { kind: "hold", waiter: 0, worker: 0, note: 0, operator: true }, { kind: "hold", waiter: 1, worker: 0, note: 0, operator: true },
  ];

  it("keeps one thread marked while either of two waiters is held, and clears it with the last", async () => {
    const world = await replay([...held, { kind: "markDone", waiter: 0, worker: 0 }], true);
    expect(world.tankRows()).toEqual(["wagon-1"]);
    await run(world, { kind: "cancel", waiter: 1 });
    await world.quiet();
    expect(world.tankRows()).toEqual([]);
  });

  it("tells tank when a hold that predates rail's restart ends", async () => {
    await replay([...held.slice(0, 3), { kind: "restartRail" }, { kind: "markDone", waiter: 0, worker: 0 }], true);
  });

  it("finds the request again after tank restarts, and a change made while apart", async () => {
    await replay([...held, { kind: "restartTank" }, { kind: "disconnect" }, { kind: "markDone", waiter: 0, worker: 0 },
      { kind: "cancel", waiter: 1 }, { kind: "connect" }], true);
  });

  it("announces a repeated hold once and nothing for an unchanged reading", async () => {
    const world = await replay(held.slice(0, 3), true);
    expect(world.published).toEqual(["wagon-1"]);
    await run(world, { kind: "hold", waiter: 0, worker: 0, note: 0, operator: true });
    await world.tank().requests.refresh("rail");
    await world.quiet();
    expect(world.published).toEqual(["wagon-1"]);
    await run(world, { kind: "hold", waiter: 0, worker: 0, note: 1, operator: true });
    await world.quiet();
    expect(world.published).toEqual(["wagon-1", "wagon-1"]);
  });

  it("keeps a request when a connected peer does not answer", async () => {
    const answers: Array<ThreadDependency[] | undefined> = [];
    const world = await replay(held, true);
    answers.push(world.store.active(), undefined);
    const requests = new PeerOperatorRequests({ localInstanceId: () => "tank", read: async () => answers.shift(), changed: () => undefined });
    await requests.refresh("rail");
    await requests.refresh("rail");
    expect(requests.threads().map((row) => row.threadId)).toEqual(["wagon-1"]);
    expect(requests.lastSeen(new Set()).map(({ owner }) => owner.instanceId)).toEqual(["rail", "rail"]);
    expect(requests.lastSeen(new Set(["rail"]))).toEqual([]);
    await requests.forget("rail");
    expect(requests.threads()).toEqual([]);
  });

  it("gives a revoked peer's request back to the waiting thread", () => {
    const peers = [{ instanceId: "tank", supported: true }];
    const support = new PeerRequestSupport(() => peers);
    const held = [{ backend: "codex", threadId: "rail-1",
      condition: { backend: "codex" as const, threadId: "wagon-1", when: "marked_done" as const, target: TANK } }];
    const rows = () => threadsWithOperatorRequests(held, { shownByPeer: (id) => support.has(id), threadsHeldByPeers: () => [] });
    expect(rows()).toEqual([]);
    peers.length = 0;
    expect(rows(), "a disconnected peer keeps it").toEqual([]);
    support.forget("tank");
    expect(rows().map((row) => row.threadId)).toEqual(["rail-1"]);
  });

  it("reports a reading it cannot apply instead of rejecting", async () => {
    const world = await replay(held, true);
    const failed: unknown[] = [];
    const requests = new PeerOperatorRequests({ localInstanceId: () => "tank", read: async () => world.store.active(),
      changed: () => { throw new Error("closing"); }, failed: (error) => failed.push(error) });
    await expect(requests.refresh("rail")).resolves.toBeUndefined();
    expect(failed).toHaveLength(1);
  });

  it("marks exactly the threads standing waits hold on the operator", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 30, size: "max" }), async (ops) => { await replay(ops, true); }), { numRuns: 60 });
  });

  it("leaves the request on the waiting thread for a peer that predates requests", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 20, size: "max" }), async (ops) => { await replay(ops, false); }), { numRuns: 30 });
  });
});
