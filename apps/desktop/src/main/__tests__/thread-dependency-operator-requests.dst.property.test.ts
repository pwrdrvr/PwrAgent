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
import { invalidatePeerActiveDependencies, type ThreadDependenciesFederationRuntime } from "../app-server/thread-dependencies-federation";
import { OperatorRequestOwner } from "../app-server/thread-dependency-operator-request-owner";
import {
  PEER_CALL_GAP_MS, PEER_CALL_RETRY_MS, PeerCalls, setOperatorRequestScope, threadsWithOperatorRequests,
} from "../app-server/thread-dependency-operator-requests";
import { createSimulatedClock, dstRunCount } from "./helpers/dst-kit";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rule (docs/thread-dependencies.md, "Requests to the operator"): waits live
 * on `rail` and name threads on `tank`. In whatever order replies, hints,
 * events, workspace reads and connection changes land, once everything has
 * settled a standing request shows in exactly one place:
 *
 * - tank connected and able to show requests: on tank's threads, exactly
 *   those a standing wait holds, and on no rail card;
 * - tank connected but older: on rail's cards and rows, one per hold;
 * - tank revoked rail: tank shows nothing of rail's;
 * - rail revoked tank: rail shows its own again.
 *
 * Both sides are the real `OperatorRequestOwner` over the real coordinator
 * and peer listing. The transport, the to-do store and the clock are fakes,
 * and `fc.scheduler` orders every step that crosses one of them.
 */

const RAIL: FederationRemoteTarget = { scope: "remote", instanceId: "rail" };
const TANK: FederationRemoteTarget = { scope: "remote", instanceId: "tank" };
const waiterId = (index: number) => `rail-${index + 1}`;
const WORKERS = ["wagon-1", "wagon-2"] as const;
const BASE: FederationCapability[] = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, "turn_control",
  THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY];

/** What happens to one call: answered, never arrived, or arrived with its answer lost. */
type Fate = "answered" | "lost" | "unanswered";
type Op =
  | { kind: "register"; waiter: number }
  | { kind: "cancel"; waiter: number }
  | { kind: "hold"; waiter: number; worker: number; note: number; operator: boolean }
  | { kind: "markDone"; waiter: number; worker: number }
  | { kind: "connect"; shows: boolean }
  | { kind: "disconnect" | "tankRevokes" | "railRevokes" | "restartRail" | "restartTank" }
  | { kind: "wait"; ms: number }
  | { kind: "run"; steps: number };
type Scenario = { ops: Op[]; fates: Fate[]; events: boolean };
type Scheduler = Pick<fc.Scheduler, "schedule" | "count" | "waitOne">;

/** Runs `task` under the scheduler and reports when nothing is left to run. */
function createSteps(scheduler: Scheduler) {
  let open = 0;
  // Timers fire in order, and only once nothing else is left to run: a gap or
  // a retry is long next to a call.
  const timers: Array<{ at: number; task: () => void }> = [];
  let elapsed = 0;
  const fire = (): boolean => {
    const next = timers.sort((left, right) => left.at - right.at).shift();
    if (next) elapsed = next.at;
    next?.task();
    return next !== undefined;
  };
  const track = (promise: Promise<unknown>): void => {
    open += 1;
    void promise.catch(() => undefined).finally(() => { open -= 1; });
  };
  const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  return {
    track,
    /** Lets started work go on up to its next scheduled step. */
    turn,
    later: (ms: number, task: () => void) => {
      const timer = { at: elapsed + ms, task };
      timers.push(timer);
      return () => { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1); };
    },
    step: <T>(label: string, value: () => T): Promise<T> => scheduler.schedule(Promise.resolve(), label).then(value),
    run: async (steps: number) => {
      for (let index = 0; index < steps; index += 1) {
        if (scheduler.count()) await scheduler.waitOne();
        await turn();
      }
    },
    settle: async () => {
      for (let index = 0, idle = 0; idle < 3 || open; index += 1) {
        if (index > 4_000) throw new Error("The simulation did not settle.");
        if (scheduler.count()) await scheduler.waitOne();
        else if (idle && fire()) idle = 0;
        await turn();
        idle = scheduler.count() ? 0 : idle + 1;
      }
    },
  };
}

