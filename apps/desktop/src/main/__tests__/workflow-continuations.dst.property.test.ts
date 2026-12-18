import fc from "fast-check";
import { expect, it } from "vitest";
import {
  WorkflowEngine, type WorkflowPorts, type WorkflowRun, type WorkflowStore, type WorkflowStep,
} from "@pwragent/owner-core/workflow-graph-engine";
import { WorkflowReadFailed, validateWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const actor = { backend: "codex" as const, threadId: "agent", turnId: "turn" };
const make = (node: object) => ({
  id: "test", slug: "test", version: 1, inputs: {}, limits: { maxStepsPerRun: 10, maxIterations: 1 },
  nodes: [{ id: "work", timeoutMs: 1000, ...node }], edges: [{ from: "work", port: "ok", exit: "done" }],
}) as WorkflowGraph;

function fixture(graph: WorkflowGraph, overrides: Partial<WorkflowPorts>) {
  const files: unknown[] = [];
  const history = new Map<number, WorkflowStep>();
  let checkpoint: WorkflowRun;
  const store: WorkflowStore = {
    get: () => graph,
    write(value) { return String(files.push(value) - 1); },
    read(key) { return files[Number(key)]; },
    admitTurn() {},
    save(run, ...steps) {
      run.revision++;
      checkpoint = structuredClone(run);
      for (const step of steps) history.set(step.seq, structuredClone(step));
    },
  };
  const engine = () => new WorkflowEngine(store, {
    now: () => 0, gate: async () => "ok", action: async () => ({}),
    sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ...overrides,
  });
  const first = engine();
  const run = first.create(graph, {}, actor);
  return { first, run, engine, latest: () => structuredClone(checkpoint), history };
}

it("never crosses an ok edge on invalid nested data even if the envelope is well formed", async () => {
  const f = fixture(make({
    type: "agent_turn", prompt: "extract", target: { agent: "helper" }, costUsd: 1,
    answerJsonSchema: { type: "object", required: ["answers"], properties: {
      answers: { type: "array", items: { type: "integer" } },
    } },
  }), { action: async () => ({ text: '{"answers":[1,"2"]}' }) });
  expect(await f.first.drive(f.run)).toMatchObject({ status: "failed", micros: 1_000_000 });
  expect(f.latest().frames[0].step?.answerStatus).toBe("invalid");
});

it("reserves a second read only after the first backoff and keeps its original deadline", async () => {
  const clock = createSimulatedClock(0);
  let reads = 0;
  try {
    const f = fixture(make({ type: "tool", name: "get_pull_request",
      retry: { maxAttempts: 2, backoff: "static", delayMs: 50 } }), {
      now: clock.now,
      action: async () => {
        if (++reads === 1) throw new WorkflowReadFailed(clock.now());
        return {};
      },
      sleep: async ms => { if (ms <= 50) clock.advance(ms); else await new Promise(() => {}); },
    });
    expect(await f.first.drive(f.run)).toMatchObject({ status: "succeeded", count: 2 });
    expect(f.history.get(2)).toMatchObject({ attempt: 2, retryOfSeq: 1, started: 50, deadline: 1000 });
  } finally {
    clock.restore();
  }
});

it("matches the attempt ledger across caps, scheduler yields, clock rollback and ambiguous outcomes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("linear", "static", "exponential"),
    fc.integer({ min: 2, max: 10 }), fc.integer({ min: 1, max: 10 }), fc.integer({ min: 0, max: 10 }),
    fc.boolean(), async (scheduler, backoff, maxAttempts, budget, failures, unknown) => {
      const clock = createSimulatedClock(0);
      try {
        const g = make({ type: "tool", name: "get_commit_checks", timeoutMs: 100_000,
          retry: { maxAttempts, delayMs: 10, backoff } });
        g.limits.maxStepsPerRun = budget;
        const admitted: number[] = [];
        let rollback = true;
        const f = fixture(validateWorkflowGraph(g), {
          now: clock.now,
          action: async () => {
            admitted.push(clock.now());
            await scheduler.schedule(Promise.resolve(), "owner read");
            if (admitted.length <= failures) throw new WorkflowReadFailed(clock.now());
            if (unknown) throw Error("interrupted");
            return {};
          },
          sleep: async (ms, signal) => {
            if (ms > 10_000) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
            await scheduler.schedule(Promise.resolve(), "wake");
            if (rollback) clock.jump(-1);
            else clock.advance(ms);
            rollback = false;
          },
        });
        let done = false;
        const result = f.first.drive(f.run).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        const limit = Math.min(maxAttempts, budget, failures + 1);
        const expected = [0];
        let delay = 10;
        while (expected.length < limit) {
          expected.push(expected.at(-1)! + delay);
          if (backoff === "linear") delay += 10;
          if (backoff === "exponential") delay *= 2;
        }
        expect(admitted).toEqual(expected);
        expect(await result).toMatchObject({ count: limit, micros: 0,
          status: !unknown && failures < limit ? "succeeded" : "failed" });
      } finally { clock.restore(); }
    }), { numRuns: dstRunCount(16) });
});

it("does not infer retry permission from a missing receipt, a timeout, or a partial effect", async () => {
  for (const action of [
    { type: "script", slug: "post" }, { type: "tool", name: "notify_operator" },
    { type: "agent_turn", target: { agent: "worker" }, costUsd: 1, prompt: "work" },
  ]) {
    let attempts = 0;
    // Defense in depth for an old or otherwise unvalidated stored graph.
    const f = fixture(make({ ...action, retry: { maxAttempts: 2, delayMs: 1, backoff: "static" } }), {
      action: async () => {
        attempts++;
        throw new WorkflowReadFailed(0);
      },
    });
    expect((await f.first.drive(f.run)).status).toBe("failed");
    expect(attempts).toBe(1);
  }
});

it("only visits subscriptions in the addressed Agent and event bucket", async () => {
  const { WorkflowEventWaits } = await import("../workflows/workflow-event-waits");
  const delivery = { eventName: "webhook", payload: {}, fingerprint: "a" };
  for (const [n, deliveries] of [[32, 32], [64, 64], [128, 128], [32, 128], [128, 32]] as const) {
    const waits = new WorkflowEventWaits();
    let delivered = 0;
    const count = () => { delivered++; };
    for (let i = 0; i < n; i++) {
      waits.subscribe({ ...actor, threadId: "other" + i }, "webhook", count);
      waits.subscribe(actor, "slack.message", () => count());
    }
    let lookups = 0;
    await waits.deliver(actor, delivery, async () => { lookups++; return true; });
    expect(lookups).toBe(0);
    const unsubscribe = waits.subscribe(actor, "webhook", count);
    await waits.deliver(actor, delivery, async () => false);
    expect(delivered).toBe(0);
    const rotated = Promise.withResolvers<boolean>();
    let current = true;
    const pending = waits.deliver(actor, delivery, () => rotated.promise, () => current);
    rotated.resolve(true);
    current = false;
    await pending;
    expect(delivered).toBe(0);
    const authority = Promise.withResolvers<boolean>();
    const stale = waits.deliver(actor, delivery, () => authority.promise);
    unsubscribe();
    waits.subscribe(actor, "webhook", count);
    authority.resolve(true);
    await stale;
    expect(delivered).toBe(0);
    for (let i = 0; i < deliveries; i++) await waits.deliver(actor, delivery, async () => true);
    expect(delivered).toBe(deliveries);
  }
});
