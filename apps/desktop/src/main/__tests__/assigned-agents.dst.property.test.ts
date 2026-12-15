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