function createWorld(scheduler: Scheduler, scenario: Scenario) {
  const steps = createSteps(scheduler);
  const store = new MemoryThreadDependencyStore();
  const cards = new Map<string, { prefix: string; open: boolean; note: string }>();
  const fates = [...scenario.fates];
  const calls = { listings: 0, rowsListed: 0, hints: 0, railEvents: 0, tankEvents: 0 };
  let link = { up: true, shows: true };
  let revokedBy: "tank" | "rail" | undefined;
  let clock = 1_000;

  /** One call over the link that carried it; a dropped link fails it. */
  const call = async <T>(label: string, serve: () => T): Promise<T> => {
    const via = link;
    const fate = fates.shift() ?? "answered";
    if (fate === "lost") return await steps.step(`${label} lost`, () => { throw new Error("lost"); });
    const reply = await steps.step(label, () => {
      if (!via.up) throw new Error("disconnected");
      return serve();
    });
    return await steps.step(`${label} reply`, () => {
      if (fate === "unanswered" || !via.up) throw new Error("no answer");
      return reply;
    });
  };
  const runtimeTo = (peer: FederationRemoteTarget, capabilities: () => FederationCapability[],
    serve: (request: ManageThreadDependenciesRequest) => { dependencies: ThreadDependency[] }): ThreadDependenciesFederationRuntime => ({
    connectedPeerTargets: () => link.up ? [{ target: peer, capabilities: capabilities() }] : [],
    remoteTargetSupportsCapability: (target, capability) => link.up && target.instanceId === peer.instanceId && capabilities().includes(capability),
    remoteBackend: () => ({ manageThreadDependencies: (request) => call(`${peer.instanceId} ${request.action}`, () => serve(request)) }),
  });

  const startTank = () => {
    const runtime = runtimeTo(RAIL, () => BASE, () => {
      const dependencies = store.active();
      calls.listings += 1;
      calls.rowsListed += dependencies.length;
      return { dependencies };
    });
    const owner = new OperatorRequestOwner({
      runtime: () => runtime, localInstanceId: () => "tank", active: () => [], current: () => undefined,
      todos: () => ({ findByDependency: () => undefined, syncDependencyHoldCards: () => undefined }),
      placement: async () => ({}), publish: () => steps.step("tank publish", () => { calls.tankEvents += 1; }), warn: () => undefined, later: steps.later,
    });
    return { runtime, owner };
  };
  const startRail = () => {
    const runtime = runtimeTo(TANK, () => link.shows ? [...BASE, THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY] : BASE, ({ action }) => {
      if (action !== "check_notices") return { dependencies: [] };
      calls.hints += 1;
      if (link.shows) {
        invalidatePeerActiveDependencies(tank.runtime, "rail");
        steps.track(tank.owner.refresh("rail"));
      }
      return { dependencies: [] };
    });
    /** The windows' event also reaches a peer that follows this machine. */
    const publish = async ({ threadId, dependencyId }: { threadId: string; dependencyId: string }) => {
      calls.railEvents += 1;
      const via = link;
      if (!scenario.events || !via.up) return;
      steps.track(steps.step("rail event", () => {
        if (!via.up || !via.shows) return;
        invalidatePeerActiveDependencies(tank.runtime, "rail");
        tank.owner.handlePeerEvent({ backend: "codex", federationTarget: RAIL,
          notification: { method: "thread/dependencies/updated", params: { threadId, dependencyId } } });
      }));
    };
    const owner = new OperatorRequestOwner({
      runtime: () => runtime, localInstanceId: () => "rail", active: () => store.active(),
      current: ({ backend, threadId, id }) => store.get(backend, threadId, id),
      // The to-do service's rules: one card per hold, others withdrawn, withdrawn ones opened again.
      todos: () => ({
        findByDependency: (id) => cards.has(id) ? { id } as never : undefined,
        syncDependencyHoldCards: ({ dependencyPrefix, desired }) => {
          for (const [id, card] of cards) if (card.prefix === dependencyPrefix) card.open = desired.some((want) => want.dependencyId === id);
          for (const { dependencyId, detail } of desired) cards.set(dependencyId, { prefix: dependencyPrefix, open: true, note: detail.split("\n")[0]! });
        },
      }),
      placement: () => steps.step("workspace read", () => ({})), publish, warn: () => undefined, later: steps.later,
    });
    owner.seed(store.active());
    const coordinator = new ThreadDependencyCoordinator({
      store, now: () => ++clock,
      readThread: async () => ({ turns: [], prs: [] }),
      submit: async () => ({ status: "started", turnId: `turn-${++clock}` }),
      changed: async (dependency) => {
        await owner.dependencyChanged(dependency);
        await publish({ threadId: dependency.threadId, dependencyId: dependency.id });
      },
    });
    return { runtime, owner, coordinator };
  };
  let rail = startRail();
  let tank = startTank();
  /** As the federation runtime does: listings are dropped, then each side hears of the change. */
  const transition = (status: "connected" | "disconnected") => {
    invalidatePeerActiveDependencies(tank.runtime, "rail");
    invalidatePeerActiveDependencies(rail.runtime, "tank");
    if (status !== "connected") return;
    steps.track(rail.owner.peerConnected("tank"));
    if (link.shows) steps.track(tank.owner.peerConnected("rail"));
  };
  const drop = () => {
    if (!link.up) return;
    link.up = false;
    transition("disconnected");
  };
  transition("connected");

  const waitOf = (waiter: number) => store.active().find((item) => item.threadId === waiterId(waiter) && item.status === "waiting");
  const apply = async (op: Op): Promise<void> => {
    const { coordinator } = rail;
    switch (op.kind) {
      case "register":
        if (waitOf(op.waiter)) return;
        steps.track(coordinator.manage({ action: "create", backend: "codex", threadId: waiterId(op.waiter), continuation: "Continue.",
          conditions: WORKERS.map((threadId) => ({ backend: "codex" as const, threadId, when: "marked_done" as const, target: TANK })) }, undefined, "agent:rail"));
        return await steps.run(2);
      case "hold": case "markDone": case "cancel": {
        const wait = waitOf(op.waiter);
        if (!wait) return;
        const request = { backend: "codex" as const, threadId: wait.threadId, dependencyId: wait.id };
        const change = op.kind === "cancel" ? { action: "cancel" as const }
          : op.kind === "markDone" ? { action: "mark_done" as const, conditionIndex: op.worker, note: "Done" }
          : { action: "hold" as const, conditionIndex: op.worker, note: `Ask ${op.note}`, ...(op.operator ? { blockedOn: "operator" as const } : {}) };
        steps.track(coordinator.manage({ ...request, ...change }, undefined, "peer:tank"));
        return;
      }
      case "connect":
        if (link.up) return;
        if (op.shows !== link.shows) {
          // Another version of the app is another process.
          await steps.settle();
          tank = startTank();
        }
        revokedBy = undefined;
        link = { up: true, shows: op.shows };
        return transition("connected");
      case "disconnect":
        return drop();
      case "tankRevokes": case "railRevokes": {
        drop();
        revokedBy = op.kind === "tankRevokes" ? "tank" : "rail";
        steps.track(revokedBy === "tank" ? tank.owner.peerRevoked("rail") : rail.owner.peerRevoked("tank"));
        return;
      }
      case "restartRail": case "restartTank": {
        // A process that ended does nothing more, so its work finishes first.
        await steps.settle();
        const { up, shows } = link;
        drop();
        if (op.kind === "restartRail") rail = startRail();
        else tank = startTank();
        if (up) await apply({ kind: "connect", shows });
        return;
      }
      case "wait":
        sim.advance(op.ms);
        return await steps.turn();
      case "run":
        return await steps.run(op.steps);
    }
  };
  const sim = createSimulatedClock();

  /** The oracle: the stored waits, read with none of the code under test. */
  const standing = () => [...store.rows.values()].filter((item) => item.status === "waiting").flatMap((item) => item.evidence
    .filter((entry) => entry.state === "waiting" && entry.hold?.blockedOn === "operator")
    .map((entry) => ({ waiter: item.threadId, worker: entry.condition.threadId, note: entry.hold!.note })));
  const distinct = (values: readonly string[]) => [...new Set(values)].sort();
  const check = () => {
    const holds = standing();
    const tankShows = link.up && link.shows;
    const expected = {
      tank: tankShows ? distinct(holds.map((hold) => hold.worker)) : [],
      // One inbox item per thread and note, on the computer whose thread asks.
      inboxes: tankShows ? distinct(holds.map((hold) => `tank ${hold.worker} ${hold.note}`)) : [],
      railRows: tankShows ? [] : distinct(holds.map((hold) => hold.waiter)),
      railCards: tankShows ? [] : holds.map((hold) => hold.note).sort(),
    };
    const asked = (name: string, { owner }: typeof tank | typeof rail) =>
      owner.scope().requests().map((request) => `${name} ${request.threadId} ${request.note}`);
    const actual = {
      inboxes: [...asked("tank", tank), ...asked("rail", rail)].sort(),
      tank: distinct(tank.owner.scope().threadsHeldByPeers().map((thread) => thread.threadId)),
      railRows: distinct(threadsWithOperatorRequests(store.operatorHeldPrerequisites(), rail.owner.scope()).map((row) => row.threadId)),
      railCards: [...cards.values()].filter((card) => card.open).map((card) => card.note).sort(),
    };
    // The side that was revoked is not told: to it, the other is away.
    if (revokedBy === "tank") expect({ tank: actual.tank }).toEqual({ tank: [] });
    else if (revokedBy === "rail") expect({ ...actual, tank: [], inboxes: [] }).toEqual(expected);
    else expect(actual).toEqual(expected);
  };
  return { apply, settle: steps.settle, check, calls, revoked: () => revokedBy, connected: () => link.up, sim };
}

