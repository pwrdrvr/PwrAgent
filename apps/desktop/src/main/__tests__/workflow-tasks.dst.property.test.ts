import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { WorkflowEntry, WorkflowGraphStore } from "../storage/desktop-workflow-graph-storage";
import { WorkflowTasks, WorkflowTurnFailed } from "../workflows/workflow-tasks";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const actor: WorkflowActor = { backend: "codex", threadId: "author", turnId: "parent" };
const task = { stepId: "review", timeoutMs: 1000, task: "Review fixture", waitForCompletion: false };

function journal() {
  const claims = new Map<string, WorkflowEntry>();
  const byId = new Map<string, WorkflowEntry>();
  let writes = 0;
  let reads = 0;
  const store = {
    claimTask(entry: WorkflowEntry) {
      reads++;
      const key = JSON.stringify([entry.runId, entry.stepId, entry.iteration, entry.itemIndex]);
      const prior = claims.get(key);
      if (prior) return byId.get(prior.taskId)!;
      claims.set(key, entry);
      byId.set(entry.taskId, entry);
      writes++;
      return entry;
    },
    transitionTask(entry: WorkflowEntry, status: WorkflowEntry["status"], patch: Partial<WorkflowEntry>, commit?: () => void) {
      const current = byId.get(entry.taskId)!;
      if (current.status !== entry.status) return current;
      const next = { ...entry, ...patch, status };
      writes++;
      byId.set(entry.taskId, next);
      commit?.();
      return next;
    },
    task(_: unknown, id: string) { reads++; return byId.get(id)!; },
    write() { return "file"; },
  };
  return { store: store as unknown as WorkflowGraphStore, count: () => ({ writes, reads }) };
}

it("fences delayed completion and repeated starts against cancellation and expiry", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.integer({ min: -50, max: 100 }),
    async (scheduler, cancel, skew) => {
      const clock = createSimulatedClock();
      const db = journal();
      let starts = 0;
      const host = {
        async callScriptTool() {
          starts++;
          return scheduler.schedule(Promise.resolve({ ...actor, threadId: "child", turnId: "answer" }));
        },
        async readThread() { return { replay: { entries: [] } }; },
        async interruptTurn() {},
      };
      const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {},
        () => scheduler.schedule(Promise.resolve()).then(() => { throw new WorkflowTurnFailed("controlled failure"); }), clock.now);
      try {
        let done = false;
        const work = (async () => {
          const { taskId } = await tasks.start(actor, task);
          clock.jump(skew);
          await Promise.all([
            scheduler.schedule(Promise.resolve()).then(() => {
              if (cancel) tasks.inspect(actor, taskId, true);
              else clock.advance(1100);
            }),
            scheduler.schedule(Promise.resolve()).then(async () => {
              expect((await tasks.start(actor, task)).taskId).toBe(taskId);
            }),
          ]);
          return taskId;
        })().finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        const id = await work;
        await scheduler.waitAll();
        const final = tasks.inspect(actor, id, false);
        expect(["failed", "cancelled", "timeout"]).toContain(final.status);
        expect(tasks.inspect(actor, id, true)).toEqual(final);
        expect(starts).toBe(1);
        expect(db.count().writes).toBe(3);
      } finally {
        tasks.stop();
        clock.restore();
      }
    }), { numRuns: dstRunCount(8) });
});

it.each([8, 16, 32])("uses one claim per delivery and no new writes on replay of %i tasks", async count => {
  const db = journal();
  let starts = 0;
  const host = { async callScriptTool() { starts++; return { redirectedToTodo: true, todo: { id: "todo" } }; } };
  const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {}, async () => {});
  for (let index = 0; index < count; index++) {
    const args = { ...task, stepId: "review-" + index };
    const first = await tasks.start(actor, args);
    expect(first).toMatchObject({ redirectedToTodo: true, todoId: "todo", status: "redirected_to_todo" });
    expect(await tasks.start(actor, args)).toEqual(first);
  }
  expect(starts).toBe(count);
  expect(db.count()).toEqual({ writes: 2 * count, reads: 2 * count });
});

it("projects an expired deadline without a write before the timer callback gets a turn", async () => {
  const db = journal();
  const clock = createSimulatedClock();
  let interrupted = 0;
  const host = {
    async callScriptTool() { return { ...actor, threadId: "child" }; },
    async interruptTurn() { interrupted++; },
  };
  const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {},
    () => new Promise(() => {}), clock.now);
  try {
    const handle = await tasks.start(actor, task);
    clock.advance(task.timeoutMs);
    expect(tasks.inspect(actor, handle.taskId, false).status).toBe("timeout");
    expect(interrupted).toBe(0);
    expect(db.count().writes).toBe(2);
    expect(tasks.inspect(actor, handle.taskId, true).status).toBe("timeout");
    expect(interrupted).toBe(1);
  } finally {
    tasks.stop();
    clock.restore();
  }
});

it("replays the same request without reauthorizing an external effect or exposing a revoked answer", async () => {
  const db = journal();
  let allowed = true;
  let starts = 0;
  const host = { async callScriptTool() { starts++; return { redirectedToTodo: true }; } };
  const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {
    if (!allowed) throw Error("denied");
  }, async () => {});
  await tasks.start(actor, task);
  allowed = false;
  await expect(tasks.start(actor, task)).rejects.toThrow("denied");
  expect(starts).toBe(1);
});

