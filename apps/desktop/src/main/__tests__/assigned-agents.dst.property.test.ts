import fc from "fast-check";
import { expect, it } from "vitest";
import { AssignedAgentService, taskLineage, type AssignedAgentRegistry } from "@pwragent/owner-core/assigned-agent-service";
import { taskKey, type AssignedAgent, type TaskActor, type TaskEdge } from "@pwragent/shared/assigned-agents";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = (threadId: string) => ({ backend: "codex" as const, threadId });

async function race(mode: AssignedAgent["mode"], events: string[], scheduler: fc.Scheduler) {
  const role: AssignedAgent = {
    slug: "lead", id: "1", name: "Lead", scope: "profile", description: "", mode,
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
  };
  let sequence = 0;
  const tickets = new Set<number>();
  const registry: AssignedAgentRegistry = {
    get: () => ({ ...role }),
    enqueue: () => { tickets.add(++sequence); return sequence; },
    release: (id) => { tickets.delete(id); },
    first: (_, ticket) => tickets.values().next().value === ticket,
    bind: (_, ref) => { role.activeSingletonThreadRef = ref; },
  };
  const owners = [new AssignedAgentService(registry), new AssignedAgentService(registry)];
  const clock = createSimulatedClock();
  const barrier = () => scheduler.schedule(Promise.resolve());
  const seen: [number, string][] = [];
  let created = 0;
  let busy = false;
  const results = Promise.allSettled(events.map((event, index) => owners[index % 2]!.dispatch("lead", undefined, {
    wait: barrier, prepare: barrier,
    active: async () => { await barrier(); return event !== "archive" && event !== "delete"; },
    busy: () => busy,
    create: async () => { await barrier(); return thread(String(++created)); },
    run: async (_, ref) => {
      if (mode === "singleton") busy = true;
      seen.push([index, ref.threadId]);
      await barrier();
      clock.advance(1);
      busy = false;
      if (event === "fail") throw new Error("refused");
      return { ...ref, text: String(index) };
    },
  }, new AbortController().signal)));
  let done = false;
  void results.then(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  expect((await results).map((r) => r.status)).toEqual(events.map((e) => e === "fail" ? "rejected" : "fulfilled"));
  expect(tickets.size).toBe(0);
  if (mode === "isolated") {
    expect(new Set(seen.map(([, id]) => id)).size).toBe(events.length);
  } else {
    let expected = 0;
    expect(seen).toEqual(events.map((event, index) => {
      if (!index || event === "archive" || event === "delete") expected++;
      return [index, String(expected)];
    }));
  }
}

it("serializes two owners through failures and replacement and gives every isolated task its own thread", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("singleton" as const, "isolated" as const),
    fc.array(fc.constantFrom("ok", "fail", "archive", "delete"), { minLength: 2, maxLength: 6 }),
    (scheduler, mode, events) => race(mode, events, scheduler)), { numRuns: dstRunCount(20) });
});

it("never skips a waiting dispatch when a predecessor fails or is archived", async () => {
  await race("singleton", ["ok", "fail", "archive", "ok", "delete", "ok"], fc.sample(fc.scheduler(), 1)[0]!);
});

it("totals reachable tasks once in integer micros, regardless of shared workers, duplicate edges, cycles or orphans", () => {
  fc.assert(fc.property(fc.array(fc.nat(1000000), { minLength: 1, maxLength: 80 }), (amounts) => {
    const root = thread("root");
    const nodes: TaskActor[] = [root];
    const edges: TaskEdge[] = [];
    const edge = (parent: TaskActor, child: TaskActor) => ({ parent, child, title: "test", status: "done", startedAt: 0 });
    for (const [index, value] of amounts.entries()) {
      const child = { ...thread(String(value % 4)), turnId: String(index) };
      edges.push(edge(nodes[value % nodes.length]!, child));
      nodes.push(child);
    }
    edges.push(edge(nodes.at(-1)!, root), edge(thread("orphan"), thread("lost")));
    const costs = new Map(nodes.map((node, index) => [taskKey(node), { micros: amounts[index - 1] ?? 1 }]));
    let reads = 0;
    const tree = taskLineage(root, "root", [...edges, ...edges].reverse(), 1, (tasks) => {
      reads++;
      expect(tasks).toHaveLength(nodes.length);
      return costs;
    });
    expect(reads).toBe(1);
    expect(tree.tasks).toBe(nodes.length);
    expect(tree.agents).toBe(new Set(nodes.map(({ threadId }) => threadId)).size);
    expect(tree.totalCostMicros).toBe(amounts.reduce((sum, value) => sum + value, 1));
  }), { numRuns: dstRunCount(50) });
});

it("an orphan handoff cannot hide the reachable dispatch of the same thread", () => {
  const root = thread("root");
  const worker = thread("worker");
  const edge = { title: "Task", startedAt: 0, status: "completed" };
  const tree = taskLineage(root, "root", [
    { ...edge, parent: root, child: { ...worker, turnId: "one" } },
    { ...edge, parent: thread("orphan"), child: worker },
  ], 1, () => new Map());
  expect(tree.tasks).toBe(2);
});