async function replay(scheduler: Scheduler, scenario: Scenario): Promise<ReturnType<typeof createWorld>["calls"]> {
  const world = createWorld(scheduler, scenario);
  try {
    await world.apply({ kind: "register", waiter: 0 });
    await world.apply({ kind: "register", waiter: 1 });
    for (const op of scenario.ops) await world.apply(op);
    // Away is not an end state: rows keep what was last seen until they meet.
    if (!world.connected() && !world.revoked()) await world.apply({ kind: "connect", shows: true });
    await world.settle();
    world.check();
    return world.calls;
  } finally {
    world.sim.restore();
  }
}

const waiter = fc.nat(1);
const worker = fc.nat(WORKERS.length - 1);
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("register" as const), waiter }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("hold" as const), waiter, worker, note: fc.nat(1), operator: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("markDone" as const), waiter, worker }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), waiter }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("connect" as const), shows: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("disconnect" as const, "tankRevokes" as const, "railRevokes" as const, "restartRail" as const, "restartTank" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(200, 1_500) }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 6 }) }) },
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  ops: fc.array(op, { minLength: 4, maxLength: 24, size: "max" }),
  fates: fc.array(fc.oneof({ weight: 4, arbitrary: fc.constant("answered" as const) },
    { weight: 1, arbitrary: fc.constantFrom("lost" as const, "unanswered" as const) }), { maxLength: 12, size: "max" }),
  events: fc.boolean(),
});

