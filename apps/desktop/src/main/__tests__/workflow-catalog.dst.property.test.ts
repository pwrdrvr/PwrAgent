import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { WorkflowRun } from "@pwragent/owner-core/workflow-graph-engine";
import { workflowJournal } from "./helpers/workflow-journal";
import { WorkflowTasks, WorkflowTurnFailed } from "../workflows/workflow-tasks";
import { WorkflowService } from "../workflows/workflow-service";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const actor = { backend: "codex" as const, threadId: "worker", turnId: "turn" };
const name = "swarm:task.updated";
const payload = { taskId: "t", status: "completed", changed: ["status"] };

// Model only the store's atomic duplicate guard. The loopback test uses the
// real claim, revision fence and cooldown on a reopened database.
function fixture(count: number, schedule: <T>(p: Promise<T>) => Promise<T>) {
  const claims = new Set<string>();
  const work = { queries: 0, reads: 0, inspected: 0, admitted: 0, afterStop: 0 };
  let enabled = true;
  const rules = Array.from({ length: count }, (_, i) => ({
    kind: "event", eventName: name, enabled: true, input: {},
    get match() {
      work.inspected++;
      return { where: { status: i === count - 1 ? "completed" : "other" } };
    },
  }));
  const store = {
    recover: () => [], pendingTasks: () => [],
    read: () => { work.reads++; return { triggers: rules, values: {} }; },
    get: () => ({ version: 1, slug: "run", inputs: {}, nodes: [{ id: "test" }] }),
    write: () => "data",
    save: () => { work.admitted++; if (!enabled) work.afterStop++; },
    setup: {
      eventCandidates: (selector: string, source: typeof actor) => {
        work.queries++;
        expect(selector).toBe(JSON.stringify(["event", name]));
        expect(source.threadId).toBe(actor.threadId);
        return [{ scope: '["codex","worker"]', slug: "run", revision: 1, version: 1, file: "setup" }];
      },
      admitEvent: (...args: unknown[]) => {
        const id = String(args[3]);
        if (!claims.has(id) && (args.at(-1) as () => WorkflowRun | undefined)()) claims.add(id);
      },
    },
  } as unknown as WorkflowGraphStore;
  const host = {
    resolveAgentCallerExecutionMode: () => schedule(Promise.resolve("full-access")),
    getThreadAgentMetadata: () => schedule(Promise.resolve({})),
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, {} as ScriptService);
  service.eventWaits = () => schedule(Promise.resolve());
  service.start({ available: () => false, changed: () => {}, eventsEnabled: () => enabled });
  return {
    work, publish: (id: string) => service.publishEvent(actor, name, id, payload),
    revoke: () => { enabled = false; }, close: () => service.stop(),
  };
}

it("never admits after revocation across wait and authorization awaits, even on duplicated status notifications", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.integer({ min: -500, max: 500 }),
    async (scheduler, revoke, skew) => {
      const clock = createSimulatedClock();
      const app = fixture(2, p => scheduler.schedule(p));
      try {
        let finished = false;
        const pending = Promise.all([app.publish("id"), app.publish("id"), scheduler.schedule(Promise.resolve()).then(() => {
          clock.jump(skew);
          if (revoke) app.revoke();
        })]).finally(() => { finished = true; });
        await drainSchedulerUntil(scheduler, () => finished);
        await pending;
        expect(app.work.afterStop).toBe(0);
        expect(app.work.admitted).toBeLessThanOrEqual(1);
        if (!revoke) expect(app.work.admitted).toBe(1);
      } finally {
        app.close();
        clock.restore();
      }
    }), {
      numRuns: dstRunCount(8),
      // Disable after a wait check and before admission's metadata read.
      examples: [[fc.schedulerFor([2, 4, 1, 6, 5, 8, 3, 9, 7]), true, 0]],
    });
});

it.each([[4, 4], [8, 8], [16, 16], [16, 4], [4, 16]])(
  "%i deliveries with %i rules read one setup per delivery, even on a last-rule hit",
  async (events, rules) => {
    const app = fixture(rules, p => p);
    try {
      for (let i = 0; i < events; i++) await app.publish("id" + i);
      expect(app.work).toEqual({ queries: events, reads: events, inspected: events * rules, admitted: events, afterStop: 0 });
    } finally {
      app.close();
    }
  },
);

it("publishes each committed task transition once, including detached failure", async () => {
  const db = workflowJournal();
  const observations: string[] = [];
  const host = {
    callScriptTool: async () => ({ ...actor, threadId: "child" }),
    interruptTurn: async () => {},
  } as unknown as DesktopBackendRegistry;
  const finished = Promise.withResolvers<void>();
  const tasks = new WorkflowTasks(db.store, host, async () => {},
    async () => { throw new WorkflowTurnFailed(); }, Date.now, (entry, previous) => {
      const persisted = db.store.task(actor, entry.taskId);
      observations.push(previous + "/" + persisted.status);
      if (entry.status === "failed") finished.resolve();
    });
  try {
    const task = { stepId: "review", timeoutMs: 1000, task: "Review fixture", waitForCompletion: false };
    await tasks.start(actor, task);
    await finished.promise;
    await tasks.start(actor, task);
    expect(observations).toEqual(["dispatching/running", "running/failed"]);
  } finally {
    tasks.stop();
  }
});
