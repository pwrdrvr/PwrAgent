import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerPendingRequestNotification,
  PendingRequestSubAgentOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  createDeferred,
  createOverlayStoreMock,
  flushAsync,
  MockBackendClient,
  waitForCondition,
} from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/**
 * PWR-286. A Codex native worker has no sidebar row and its transcript window
 * has no approval UI, so a request it raises must wait on the visible thread
 * that owns it (walking nested workers up), and the operator's answer must
 * reach the worker's own request. A request its worker can no longer take
 * (the worker's turn ended, or the worker unloaded) leaves the queue and
 * releases the worker. The owning thread unloading does not end it: Codex
 * keeps the worker waiting and takes the answer later (protocol-captures.md).
 */

type Owner = {
  handleServerRequest(backend: "codex", request: AppServerPendingRequestNotification): Promise<unknown>;
  emit(event: AgentEvent): Promise<void>;
};

type Ask = {
  requestId: string;
  worker: number;
  turnId: string;
  method: "item/commandExecution/requestApproval" | "item/tool/requestUserInput";
  answer: Promise<unknown>;
  /** Its turn ended while it waited, unrouted, on its own worker's thread. */
  turnEnded?: boolean;
};

const APPROVAL = "item/commandExecution/requestApproval" as const;
const USER_INPUT = "item/tool/requestUserInput" as const;

type Step =
  | { kind: "ask"; worker: number; input: boolean }
  | { kind: "answer"; pick: number; decision: "accept" | "decline" }
  | { kind: "endTurn"; worker: number }
  | { kind: "closeWorker"; worker: number }
  | { kind: "closeParent" }
  | { kind: "link"; worker: number }
  | { kind: "settle" };

type Topology = Array<{ parent: number; linked: boolean }>;

const topologyArb: fc.Arbitrary<Topology> = fc.array(fc.tuple(fc.nat(), fc.boolean()), { minLength: 1, maxLength: 4 })
  .map((raw) => raw.map(([value, linked], index) => ({
    // Worker i is spawned by the root (index -1) or an earlier worker. Its
    // link to that parent may only be learned later, as after a restart.
    parent: (value % (index + 1)) - 1,
    linked,
  })));

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("ask" as const), worker: fc.nat(), input: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("answer" as const), pick: fc.nat(), decision: fc.constantFrom("accept" as const, "decline" as const),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("endTurn" as const), worker: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("closeWorker" as const), worker: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("closeParent" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("link" as const), worker: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("settle" as const) }) },
);

function cancelResponse(method: Ask["method"]): unknown {
  return method === USER_INPUT ? { answers: {} } : { decision: "cancel" };
}

let registry: DesktopBackendRegistry;
let owner: Owner;
let overlayStore: ReturnType<typeof createOverlayStoreMock>;
const events: AgentEvent[] = [];
const storeWrites: string[] = [];
let run = 0;

const READ_METHOD = /^(get|read|list|has|find|load|is|count)/;