/** For the named cases: runs steps in the order they were scheduled, or the newest first. */
function inOrder(newestFirst = false): Scheduler {
  const queue: Array<() => void> = [];
  return {
    count: () => queue.length,
    waitOne: async () => { (newestFirst ? queue.pop() : queue.shift())?.(); },
    schedule: <T>(task: Promise<T>) => new Promise<T>((resolve, reject) => { queue.push(() => { task.then(resolve, reject); }); }),
  };
}

const ask = (waiter: number, note = 0): Op => ({ kind: "hold", waiter, worker: 0, note, operator: true });

describe("requests to the operator between two machines", () => {
  // The first two calls are the listings when the machines meet; the next is the hint.
  it.each<[string, Fate[]]>([
    ["the hint that a hold was raised is lost", ["answered", "answered", "lost"]],
    ["the hint arrives and both listings it leads to are lost", ["answered", "answered", "answered", "lost", "unanswered"]],
  ])("show a request although %s", async (_name, fates) => {
    await replay(inOrder(), { ops: [{ kind: "run", steps: 8 }, ask(0)], fates, events: false });
  });

  it.each<[string, Op, boolean]>([
    ["withdraw the card of a hold that ends", { kind: "cancel", waiter: 0 }, false],
    ["keep the card of a hold that replaces the first", ask(0, 1), true],
  ])("%s while its thread's workspace is read", async (_name, meanwhile, newestFirst) => {
    await replay(inOrder(newestFirst), { fates: [], events: false,
      ops: [{ kind: "disconnect" }, ask(0), { kind: "connect", shows: false }, meanwhile, { kind: "wait", ms: 0 }] });
  });

  it("cost a few calls however many waits a burst changes, and nothing to announce on a reconnect", async () => {
    const waits = Array.from({ length: 40 }, (_, index) => index);
    const world = createWorld(inOrder(), { ops: [], fates: [], events: true });
    try {
      for (const each of waits) await world.apply({ kind: "register", waiter: each });
      await world.settle();
      const spent = async (ops: readonly Op[]) => {
        const before = { ...world.calls };
        for (const each of ops) await world.apply(each);
        await world.settle();
        world.check();
        return { hints: world.calls.hints - before.hints, listings: world.calls.listings - before.listings, events: world.calls.railEvents - before.railEvents };
      };
      const raised = await spent(waits.map((each) => ask(each)));
      expect(raised.hints + raised.listings).toBeLessThanOrEqual(6);
      expect((await spent([{ kind: "disconnect" }, { kind: "connect", shows: true }])).events).toBe(0);
      const released = await spent(waits.flatMap((each): Op[] => [{ kind: "markDone", waiter: each, worker: 0 }, { kind: "run", steps: 4 }]));
      expect(released.hints + released.listings).toBeLessThanOrEqual(6);
    } finally {
      world.sim.restore();
    }
  });

  it("show each standing request in one place, whatever order things land in", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), scenario, async (scheduler, each) => {
      await replay(scheduler, each);
    }), { numRuns: dstRunCount(15) });
  });
});

