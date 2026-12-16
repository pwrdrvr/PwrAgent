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

/**
 * PWR-286. A Codex native worker has no sidebar row and its transcript window
 * has no approval UI, so a request it raises must wait on the visible thread
 * that owns it (walking nested workers up), and the operator's answer must
 * reach the worker's own request. A request that can no longer be answered
 * (its worker's turn ended, or the worker or its parent closed) must leave
 * that thread's queue and release the worker.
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
};

const APPROVAL = "item/commandExecution/requestApproval" as const;
const USER_INPUT = "item/tool/requestUserInput" as const;

type Step =
  | { kind: "ask"; worker: number; input: boolean }
  | { kind: "answer"; pick: number; decision: "accept" | "decline" }
  | { kind: "endTurn"; worker: number }
  | { kind: "closeWorker"; worker: number }
  | { kind: "closeParent" };

const topologyArb = fc.array(fc.nat(), { minLength: 1, maxLength: 4 }).map((raw) =>
  // Worker i is spawned by the root (index -1) or an earlier worker.
  raw.map((value, index) => (value % (index + 1)) - 1));

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("ask" as const), worker: fc.nat(), input: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("answer" as const), pick: fc.nat(), decision: fc.constantFrom("accept" as const, "decline" as const),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("endTurn" as const), worker: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("closeWorker" as const), worker: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("closeParent" as const) }) },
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
  it("surfaces every worker request on the root parent and answers the exact originating request", async () => {
    await fc.assert(fc.asyncProperty(topologyArb, fc.array(stepArb, { minLength: 1, maxLength: 12 }), async (parents, steps) => {
      const prefix = `run${++run}`;
      const { root, workers } = seedTopology(prefix, parents);
      const turnGeneration = workers.map(() => 0);
      const closed = new Set<number>();
      let parentClosed = false;
      // The model: requests still waiting for the operator, in arrival order.
      const open: Ask[] = [];
      const all: Ask[] = [];
      let nextRequest = 0;

      const withdrawn: Ask[] = [];
      const withdraw = (predicate: (entry: Ask) => boolean, cancelled = true) => {
        for (let index = open.length - 1; index >= 0; index -= 1) {
          if (!predicate(open[index]!)) continue;
          if (cancelled) withdrawn.push(open[index]!);
          open.splice(index, 1);
        }
      };

      for (const step of steps) {
        if (step.kind === "ask") {
          const worker = step.worker % workers.length;
          // A closed worker or a closed parent raises nothing more.
          if (closed.has(worker) || parentClosed) continue;
          const turnId = `${workers[worker]}-turn-${turnGeneration[worker]}`;
          const entry = await ask({
            worker: workers[worker]!, turnId, requestId: `${prefix}-req-${nextRequest++}`, input: step.input,
          });
          entry.worker = worker;
          open.push(entry);
          all.push(entry);
        } else if (step.kind === "answer") {
          if (all.length === 0) continue;
          const target = all[step.pick % all.length]!;
          const response = target.method === USER_INPUT
            ? { answers: { q: { answers: [step.decision] } } }
            : { decision: step.decision };
          const submit = registry.submitServerRequest({
            backend: "codex", threadId: root, turnId: undefined, requestId: target.requestId, response,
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
          withdraw((entry) => entry.worker === worker && entry.turnId === turnId);
        } else if (step.kind === "closeWorker") {
          const worker = step.worker % workers.length;
          closed.add(worker);
          await owner.emit({ backend: "codex", notification: {
            method: "thread/closed", params: { threadId: workers[worker]! },
          } as AgentEvent["notification"] });
          withdraw((entry) => entry.worker === worker);
        } else {
          parentClosed = true;
          await owner.emit({ backend: "codex", notification: {
            method: "thread/closed", params: { threadId: root },
          } as AgentEvent["notification"] });
          withdraw(() => true);
        }

        // Every open request waits on the root parent, attributed to its worker, in arrival order.
        expect(pendingOn(root).map(({ params }) => params.requestId)).toEqual(open.map(({ requestId }) => requestId));
        for (const notification of pendingOn(root)) {
          const entry = open.find(({ requestId }) => requestId === notification.params.requestId)!;
          expect(notification.params.subAgent).toMatchObject({ kind: "codex-native", threadId: workers[entry.worker] });
        }
        // Nothing waits on a hidden worker thread id.
        for (const worker of workers) expect(pendingOn(worker)).toEqual([]);
        // The parent's visible card is the newest open request.
        expect(registry.getPendingRequestForThread({ backend: "codex", threadId: root })?.params.requestId)
          .toBe(open.at(-1)?.requestId);
      }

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
    }), { numRuns: 20 });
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