it("retains admission when a competing start claims a previously idle singleton", async () => {
  const agent: AssignedAgent = {
    slug: "lead", id: "1", name: "Lead", scope: "profile", description: "", mode: "singleton",
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
    activeSingletonThreadRef: thread("bound"),
  };
  const events: string[] = [];
  const service = new AssignedAgentService({
    get: () => agent, enqueue: () => 1, release: () => events.push("released"), first: () => true,
    bind: () => { throw new Error("Unexpected rebind"); },
  });
  const result = await service.dispatch("lead", undefined, {
    prepare: async () => {}, active: async () => true, busy: () => false,
    wait: async () => { events.push("wait"); }, create: async () => { throw new Error("Unexpected create"); },
    run: async (_, ref) => {
      events.push("start");
      if (events.length === 1) return "busy" as const;
      return { ...ref, turnId: "accepted", text: "OK" };
    },
  }, new AbortController().signal);
  expect(result).toMatchObject({ turnId: "accepted" });
  expect(events).toEqual(["start", "wait", "start", "released"]);
});

it("checks the profile queue only once per uncontended local admission", async () => {
  const role: AssignedAgent = {
    slug: "lead", id: "1", name: "Lead", scope: "profile", description: "", mode: "singleton",
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
  };
  let ticket = 0;
  let current = 1;
  let checks = 0;
  const service = new AssignedAgentService({
    get: () => role, enqueue: () => ++ticket,
    first: (_, id) => { checks++; return id === current; },
    release: () => { current++; },
    bind: (_, ref) => { role.activeSingletonThreadRef = ref; },
  });
  await Promise.all(Array.from({ length: 16 }, () => service.dispatch("lead", undefined, {
    prepare: async () => {}, busy: () => false, active: async () => true, wait: async () => {},
    create: async () => thread("bound"), run: async (_, ref) => ({ ...ref, text: "ok" }),
  }, new AbortController().signal)));
  expect(checks).toBe(16);
});

it("cancels a local middle waiter promptly without letting its successor pass the running owner", async () => {
  const agent: AssignedAgent = {
    slug: "lead", id: "1", name: "Lead", scope: "profile", description: "", mode: "singleton",
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
  };
  const tickets = new Set<number>();
  let count = 0;
  const service = new AssignedAgentService({
    get: () => agent, enqueue: () => { tickets.add(++count); return count; },
    release: (id) => { tickets.delete(id); },
    first: (_, id) => tickets.values().next().value === id,
    bind: (_, ref) => { agent.activeSingletonThreadRef = ref; },
  });
  const gate = Promise.withResolvers<void>();
  const calls: number[] = [];
  const middle = new AbortController();
  const run = (id: number, signal = new AbortController().signal) => service.dispatch("lead", undefined, {
    prepare: async () => {}, active: async () => true, busy: () => false,
    wait: async () => { throw new Error("Successor lost its local predecessor"); },
    create: async () => thread("bound"),
    run: async (_, ref) => {
      calls.push(id);
      await gate.promise;
      return { ...ref, text: String(id) };
    },
  }, signal);
  const first = run(1);
  const cancelled = run(2, middle.signal).catch((error: Error) => error.message);
  const last = run(3);
  middle.abort(new Error("cancel queued"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect.soft([...tickets]).toEqual([1, 3]);
  expect.soft(calls).toEqual([1]);
  gate.resolve();
  await Promise.all([first, last]);
  expect(await cancelled).toBe("cancel queued");
  expect(calls).toEqual([1, 3]);
});

it("keeps failures, live tasks and their parents in focus while totals cover the full tree", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("completed", "failed", "running", "cancelled"),
    { minLength: 5, maxLength: 50 }), (statuses) => {
    const root = thread("root");
    const edges: TaskEdge[] = statuses.map((status, index) => ({
      parent: index < 2 ? root : thread(String(Math.floor(index / 2) - 1)),
      child: thread(String(index)), title: "Review", status, startedAt: index,
    }));
    const priority = edges.filter((edge) => ["failed", "running"].includes(edge.status));
    const tree = taskLineage(root, "Root", edges, 51, (tasks) =>
      new Map(tasks.map((ref) => [taskKey(ref), { micros: 1 }])), { limit: priority.length + 1 });
    const seen = new Set<string>();
    const stack = [tree.root];
    while (stack.length) {
      const node = stack.pop()!;
      if (node.parentNodeId) expect(seen.has(node.parentNodeId)).toBe(true);
      seen.add(node.nodeId);
      stack.push(...node.children);
    }
    expect(priority.every(({ child }) => seen.has(taskKey(child)))).toBe(true);
    expect(tree.truncated).toBe(seen.size !== edges.length + 1);
    expect(tree.root.subtreeTasks).toBe(edges.length + 1);
    expect(tree.root.subtreeCostMicros).toBe(edges.length + 1);
    expect(tree.root.subtreeFailed).toBe(statuses.filter((s) => s === "failed").length);
    expect(tree.root.subtreeLive).toBe(statuses.filter((s) => s === "running").length);
  }), { numRuns: dstRunCount(20) });
});