it("lists peers once for one read of the rows, however many prerequisites are held on them", () => {
  let listings = 0;
  const owner = new OperatorRequestOwner({
    runtime: () => ({
      connectedPeerTargets: () => {
        listings += 1;
        return [{ target: TANK, capabilities: [...BASE, THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY] }];
      },
      remoteTargetSupportsCapability: () => true, remoteBackend: () => ({}),
    }),
    localInstanceId: () => "rail", active: () => [], current: () => undefined,
    todos: () => ({ findByDependency: () => undefined, syncDependencyHoldCards: () => undefined }),
    placement: async () => ({}), publish: async () => undefined, warn: () => undefined,
  } as ConstructorParameters<typeof OperatorRequestOwner>[0]);
  const held = (count: number, target?: FederationRemoteTarget) => Array.from({ length: count }, (_, index) => ({
    backend: "codex", threadId: `rail-${index}`,
    condition: { backend: "codex" as const, threadId: `worker-${index}`, when: "marked_done" as const, ...target ? { target } : {} },
  }));
  const cost = (rows: ReturnType<typeof held>) => {
    listings = 0;
    setOperatorRequestScope(() => owner.scope());
    try {
      return { rows: threadsWithOperatorRequests(rows).length, listings };
    } finally {
      setOperatorRequestScope(undefined);
    }
  };
  // The peer shows the first ones on its own threads, so no row here does.
  expect([25, 50, 100].map((count) => cost(held(count, TANK)))).toEqual(Array(3).fill({ rows: 0, listings: 1 }));
  expect(cost(held(100))).toEqual({ rows: 100, listings: 0 });
});