it("restores skipped and dispatched siblings with separate prompt and route receipts", async () => {
  const db = journal();
  const files: unknown[] = [];
  db.store.write = value => `00000000-0000-0000-0000-${files.push(value) - 1}`;
  db.store.read = key => files[Number(key.split("-").at(-1))];
  const host = {} as DesktopBackendRegistry;
  const tasks = new WorkflowTasks(db.store, host, async () => {}, async () => {});
  let rendered = 0;
  let started = 0;
  const run = tasks.wrap(actor, undefined, async (_, __, ___, accepted, step, origin) => {
    rendered++;
    const { itemIndex } = origin;
    Object.assign(step, { prompts: [{ itemIndex, skipped: !itemIndex }] });
    if (!itemIndex) return { skipped: true };
    started++;
    Object.assign(step, { routes: [{ trace: { itemIndex } }] });
    accepted(actor);
    return { text: "reviewed" };
  });
  const node = { type: "agent_turn", template: "review", costUsd: 1, target: { agent: "reviewer" } } as const;
  for (const replayed of [false, true]) {
    const step = { slug: "review", node: "classify", version: 1, seq: 3, journaled: true as const,
      started: Date.now(), deadline: Date.now() + 10000, status: "running" as const, micros: 2000000 };
    const entries = await Promise.all([0, 1].map(async itemIndex => {
      const receipt = { itemIndex, units: 0, estimatedMicros: 1000000, measuredMicros: 0, tokens: 0 };
      const result = await run(node, {}, new AbortController().signal, () => {}, step, {
        runId: "run", slug: step.slug, nodeId: step.node, version: 1, iteration: 1, itemIndex,
      }, () => {}, receipt);
      return { result, receipt };
    }));
    expect(entries[0]).toMatchObject({ result: { skipped: true }, receipt: { estimatedMicros: 0 } });
    expect(entries[0]!.receipt).not.toHaveProperty("taskId");
    expect(entries[1]).toMatchObject({ result: { text: "reviewed" }, receipt: { taskStatus: "completed" } });
    if (replayed) expect(entries[1]!.receipt).toHaveProperty("replayed", true);
    expect(step).toMatchObject({ prompts: expect.arrayContaining([{ itemIndex: 0, skipped: true },
      { itemIndex: 1, skipped: false }]), routes: [{ trace: { itemIndex: 1 } }] });
  }
  expect(rendered).toBe(2);
  expect(started).toBe(1);
});

it("interrupts an admitted but unobservable worker exactly once", async () => {
  const db = journal();
  let interrupted = 0;
  const host = {
    async callScriptTool() { return { ...actor, threadId: "child" }; },
    async interruptTurn() { interrupted++; },
  };
  const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {},
    async () => { throw new Error("observer unavailable"); });
  const result = await tasks.start(actor, { ...task, waitForCompletion: true });
  expect(interrupted).toBe(1);
  expect(result.status).toBe("unknown");
  expect(tasks.inspect(actor, result.taskId, true).status).toBe("unknown");
  expect(interrupted).toBe(1);
});

it("loads only the necessary view-only answer pages for a reused worker", async () => {
  const db = journal();
  const calls: unknown[] = [];
  const files: unknown[] = [];
  db.store.write = value => `00000000-0000-0000-0000-${files.push(value) - 1}`;
  db.store.read = key => files[Number(key.split("-").at(-1))];
  const host = {
    async callScriptTool() { return { ...actor, threadId: "child" }; },
    async readThread(request: { before?: string }) {
      calls.push(request);
      return { replay: { entries: [{ type: "message", role: "assistant", text: "answer",
        turn: { id: request.before ? actor.turnId : "other", status: "completed" } }],
        pagination: { hasPreviousPage: true, previousCursor: "earlier" } } };
    },
  };
  const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {}, async () => {});
  const result = await tasks.start(actor, { ...task, waitForCompletion: true });
  const view = { viewOnly: true, preserveAutomaticArchive: true, includeAccounting: false, countsAsActivity: false,
    limit: 100, threadId: "child" };
  expect(calls).toMatchObject([view, { ...view, before: "earlier" }]);
  expect(result).toMatchObject({ status: "completed", output: { text: "answer" } });
});

it.each(["revoked", "failed", "unavailable"])("distinguishes %s from a running worker during observation", async state => {
  const db = journal();
  let allowed = true;
  let interrupted = 0;
  let reads = 0;
  const host = {
    async callScriptTool() {
      if (state === "revoked") allowed = false;
      return { ...actor, threadId: "child" };
    },
    async interruptTurn() { interrupted++; },
    async readThread() {
      reads++;
      return { replay: { entries: [], pagination: { hasPreviousPage: true, previousCursor: "same" } } };
    },
  };
  const tasks = new WorkflowTasks(db.store, host as unknown as DesktopBackendRegistry, async () => {
    if (!allowed) throw new Error("revoked");
  }, async () => {
    if (state === "failed") throw new WorkflowTurnFailed();
  });
  const result = await tasks.start(actor, { ...task, waitForCompletion: true });
  expect(result.status).toBe(state === "failed" ? "failed" : "unknown");
  expect(interrupted).toBe(state === "revoked" ? 1 : 0);
  expect(reads).toBe(state === "unavailable" ? 2 : 0);
});