// Owner host services exist only inside a test, so each test builds its own.
beforeEach(() => {
  events.length = 0;
  storeWrites.length = 0;
  overlayStore = createOverlayStoreMock();
  // Count every store call that is not a read, to compare routed and direct requests.
  const countedStore = new Proxy(overlayStore, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function" || typeof property !== "string" || READ_METHOD.test(property)) return value;
      return (...args: unknown[]) => {
        storeWrites.push(property);
        return (value as (...values: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore: countedStore,
  });
  owner = registry as unknown as Owner;
  registry.onEvent((event) => { events.push(event); });
});

afterEach(async () => {
  await registry.close().catch(() => {});
});

function link(root: string, workers: string[], topology: Topology, worker: number): void {
  const parent = topology[worker]!.parent;
  registryModules(registry).subAgentMonitorService
    .setCodexNativeSubAgentParent(workers[worker]!, parent < 0 ? root : workers[parent]!);
}

function seedTopology(prefix: string, parents: number[]): { root: string; workers: string[] } {
  const root = `${prefix}-root`;
  const workers = parents.map((_, index) => `${prefix}-worker-${index}`);
  const monitor = registryModules(registry).subAgentMonitorService;
  parents.forEach((parent, index) => {
    monitor.setCodexNativeSubAgentParent(workers[index]!, parent < 0 ? root : workers[parent]!);
  });
  return { root, workers };
}

function pendingOn(threadId: string): AppServerPendingRequestNotification[] {
  return registry.listPendingServerRequests()
    .filter(({ backend, notification }) => backend === "codex" && notification.params.threadId === threadId)
    .map(({ notification }) => notification);
}

async function ask(params: { worker: string; turnId: string; requestId: string; input: boolean }): Promise<Ask> {
  const method = params.input ? USER_INPUT : APPROVAL;
  const request: AppServerPendingRequestNotification = params.input
    ? { method, params: {
        threadId: params.worker, turnId: params.turnId, requestId: params.requestId, itemId: `${params.requestId}-item`,
        questions: [{ id: "q", header: "Pick", question: "Which?", isOther: true, isSecret: false, options: null }],
      } }
    : { method, params: {
        threadId: params.worker, turnId: params.turnId, requestId: params.requestId, itemId: `${params.requestId}-item`,
        command: "ls", cwd: "/tmp",
      } };
  const before = events.length;
  const answer = owner.handleServerRequest("codex", request);
  const entry: Ask = { requestId: params.requestId, worker: -1, turnId: params.turnId, method, answer };
  void answer.catch(() => {});
  await waitForCondition(() => events.slice(before).some(({ notification }) =>
    notification.method === method && notification.params.requestId === params.requestId));
  return entry;
}

describe("Codex native sub-agent approvals route to the visible parent thread", () => {
  it("waits every request on a thread with no worker link, shows the newest card, and answers the exact request", async () => {
    await fc.assert(fc.asyncProperty(
      fc.scheduler(),
      topologyArb,
      fc.array(stepArb, { minLength: 1, maxLength: 14 }),
      async (scheduler, topology, steps) => {
        const prefix = `run${++run}`;
        const root = `${prefix}-root`;
        const workers = topology.map((_, index) => `${prefix}-worker-${index}`);
        const linked = topology.map(({ linked }) => linked);
        topology.forEach((entry, index) => { if (entry.linked) link(root, workers, topology, index); });
        // Naming a worker's card is the async seam: let the scheduler choose
        // when each name arrives, against everything else that happens.
        vi.spyOn(registryModules(registry).subAgentMonitorService, "describeCodexNativeSubAgent")
          .mockImplementation(async (threadId) => await scheduler.schedule(
            Promise.resolve({ kind: "codex-native" as const, threadId, label: `name-${threadId}` }),
            `name ${threadId}`,
          ));
        const turnGeneration = workers.map(() => 0);
        const closed = new Set<number>();
        // The model: requests still waiting for the operator.
        const open: Ask[] = [];
        const all: Ask[] = [];
        const withdrawn: Ask[] = [];
        let nextRequest = 0;
        const withdraw = (predicate: (entry: Ask) => boolean, cancelled = true) => {
          for (let index = open.length - 1; index >= 0; index -= 1) {
            if (!predicate(open[index]!)) continue;
            if (cancelled) withdrawn.push(open[index]!);
            open.splice(index, 1);
          }
        };
        // What the renderer shows: each thread's last published card, cleared by its resolution.
        const shown = new Map<string, string>();
        let seen = events.length;
        const observeEvents = () => {
          for (const { notification } of events.slice(seen)) {
            const params = notification.params as { threadId?: string; requestId?: string };
            if (!params.threadId || !params.requestId) continue;
            if (notification.method === APPROVAL || notification.method === USER_INPUT) {
              shown.set(params.threadId, params.requestId);
            } else if (notification.method === "serverRequest/resolved" && shown.get(params.threadId) === params.requestId) {
              shown.delete(params.threadId);
            }
          }
          seen = events.length;
        };
        const settle = async () => {
          await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
          await flushAsync();
        };
        const workerLinked = (threadId: string) => {
          const index = workers.indexOf(threadId);
          return index >= 0 && linked[index]!;
        };
        const cardThreadOf = (requestId: string) => registry.listPendingServerRequests()
          .find(({ notification }) => notification.params.requestId === requestId)?.notification.params.threadId;

        for (const step of steps) {
          if (step.kind === "ask") {
            const worker = step.worker % workers.length;
            // A worker that unloaded asks nothing more; its parent unloading changes nothing.
            if (closed.has(worker)) continue;
            const turnId = `${workers[worker]}-turn-${turnGeneration[worker]}`;
            const requestId = `${prefix}-req-${nextRequest++}`;
            const method = step.input ? USER_INPUT : APPROVAL;
            const answer = owner.handleServerRequest("codex", step.input
              ? { method, params: { threadId: workers[worker]!, turnId, requestId, itemId: `${requestId}-item`,
                  questions: [{ id: "q", header: "Pick", question: "Which?", isOther: true, isSecret: false, options: null }] } }
              : { method, params: { threadId: workers[worker]!, turnId, requestId, itemId: `${requestId}-item`, command: "ls", cwd: "/tmp" } });
            void answer.catch(() => {});
            await waitForCondition(() => cardThreadOf(requestId) !== undefined);
            const entry: Ask = { requestId, worker, turnId, method, answer };
            open.push(entry);
            all.push(entry);
          } else if (step.kind === "answer") {
            if (all.length === 0) continue;
            const target = all[step.pick % all.length]!;
            const response = target.method === USER_INPUT
              ? { answers: { q: { answers: [step.decision] } } }
              : { decision: step.decision };
            const threadId = cardThreadOf(target.requestId) ?? root;
            const submit = registry.submitServerRequest({
              backend: "codex", threadId, turnId: undefined, requestId: target.requestId, response,
            });
            if (open.includes(target)) {
              await submit;
              withdraw((entry) => entry === target, false);
              await expect(target.answer).resolves.toEqual(response);
            } else {
              await expect(submit).rejects.toThrow(/No pending server request/);
            }
          } else if (step.kind === "endTurn") {
            const worker = step.worker % workers.length;
            const turnId = `${workers[worker]}-turn-${turnGeneration[worker]}`;
            turnGeneration[worker]! += 1;
            await owner.emit({ backend: "codex", notification: {
              method: "turn/completed",
              params: { threadId: workers[worker]!, turnId, turn: { id: turnId, status: "interrupted", items: [] } },
            } as unknown as AgentEvent["notification"] });
            // A request parked on its worker's own thread is not yet known to
            // be a worker's, so it outlives the turn as any thread's does,
            // until its worker is linked.
            for (const entry of open) {
              if (entry.worker === worker && entry.turnId === turnId && cardThreadOf(entry.requestId) === workers[worker]) {
                entry.turnEnded = true;
              }
            }
            withdraw((entry) => entry.worker === worker && entry.turnId === turnId && !entry.turnEnded);
          } else if (step.kind === "closeWorker") {
            const worker = step.worker % workers.length;
            closed.add(worker);
            await owner.emit({ backend: "codex", notification: {
              method: "thread/closed", params: { threadId: workers[worker]! },
            } as AgentEvent["notification"] });
            withdraw((entry) => entry.worker === worker);
          } else if (step.kind === "closeParent") {
            await owner.emit({ backend: "codex", notification: {
              method: "thread/closed", params: { threadId: root },
            } as AgentEvent["notification"] });
          } else if (step.kind === "link") {
            const worker = step.worker % workers.length;
            const ended = open.filter((entry) => entry.turnEnded && cardThreadOf(entry.requestId) === workers[worker]);
            linked[worker] = true;
            link(root, workers, topology, worker);
            await flushAsync();
            // Linking shows the parked request was a worker's, and its turn is over.
            withdraw((entry) => ended.includes(entry));
          } else {
            await settle();
          }
          observeEvents();

          // Exactly the open requests are pending, and each is the worker's own.
          expect(registry.listPendingServerRequests()
            .filter(({ notification }) => notification.params.requestId.startsWith(`${prefix}-`))
            .map(({ notification }) => notification.params.requestId).sort())
            .toEqual(open.map(({ requestId }) => requestId).sort());
          for (const entry of open) {
            const threadId = cardThreadOf(entry.requestId)!;
            // No request waits on a thread known to be a worker.
            expect({ requestId: entry.requestId, waitsOnLinkedWorker: workerLinked(threadId) })
              .toEqual({ requestId: entry.requestId, waitsOnLinkedWorker: false });
            // A request away from its worker names that worker.
            if (threadId !== workers[entry.worker]) {
              const card = registry.listPendingServerRequests()
                .find(({ notification }) => notification.params.requestId === entry.requestId)!.notification;
              expect(card.params.subAgent).toMatchObject({ kind: "codex-native", threadId: workers[entry.worker] });
            }
          }
        }

        // Once every name has arrived, each thread shows its newest request.
        await settle();
        observeEvents();
        for (const threadId of [root, ...workers]) {
          expect({ threadId, shown: shown.get(threadId) })
            .toEqual({ threadId, shown: registry.getPendingRequestForThread({ backend: "codex", threadId })?.params.requestId });
        }
        // With every link known, every open request waits on the root.
        const ended = open.filter((entry) => entry.turnEnded);
        topology.forEach((_, index) => { linked[index] = true; link(root, workers, topology, index); });
        await flushAsync();
        await settle();
        withdraw((entry) => ended.includes(entry));
        for (const entry of open) expect({ requestId: entry.requestId, threadId: cardThreadOf(entry.requestId) })
          .toEqual({ requestId: entry.requestId, threadId: root });
        // A withdrawn request released its worker with a cancellation, never a grant.
        for (const entry of withdrawn) {
          await expect(entry.answer).resolves.toEqual(cancelResponse(entry.method));
        }
        // Leave nothing for the next run.
        for (const entry of open) {
          await registry.submitServerRequest({
            backend: "codex", threadId: root, turnId: undefined, requestId: entry.requestId, response: cancelResponse(entry.method) as never,
          });
        }
        vi.restoreAllMocks();
      },
    ), { numRuns: dstRunCount(15) });
  });

  it("keeps a worker's request through its parent's unload and answers it after", async () => {
    // Codex 0.177.4: the parent closed while its worker waited; the worker
    // stayed waitingOnApproval and finished once answered 40 s later.
    const { root, workers } = seedTopology("unload", [-1]);
    const entry = await ask({ worker: workers[0]!, turnId: "unload-turn", requestId: "unload-req", input: false });
    await owner.emit({ backend: "codex", notification: {
      method: "thread/status/changed", params: { threadId: root, status: { type: "notLoaded" } },
    } as unknown as AgentEvent["notification"] });
    await owner.emit({ backend: "codex", notification: {
      method: "thread/closed", params: { threadId: root },
    } as AgentEvent["notification"] });
    expect(pendingOn(root).map(({ params }) => params.requestId)).toEqual(["unload-req"]);
    await registry.submitServerRequest({
      backend: "codex", threadId: root, turnId: undefined, requestId: "unload-req", response: { decision: "accept" },
    });
    await expect(entry.answer).resolves.toEqual({ decision: "accept" });
  });

  it("moves a request asked before its worker's link was known to the parent", async () => {
    const worker = "late-worker";
    const entry = await ask({ worker, turnId: "late-turn", requestId: "late-req", input: false });
    expect(pendingOn(worker).map(({ params }) => params.requestId)).toEqual(["late-req"]);
    registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(worker, "late-root");
    await waitForCondition(() => events.some(({ notification }) => notification.method === APPROVAL
      && notification.params.threadId === "late-root"));
    expect(pendingOn(worker)).toEqual([]);
    expect(pendingOn("late-root")[0]?.params.subAgent).toMatchObject({ kind: "codex-native", threadId: worker });
    expect(events).toContainEqual({ backend: "codex", notification: { method: "serverRequest/resolved",
      params: { threadId: worker, requestId: "late-req" } } });
    await registry.submitServerRequest({
      backend: "codex", threadId: "late-root", turnId: undefined, requestId: "late-req", response: { decision: "decline" },
    });
    await expect(entry.answer).resolves.toEqual({ decision: "decline" });
  });

  it("moves a nested worker's request on to the root when its parent worker's link arrives", async () => {
    const monitor = registryModules(registry).subAgentMonitorService;
    monitor.setCodexNativeSubAgentParent("chain-w2", "chain-w1");
    // chain-w1 has no link yet, so the request waits on it.
    const entry = await ask({ worker: "chain-w2", turnId: "chain-turn", requestId: "chain-req", input: false });
    expect(pendingOn("chain-w1").map(({ params }) => params.requestId)).toEqual(["chain-req"]);
    monitor.setCodexNativeSubAgentParent("chain-w1", "chain-root");
    await waitForCondition(() => pendingOn("chain-root").length === 1);
    expect(pendingOn("chain-w1")).toEqual([]);
    // Its turn ending still withdraws it after the move.
    await owner.emit({ backend: "codex", notification: {
      method: "turn/completed",
      params: { threadId: "chain-w2", turnId: "chain-turn", turn: { id: "chain-turn", status: "interrupted", items: [] } },
    } as unknown as AgentEvent["notification"] });
    await expect(entry.answer).resolves.toEqual({ decision: "cancel" });
    expect(pendingOn("chain-root")).toEqual([]);
  });

  it("withdraws a parked request when its unlinked worker unloads, so a later link moves nothing", async () => {
    // Shrunk counterexample: [ask, closeWorker, link] moved a dead request onto the parent.
    const worker = "gone-worker";
    const entry = await ask({ worker, turnId: "gone-turn", requestId: "gone-req", input: false });
    await owner.emit({ backend: "codex", notification: {
      method: "thread/closed", params: { threadId: worker },
    } as AgentEvent["notification"] });
    await expect(entry.answer).resolves.toEqual({ decision: "cancel" });
    registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(worker, "gone-root");
    await flushAsync();
    expect(pendingOn("gone-root")).toEqual([]);
    expect(pendingOn(worker)).toEqual([]);
  });

  it("cancels a parked request whose turn ended once its worker's link arrives", async () => {
    // Shrunk counterexample: [ask, endTurn, link] moved a request for a finished turn onto the parent.
    const worker = "ended-worker";
    const entry = await ask({ worker, turnId: "ended-turn", requestId: "ended-req", input: false });
    await owner.emit({ backend: "codex", notification: {
      method: "turn/completed",
      params: { threadId: worker, turnId: "ended-turn", turn: { id: "ended-turn", status: "interrupted", items: [] } },
    } as unknown as AgentEvent["notification"] });
    // Not yet known to be a worker's, it outlives the turn as any thread's request does.
    expect(pendingOn(worker).map(({ params }) => params.requestId)).toEqual(["ended-req"]);
    registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent(worker, "ended-root");
    await expect(entry.answer).resolves.toEqual({ decision: "cancel" });
    expect(pendingOn("ended-root")).toEqual([]);
    expect(pendingOn(worker)).toEqual([]);
  });

  it("moves requests parked on many workers without scanning every pending request per link", async () => {
    // Scaling audit: moving P parked requests visited P² map entries (100,
    // 400, 1600, 6400 for P = 10..80) when each link scanned the whole map.
    const parked = 20;
    for (let index = 0; index < parked; index += 1) {
      void owner.handleServerRequest("codex", { method: APPROVAL, params: {
        threadId: `scan-w${index}`, turnId: "scan-turn", requestId: `scan-r${index}`, command: "ls",
      } }).catch(() => {});
    }
    await waitForCondition(() => registry.listPendingServerRequests().length === parked);
    const map = (registry as unknown as { pendingServerRequests: Map<string, unknown> }).pendingServerRequests;
    const iterate = map[Symbol.iterator].bind(map);
    let visited = 0;
    map[Symbol.iterator] = (function* () {
      for (const entry of iterate()) { visited += 1; yield entry; }
    }) as unknown as typeof map[typeof Symbol.iterator];
    const monitor = registryModules(registry).subAgentMonitorService;
    for (let index = 0; index < parked; index += 1) monitor.setCodexNativeSubAgentParent(`scan-w${index}`, "scan-root");
    // A listing relinks the same workers on every refresh.
    for (let index = 0; index < parked; index += 1) monitor.setCodexNativeSubAgentParent(`scan-w${index}`, "scan-root");
    await waitForCondition(() => pendingOn("scan-root").length === parked);
    expect(visited).toBe(0);
  });

  it("routes a request from a worker nested two deep to the root and dispatches Deny to the worker", async () => {
    const { root, workers } = seedTopology("nested", [-1, 0]);
    const entry = await ask({ worker: workers[1]!, turnId: "nested-turn", requestId: "nested-req", input: false });
    expect(pendingOn(root).map(({ params }) => params.requestId)).toEqual(["nested-req"]);
    expect(pendingOn(workers[1]!)).toEqual([]);
    await registry.submitServerRequest({
      backend: "codex", threadId: root, turnId: undefined, requestId: "nested-req", response: { decision: "decline" },
    });
    await expect(entry.answer).resolves.toEqual({ decision: "decline" });
    expect(events).toContainEqual({ backend: "codex", notification: { method: "serverRequest/resolved",
      params: { threadId: root, requestId: "nested-req" } } });
  });

  it("withdraws a worker request when the worker's turn is interrupted", async () => {
    const { root, workers } = seedTopology("interrupt", [-1]);
    const entry = await ask({ worker: workers[0]!, turnId: "interrupt-turn", requestId: "interrupt-req", input: false });
    await owner.emit({ backend: "codex", notification: {
      method: "turn/completed",
      params: { threadId: workers[0]!, turnId: "interrupt-turn", turn: { id: "interrupt-turn", status: "interrupted", items: [] } },
    } as unknown as AgentEvent["notification"] });
    await expect(entry.answer).resolves.toEqual({ decision: "cancel" });
    expect(pendingOn(root)).toEqual([]);
    expect(events).toContainEqual({ backend: "codex", notification: { method: "serverRequest/resolved",
      params: { threadId: root, requestId: "interrupt-req" } } });
  });

  it("leaves a request from a thread that is not a native worker on that thread", async () => {
    // Handoff and instance threads are sidebar threads with their own Attention badge.
    const entry = await ask({ worker: "handoff-child", turnId: "handoff-turn", requestId: "handoff-req", input: false });
    expect(pendingOn("handoff-child").map(({ params }) => params.requestId)).toEqual(["handoff-req"]);
    expect(pendingOn("handoff-child")[0]?.params.subAgent).toBeUndefined();
    await registry.submitServerRequest({
      backend: "codex", threadId: "handoff-child", turnId: undefined, requestId: "handoff-req", response: { decision: "accept" },
    });
    await expect(entry.answer).resolves.toEqual({ decision: "accept" });
  });

  it("waits on the parent for a single worker's approval (shrunk counterexample)", async () => {
    // Pre-fix: [[-1], [ask worker 0, answer]] left the request on the hidden worker thread.
    const { root, workers } = seedTopology("single", [-1]);
    const entry = await ask({ worker: workers[0]!, turnId: "single-turn", requestId: "single-req", input: false });
    expect(pendingOn(root).map(({ params }) => params.requestId)).toEqual(["single-req"]);
    await registry.submitServerRequest({
      backend: "codex", threadId: root, turnId: undefined, requestId: "single-req", response: { decision: "accept" },
    });
    await expect(entry.answer).resolves.toEqual({ decision: "accept" });
  });

  it("names the worker from its sub-agent card", async () => {
    const { root, workers } = seedTopology("named", [-1]);
    await overlayStore.upsertThreadSubAgent({ backend: "codex", threadId: root, subAgent: {
      monitorId: `codex-native:${workers[0]}`, task: "Audit the indexer", status: "blocked",
      createdAt: 1, updatedAt: 1, agentName: "Ramanujan", agentRole: "explorer",
    } as never });
    await ask({ worker: workers[0]!, turnId: "named-turn", requestId: "named-req", input: false });
    expect(pendingOn(root)[0]?.params.subAgent).toEqual({
      kind: "codex-native", threadId: workers[0], label: "Ramanujan", role: "explorer",
    });
  });

  it("writes nothing more to route and answer a worker request than a parent request costs", async () => {
    const { root, workers } = seedTopology("writes", [-1, 0]);
    const cost = async (threadId: string, requestId: string) => {
      const before = storeWrites.length;
      const entry = await ask({ worker: threadId, turnId: `${requestId}-turn`, requestId, input: false });
      await registry.submitServerRequest({
        backend: "codex", threadId: root, turnId: undefined, requestId, response: { decision: "accept" },
      });
      await entry.answer;
      return storeWrites.slice(before);
    };
    const direct = await cost(root, "direct-req");
    const routed = await cost(workers[1]!, "routed-req");
    expect(routed).toEqual(direct);
  });

  it("still declines a managed review's escalation when its child is also a known worker", async () => {
    const { root, workers } = seedTopology("review", [-1]);
    registryModules(registry).turnState.activateReview({
      backend: "codex", parentBackend: "codex", parentThreadId: root, reviewThreadId: workers[0]!,
      createdAt: 1, displayText: "Review", mode: "managed", task: "Review", turnId: "review-turn",
    });
    const answer = owner.handleServerRequest("codex", { method: APPROVAL, params: {
      threadId: workers[0]!, turnId: "review-turn", requestId: "review-req", command: "rm -rf build",
    } });
    await expect(answer).resolves.toEqual({ decision: "decline" });
    expect(pendingOn(root)).toEqual([]);
    expect(pendingOn(workers[0]!)).toEqual([]);
  });

  it("keeps a newer card on top while a worker's card is still being named", async () => {
    const { root, workers } = seedTopology("order", [-1]);
    const naming = createDeferred<PendingRequestSubAgentOrigin>();
    vi.spyOn(registryModules(registry).subAgentMonitorService, "describeCodexNativeSubAgent")
      .mockReturnValueOnce(naming.promise);
    const workerAnswer = owner.handleServerRequest("codex", { method: APPROVAL, params: {
      threadId: workers[0]!, turnId: "order-worker-turn", requestId: "order-worker", command: "ls",
    } });
    void workerAnswer.catch(() => {});
    // The parent asks while the worker's card is still being named.
    const parent = await ask({ worker: root, turnId: "order-root-turn", requestId: "order-parent", input: false });
    naming.resolve({ kind: "codex-native", threadId: workers[0]!, label: "Ramanujan" });
    await flushAsync();
    const publishedOnRoot = () => events
      .filter(({ notification }) => notification.method === APPROVAL && notification.params.threadId === root)
      .map(({ notification }) => notification as AppServerPendingRequestNotification);
    // The card on top is the newest request, as main records it.
    expect(publishedOnRoot().at(-1)?.params.requestId).toBe("order-parent");
    expect(registry.getPendingRequestForThread({ backend: "codex", threadId: root })?.params.requestId)
      .toBe("order-parent");

    await registry.submitServerRequest({
      backend: "codex", threadId: root, turnId: undefined, requestId: "order-parent", response: { decision: "accept" },
    });
    await expect(parent.answer).resolves.toEqual({ decision: "accept" });
    // Answering it brings the worker's card back, named.
    expect(publishedOnRoot().at(-1)?.params).toMatchObject({
      requestId: "order-worker", subAgent: { kind: "codex-native", threadId: workers[0], label: "Ramanujan" },
    });
  });
});