describe("calls to one peer", () => {
  function createCalls(answers: boolean[]) {
    const waits: Array<{ ms: number; task: () => void }> = [];
    let made = 0;
    let connected = true;
    const calls = new PeerCalls({
      call: async () => { made += 1; return answers.shift() ?? false; },
      connected: () => connected,
      later: (ms, task) => {
        const wait = { ms, task };
        waits.push(wait);
        return () => { waits.splice(waits.indexOf(wait), 1); };
      },
    });
    const retry = async () => {
      const at = waits.findIndex((wait) => wait.ms !== PEER_CALL_GAP_MS);
      if (at < 0) return undefined;
      const [{ ms, task }] = waits.splice(at, 1) as [typeof waits[number]];
      // The gap after the last call is long over by then.
      for (const gap of waits.splice(0)) gap.task();
      task();
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      return ms;
    };
    return { calls, retry, made: () => made, disconnect: () => { connected = false; } };
  }

  it("are tried further apart while it does not answer, and then left to its next change", async () => {
    const { calls, retry, made } = createCalls([]);
    await calls.request("rail");
    const delays: number[] = [];
    for (let ms = await retry(); ms !== undefined; ms = await retry()) delays.push(ms);
    expect(delays).toEqual([...PEER_CALL_RETRY_MS]);
    expect(made()).toBe(1 + PEER_CALL_RETRY_MS.length);
  });

  it("stop once it answers, goes away or is forgotten", async () => {
    const answered = createCalls([false, true]);
    await answered.calls.request("rail");
    await answered.retry();
    expect(await answered.retry()).toBeUndefined();
    const away = createCalls([]);
    away.disconnect();
    await away.calls.request("rail");
    expect(await away.retry()).toBeUndefined();
    const forgotten = createCalls([]);
    await forgotten.calls.request("rail");
    forgotten.calls.forget("rail");
    expect(await forgotten.retry()).toBeUndefined();
    expect([answered.made(), away.made(), forgotten.made()]).toEqual([2, 1, 1]);
  });

  it("end with the owner, whatever is still out or waiting", async () => {
    const step = fc.oneof(
      { weight: 3, arbitrary: fc.record({ kind: fc.constant("request" as const), peer: fc.constantFrom("rail", "tank") }) },
      { weight: 3, arbitrary: fc.record({ kind: fc.constant("answer" as const), answered: fc.boolean() }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("timer" as const) }) },
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 12 }), fc.array(step, { maxLength: 12 }), async (before, after) => {
      let running = true;
      let made = 0;
      const out: Array<(answered: boolean) => void> = [];
      const timers = new Set<{ ms: number; task: () => void }>();
      const rejections: unknown[] = [];
      const requests: Promise<unknown>[] = [];
      const calls = new PeerCalls({
        call: () => { made += 1; return new Promise((resolve) => { out.push(resolve); }); },
        // As `getDesktopFederationRuntime` does once the owner disposed of it.
        connected: () => { if (!running) throw new Error("The runtime is gone"); return true; },
        later: (ms, task) => {
          const timer = { ms, task };
          timers.add(timer);
          return () => { timers.delete(timer); };
        },
      });
      const take = async (each: (typeof before)[number]) => {
        if (each.kind === "request") requests.push(calls.request(each.peer).catch((error: unknown) => rejections.push(error)));
        else if (each.kind === "answer") out.shift()?.(each.answered);
        else for (const timer of [...timers].slice(0, 1)) { timers.delete(timer); timer.task(); }
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      };
      for (const each of before) await take(each);
      const standing = made;
      calls.stop();
      running = false;
      for (const each of after) await take(each);
      while (out.length) await take({ kind: "answer", answered: false });
      expect([...timers].filter(({ ms }) => ms !== PEER_CALL_GAP_MS), "no retry outlives the owner").toEqual([]);
      while (timers.size) await take({ kind: "timer" });
      await Promise.all(requests);
      expect(rejections).toEqual([]);
      expect(made, "no call starts after the owner").toBe(standing);
    }), { numRuns: 100, examples: [
      // The crash: a read is out when the runtime goes away, and its peer never answers.
      [[{ kind: "request", peer: "rail" }], [{ kind: "answer", answered: false }]],
    ] });
  });
});

/*
 * Rule: the owner disposes its Federation runtime before its app server.
 * Once stopped, an `OperatorRequestOwner` never reads that runtime again,
 * wherever a call to a peer was, and rows still read what it last knew.
 */