it("bounds the first response for wide workflow runs, including late failures in exact run totals", () => {
  for (const size of [250, 500, 1000]) {
    const root = thread("root");
    const edges = Array.from({ length: size }, (_, index) => ({
      parent: root, child: thread(String(index)), title: "Review", startedAt: index,
      workflow: { slug: "ship", nodeId: "review", runId: "run" },
      status: index === 0 ? "failed" : index === 1 ? "running" : "completed",
    }));
    const tree = taskLineage(root, "Root", edges, size, (tasks) =>
      new Map(tasks.map((ref) => [taskKey(ref), { micros: 3 }])), { limit: 100 });
    expect.soft(tree.root.children).toHaveLength(99);
    expect(tree.root.children.map((node) => node.threadRef.threadId)).toEqual(expect.arrayContaining(["0", "1", String(size - 1)]));
    expect(tree).toMatchObject({ truncated: true, partial: false, tasks: size + 1, totalCostMicros: (size + 1) * 3,
      failed: 1, live: 1, runs: [{ runId: "run", tasks: size, costMicros: size * 3, failed: 1, live: 1 }] });
  }
});

it("never retries an isolated dispatch in a thread claimed by competing work", async () => {
  const agent: AssignedAgent = {
    slug: "review", id: "1", name: "Review", scope: "profile", description: "", mode: "isolated",
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
  };
  const unexpected = (): never => { throw new Error("Isolated workers do not use singleton tickets"); };
  const service = new AssignedAgentService({
    get: () => agent, enqueue: unexpected, first: unexpected, release: unexpected, bind: unexpected,
  });
  let created = 0;
  const attempts: string[] = [];
  const result = await service.dispatch("review", undefined, {
    prepare: async () => {}, active: async () => true, busy: () => false, wait: async () => {},
    create: async () => thread("worker-" + ++created),
    run: async (_, ref) => {
      attempts.push(ref.threadId);
      if (attempts.length === 1) return "busy";
      return { ...ref, turnId: "accepted", text: "OK" };
    },
  }, new AbortController().signal);
  expect(attempts).toEqual(["worker-1", "worker-2"]);
  expect(result.threadId).toBe("worker-2");
});

it.each(["singleton", "isolated"] as const)("pausing a %s role prevents admission before any side effect", async (mode) => {
  const role: AssignedAgent = {
    slug: "lead", id: "1", name: "Lead", scope: "profile", description: "", mode, paused: true,
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
  };
  const unexpected = (): never => { throw new Error("Side effect before admission"); };
  const service = new AssignedAgentService({
    get: () => role, enqueue: unexpected, release: unexpected, first: unexpected, bind: unexpected,
  });
  await expect(service.dispatch(role.slug, undefined, {
    prepare: unexpected, active: unexpected, busy: unexpected, wait: unexpected, create: unexpected, run: unexpected,
  }, new AbortController().signal)).rejects.toThrow("Assigned agent is paused");
});

it.each(["prepare", "create", "busy wait"] as const)("rejects a superseded isolated dispatch after %s", async cut => {
  const unexpected = (): never => { throw new Error("Isolated workers do not use singleton tickets"); };
  for (const change of ["pause", "edit", "replace", "delete"] as const) {
    const original: AssignedAgent = {
      slug: "review", id: "1", name: "Review", scope: "profile", description: "", mode: "isolated",
      defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", updatedAt: 1, createdAt: 1,
    };
    let current: AssignedAgent | undefined = original;
    const changeRole = () => {
      current = change === "delete" ? undefined
        : change === "replace" ? { ...original, id: "2" }
          : { ...original, paused: change === "pause", updatedAt: 2 };
    };
    const service = new AssignedAgentService({
      get: () => current, enqueue: unexpected, first: unexpected, release: unexpected, bind: unexpected,
    });
    const calls: string[] = [];
    const dispatch = service.dispatch(original.slug, undefined, {
      prepare: async () => { if (cut === "prepare") changeRole(); },
      active: async () => true, busy: () => false,
      wait: async () => { changeRole(); },
      create: async () => {
        calls.push("create");
        if (cut === "create") changeRole();
        return thread("worker-" + calls.length);
      },
      run: async (_, ref) => {
        calls.push("run");
        if (cut === "busy wait" && calls.length === 2) return "busy";
        return { ...ref, text: "unexpected" };
      },
    }, new AbortController().signal);
    await expect(dispatch, change).rejects.toThrow(/paused|changed/);
    expect(calls, change).toEqual(cut === "prepare" ? [] : cut === "create" ? ["create"] : ["create", "run"]);
  }
});