describe("an owner that shuts down", () => {
  type Step = "hint" | "refresh" | "event" | "revoke" | "connect" | "answer" | "refuse" | "time";
  const step = fc.constantFrom<Step>("hint", "refresh", "event", "revoke", "connect", "answer", "refuse", "time");

  async function replay(before: Step[], after: Step[]) {
    let gone = false;
    const waits: Array<() => void> = [];
    const calls: Array<PromiseWithResolvers<{ dependencies: ThreadDependency[] }>> = [];
    const rejections: unknown[] = [];
    const rejected = (error: unknown) => { rejections.push(error); };
    process.on("unhandledRejection", rejected);
    const live = <T>(value: T): T => {
      if (gone) throw new Error("The Federation runtime is disposed.");
      return value;
    };
    const runtime: ThreadDependenciesFederationRuntime = {
      connectedPeerTargets: () => live([{ target: RAIL, capabilities: [...BASE, THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY] }]),
      remoteTargetSupportsCapability: () => live(true),
      remoteBackend: () => live({ manageThreadDependencies: () => {
        const call = Promise.withResolvers<{ dependencies: ThreadDependency[] }>();
        calls.push(call);
        return call.promise;
      } }),
    };
    const held = (heldAt: number, instanceId: string): ThreadDependency => {
      const condition = { backend: "codex" as const, threadId: "worker", when: "marked_done" as const, target: { scope: "remote" as const, instanceId } };
      return {
        id: "wait", backend: "codex", threadId: "waiter", mode: "all", status: "waiting", createdAt: 1, updatedAt: heldAt, conditions: [condition],
        evidence: [{ condition, state: "waiting", reason: "held", observedAt: heldAt,
          hold: { note: "Look", blockedOn: "operator", heldBy: "agent:codex", heldAt } }],
      } as unknown as ThreadDependency;
    };
    const owner = new OperatorRequestOwner({
      runtime: () => live(runtime), localInstanceId: () => live("tank"), active: () => [], current: () => undefined,
      todos: () => ({ findByDependency: () => undefined, syncDependencyHoldCards: () => undefined }),
      placement: async () => ({}), publish: async () => undefined, warn: () => undefined,
      later: (_ms, task) => {
        waits.push(task);
        return () => { const at = waits.indexOf(task); if (at >= 0) waits.splice(at, 1); };
      },
    });
    owner.seed([]);
    let holds = 0;
    const settle = async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); }); };
    const take = async (kind: Step) => {
      if (kind === "hint") void owner.dependencyChanged(held(++holds, "rail"));
      else if (kind === "refresh") void owner.refresh("rail");
      else if (kind === "event") {
        owner.handlePeerEvent({ backend: "codex", federationTarget: RAIL,
          notification: { method: "thread/dependencies/updated", params: { threadId: "waiter", dependencyId: "wait" } } });
      } else if (kind === "revoke") void owner.peerRevoked("rail");
      else if (kind === "connect") void owner.peerConnected("rail");
      else if (kind === "answer") calls.shift()?.resolve({ dependencies: [held(++holds, "tank")] });
      else if (kind === "refuse") calls.shift()?.reject(new Error("closed"));
      else for (const wait of waits.splice(0)) wait();
      await settle();
    };
    const rows = () => ({ shown: owner.scope().shownByPeer("rail"), held: owner.scope().threadsHeldByPeers(), asked: owner.scope().requests() });
    try {
      for (const next of before) await take(next);
      const known = rows();
      owner.stop();
      gone = true;
      // Closing the app server stops it again.
      owner.stop();
      const open = calls.length;
      expect(rows()).toEqual(known);
      // Closing the sockets refuses every call that was still open.
      for (const next of [...after, ...Array.from({ length: open }, () => "refuse" as const), "time" as const, "time" as const]) await take(next);
      expect(calls).toHaveLength(0);
      expect(waits).toHaveLength(0);
      rows();
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", rejected);
    }
  }

  it.each<[string, Step[]]>([
    ["a call is open", ["connect"]],
    ["a hint is open", ["hint"]],
    ["a retry waits", ["connect", "refuse"]],
    ["another change waits for the open call", ["connect", "refresh"]],
    ["it knows of a request", ["connect", "answer"]],
  ])("leaves the runtime alone when %s", async (_, before) => {
    await replay(before, []);
  });

  it("leaves the runtime alone at any moment", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 8, size: "max" }), fc.array(step, { maxLength: 4 }), replay),
      { numRuns: dstRunCount(20) });
  });
});
