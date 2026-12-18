import fc from "fast-check";
import { expect, it } from "vitest";
import {
  WorkflowEngine, type WorkflowPorts, type WorkflowRun, type WorkflowStore,
} from "@pwragent/owner-core/workflow-graph-engine";
import { validateWorkflowGraph, type WorkflowGraph, type WorkflowNode } from "@pwragent/shared/workflow-graph";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const actor = { backend: "codex" as const, threadId: "agent", turnId: "turn" };
const graph = (node: WorkflowNode, slug = "test"): WorkflowGraph => ({
  id: slug, slug, version: 1, inputs: {}, nodes: [node], limits: { maxStepsPerRun: 512, maxIterations: 3 },
  edges: [{ from: node.id, port: "ok", exit: "done" }],
});
const leaf = { id: "work", type: "tool", name: "test", timeoutMs: 1000 } as const;

function fixture(
  graphs: WorkflowGraph[], overrides: Partial<WorkflowPorts> = {}, beforeCommit?: (run: WorkflowRun) => void,
  admitTurn: WorkflowStore["admitTurn"] = () => {},
) {
  const files: unknown[] = [];
  const saves: WorkflowRun["status"][] = [];
  let checkpoint: WorkflowRun;
  const store: WorkflowStore = {
    admitTurn,
    write(value) { return String(files.push(value) - 1); },
    read(key) { return files[Number(key)]; },
    get(slug) { return graphs.find((g) => g.slug === slug)!; },
    save(run) {
      beforeCommit?.(run);
      run.revision++;
      saves.push(run.status);
      checkpoint = structuredClone(run);
    },
  };
  const engine = () => new WorkflowEngine(store, {
    action: async () => ({}), gate: async () => ({ prUrl: "fixture", headSha: "a", baseRefName: "main" }), now: () => 0,
    sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ...overrides,
  });
  const first = engine();
  const run = (input = {}) => first.drive(first.create(validateWorkflowGraph(graphs[0]), input, actor));
  return { first, engine, run, saves, latest: () => checkpoint };
}

it("bounds re-entry, step count and reserved cost against an independent review-loop model", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 7 }), fc.integer({ min: 1, max: 32 }),
    fc.integer({ min: 0, max: 5 }), async (failures, steps, budget) => {
      const ready = structuredClone(builtinWorkflows[0]!);
      ready.limits.maxStepsPerRun = steps;
      ready.limits.maxCostUsd = budget;
      let reviews = 0;
      let turns = 0;
      const f = fixture([ready], { action: async (action) => {
        if (action.type === "script") return { dirty: false, behind: 0, base: "main" };
        if (action.type === "tool") return { openFindings: Number(reviews++ < failures), findings: [] };
        turns++;
        return {};
      } });
      const run = await f.run({ prUrl: "fixture" });
      // Three setup nodes, then five nodes per repair, then a clean CI, review, match and head confirmation.
      const clean = 7 + 5 * failures;
      const costStop = budget < failures ? 6 + 5 * budget : Infinity;
      const cycleStop = failures > 3 ? 23 : Infinity;
      const count = Math.min(steps, costStop, cycleStop, clean);
      expect(run.count).toBe(count);
      expect(turns).toBe(Math.min(failures, Math.max(0, Math.floor((count - 2) / 5))));
      expect(run.micros).toBe(turns * 1e6);
      expect(run.status).toBe(clean === count ? "succeeded" : "failed");
      if (count < clean) expect(run.error).toBe(count === cycleStop ? "maxIterations"
        : count === steps ? "maxStepsPerRun" : "maxCostUsd");
    }), { numRuns: dstRunCount(12) });
});

it("halts before a second decision exceeds the budget", async () => {
  const g = graph({ id: "work", timeoutMs: 1000, type: "decision", args: { decisionId: "d", inputs: [1, 2] }, path: "state", ports: ["ok"] });
  g.limits.maxCostUsd = 0.001;
  let calls = 0;
  const run = await fixture([g], { action: async () => ++calls }).run();
  expect([run.error, calls]).toEqual(["maxCostUsd", 0]);
});

it("joins in input order under scheduled completions with bounded workers and explicit partial outcomes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { minLength: 1, maxLength: 24 }),
    fc.integer({ min: 1, max: 6 }), fc.boolean(), async (scheduler, failures, concurrency, collect) => {
      const g = graph({ id: "each", type: "foreach", timeoutMs: 1000, concurrency, items: "input.jobs",
        action: { type: "tool", name: "job", args: { index: "$item" } }, failure: collect ? "collect" : "fail" });
      g.inputs.jobs = "array";
      g.edges[0] = { from: "each", port: "ok", to: "record" };
      if (collect) {
        g.edges.push({ from: "each", port: "partial", to: "partial" });
        g.nodes.push({ ...leaf, id: "partial", args: { results: "$nodes.each" } });
        g.edges.push({ from: "partial", port: "ok", exit: "partial" });
      }
      g.nodes.push({ ...leaf, id: "record", args: { results: "$nodes.each" } });
      g.edges.push({ from: "record", port: "ok", exit: "done" });
      let active = 0;
      let peak = 0;
      let joined: unknown;
      const f = fixture([g], { action: async (_, args) => {
        if (args.results) {
          joined = args.results;
          return {};
        }
        peak = Math.max(peak, ++active);
        const index = await scheduler.schedule(Promise.resolve(Number(args.index)));
        active--;
        if (failures[index]) throw new Error("job failed");
        return index;
      } });
      let done = false;
      const result = f.run({ jobs: failures.map((_, i) => i) }).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const run = await result;
      expect(active).toBe(0);
      expect(peak).toBe(Math.min(failures.length, concurrency));
      const failed = !collect && failures.includes(true);
      expect(run.status).toBe(failed ? "failed" : "succeeded");
      expect(run.exit).toBe(failed ? undefined : failures.includes(true) ? "partial" : "done");
      expect(joined).toEqual(failed ? undefined : failures.map((bad, value) => bad ? { failed: true } : { port: "ok", value }));
    }), {
      numRuns: dstRunCount(8),
      examples: [[fc.schedulerFor([1]), [true], 1, true]],
    });
});

it.each(["wait", "approval"] as const)("restores a %s deadline across a restart, ignoring stale delivery", async (type) => {
  const clock = createSimulatedClock();
  try {
    const g = graph(type === "wait" ? { id: "gate", type, when: "ci_passed", timeoutMs: 1000 }
      : { id: "gate", type, message: "Continue?", timeoutMs: 1000 });
    if (type === "approval") g.edges = ["approved", "rejected"].map((port) => ({ from: "gate", port, exit: port }));
    const pending = Promise.withResolvers<"approved" | "ok">();
    let calls = 0;
    const f = fixture([g], { now: clock.now, gate: async () => {
      if (++calls === 1) return pending.promise;
      return type === "approval" ? "rejected" : "ok";
    } });
    const interrupted = f.run();
    const checkpoint = f.latest();
    f.first.suspend();
    await interrupted;
    clock.jump(-10);
    clock.advance(900);
    const resumed = await f.engine().drive(checkpoint);
    pending.resolve(type === "approval" ? "approved" : "ok");
    expect(resumed).toMatchObject({ status: "succeeded", count: 1, exit: type === "approval" ? "rejected" : "done" });
    expect(f.saves.filter((s) => s === "succeeded")).toHaveLength(1);
  } finally {
    clock.restore();
  }
});

it("never dispatches after an expired wait or an ambiguous interrupted action", async () => {
  for (const node of [leaf, { id: "gate", type: "wait", when: "ci_failed", timeoutMs: 10 } as const]) {
    let now = 0;
    let calls = 0;
    const hang = () => { calls++; return new Promise<never>(() => {}); };
    const f = fixture([graph(node)], { now: () => now, gate: hang, action: hang });
    const result = f.run();
    f.first.suspend();
    await result;
    now = 10;
    const resumed = await f.engine().drive(f.latest());
    expect(resumed.error).toBe(node.type === "wait" ? "timeout" : "interrupted");
    expect(calls).toBe(1);
  }
});

function nested(depth: number) {
  return Array.from({ length: depth }, (_, i) => graph(i === depth - 1 ? leaf
    : { id: "child", type: "sub_workflow", slug: "g" + (i + 1), version: 1, timeoutMs: 100 }, "g" + i));
}

it.each([1, 7, 8, 9])("enforces nesting depth %d and never spawns orphan runs", async (length) => {
  const graphs = nested(length);
  const result = await fixture(graphs).run();
  expect(result.status).toBe(length > 8 ? "failed" : "succeeded");
  graphs.at(-1)!.nodes[0] = { id: "work", type: "sub_workflow", slug: "g0", version: 1, timeoutMs: 100 };
  expect((await fixture(graphs).run()).error).toBe("recursion");
});

it.each([16, 32, 64])("does one dispatch per item and constant checkpoints for %d jobs", async (size) => {
  const g = graph({ id: "each", type: "foreach", items: "input.jobs", timeoutMs: 1000, concurrency: 4,
    failure: "fail", action: { type: "tool", name: "job" } });
  g.inputs.jobs = "array";
  let calls = 0;
  const f = fixture([g], { action: async () => ++calls });
  const run = await f.run({ jobs: Array.from({ length: size }, (_, i) => i) });
  expect([calls, run.count, f.saves.length]).toEqual([size, size + 1, 3]);
});

it("refuses the first repair at zero cost even with one step remaining", async () => {
  const ready = structuredClone(builtinWorkflows[0]!);
  ready.limits = { maxIterations: 3, maxStepsPerRun: 7, maxCostUsd: 0 };
  let turns = 0;
  const f = fixture([ready], { action: async (action) => {
    if (action.type === "script") return { dirty: false, behind: 0, base: "main" };
    if (action.type === "tool") return { openFindings: 1, findings: ["fix"] };
    turns++;
    return {};
  } });
  expect(await f.run({ prUrl: "fixture" })).toMatchObject({ error: "maxCostUsd", count: 6 });
  expect(turns).toBe(0);
});

it("an expired node aborts the outstanding action and ignores late completion", async () => {
  const action = Promise.withResolvers<void>();
  let aborted = false;
  const f = fixture([graph(leaf)], {
    action: async (_, __, signal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return action.promise;
    },
    sleep: async () => undefined,
  });
  expect(await f.run()).toMatchObject({ status: "failed", error: "timeout" });
  action.resolve();
  await action.promise;
  expect(aborted).toBe(true);
  expect(f.saves).toEqual(["running", "running", "failed"]);
});

it("requires the metered path for every assigned turn, including fan-out and stored graphs", async () => {
  const action = { type: "tool", name: "assigned_agent_dispatch" } as const;
  const direct = graph({ ...leaf, ...action });
  direct.limits.maxCostUsd = 0;
  const bulk = graph({ id: "fan", type: "foreach", action, items: "input.list", concurrency: 1,
    failure: "fail", timeoutMs: 1000 });
  for (const g of [direct, bulk]) expect.soft(() => validateWorkflowGraph(g)).toThrow(/metered/);
  let calls = 0;
  const { first } = fixture([direct], { action: async () => ++calls });
  await first.drive(first.create(direct, {}, actor));
  expect(calls).toBe(0);
});

it("attributes nested turns to the shared root run, including its first step", async () => {
  const parent = graph({ id: "nested", type: "sub_workflow", slug: "child", version: 1, timeoutMs: 1000 });
  const child = graph({ id: "review", type: "agent_turn", target: { agent: "lead" },
    costUsd: 1, template: "review", timeoutMs: 1000 }, "child");
  const origins: unknown[] = [];
  const f = fixture([parent, child], { action: async (_node, _args, _signal, _accepted, _step, origin) => origins.push(origin) });
  expect(await f.run()).toMatchObject({ status: "succeeded" });
  expect(origins).toEqual([{ runId: f.latest().id, slug: parent.slug, nodeId: "review", version: 1, iteration: 1, itemIndex: 0 }]);
});

it("charges nested steps to the parent and stops before any unaffordable fan-out", async () => {
  const parent = graph({ id: "nested", type: "sub_workflow", slug: "child", version: 1, timeoutMs: 1000 });
  parent.limits.maxStepsPerRun = 3;
  const child = graph({ id: "bulk", type: "foreach", items: "input.list", concurrency: 2,
    failure: "collect", action: { type: "tool", name: "sample" }, timeoutMs: 1000 }, "child");
  child.inputs.list = "array";
  child.edges.push({ from: "bulk", port: "partial", exit: "partial" });
  Object.assign(parent.nodes[0]!, { args: { list: [1, 2] } });
  let calls = 0;
  expect(await fixture([parent, child], { action: async () => ++calls }).run()).toMatchObject({
    status: "failed", count: 1, error: "maxStepsPerRun",
  });
  expect(calls).toBe(0);
});

it("rejects invalid paths, extra fields, entry cycles, duplicate ports and unbounded fan-out", () => {
  const g = graph(leaf);
  expect(() => validateWorkflowGraph({ ...g, edges: [{ from: "work", port: "ok", to: "work" }] })).toThrow();
  expect(() => validateWorkflowGraph({ ...g, edges: [...g.edges, ...g.edges] })).toThrow();
  expect(() => validateWorkflowGraph({ ...g, nodes: [{ ...leaf, extra: true }] })).toThrow();
  expect(() => validateWorkflowGraph(graph({ id: "each", type: "foreach", items: "input.jobs", timeoutMs: 1000,
    concurrency: 17, failure: "fail", action: { type: "tool", name: "job" } }))).toThrow();
  const ready = structuredClone(builtinWorkflows[0]!);
  Object.assign(ready.nodes[1]!, { path: "input.constructor.prototype" });
  expect(() => validateWorkflowGraph(ready)).toThrow();
});

it("allows owner cancellation before a synchronous self-loop consumes its budget", async () => {
  const g = graph(leaf);
  g.inputs.repeat = "boolean";
  g.nodes.push({ id: "loop", type: "match", path: "input.repeat", op: "eq", value: true, timeoutMs: 1000 });
  g.edges = [
    { from: "work", port: "ok", to: "loop" },
    { from: "loop", port: "true", to: "loop" },
    { from: "loop", port: "false", exit: "done" },
  ];
  g.limits.maxIterations = 100;
  const f = fixture([g]);
  setImmediate(() => f.first.cancel());
  const run = await f.run({ repeat: true });
  expect(run.status).toBe("cancelled");
  expect(run.count).toBeLessThanOrEqual(16);
});

it("stops admitting fan-out work at the deadline even before the timeout callback runs", async () => {
  const clock = createSimulatedClock();
  try {
    const g = graph({ id: "batch", type: "foreach", items: "input.jobs", timeoutMs: 10, concurrency: 1,
      failure: "collect", action: { type: "tool", name: "job", args: { index: "$item" } } });
    g.inputs.jobs = "array";
    g.edges.push({ from: "batch", port: "partial", exit: "partial" });
    const started: unknown[] = [];
    const f = fixture([g], { now: clock.now, action: async (_, args) => {
      started.push(args.index);
      clock.advance(10);
    } });
    expect(await f.run({ jobs: [0, 1] })).toMatchObject({ status: "failed", error: "timeout" });
    expect(started).toEqual([0]);
  } finally {
    clock.restore();
  }
});

it("resumes a reserved sub-workflow before its first child step without charging twice", async () => {
  let calls = 0;
  const f = fixture(nested(2), { action: async () => ++calls }, (run) => {
    if (run.count === 1) f.first.suspend();
  });
  await f.run();
  expect(calls).toBe(0);
  const reserved = f.latest();
  expect(reserved.count).toBe(1);
  // A checkpoint from an earlier build may already have popped a finished
  // child. Its higher counter proves dispatch, so re-entry would duplicate it.
  const lost = structuredClone(reserved);
  lost.count++;
  lost.frames[0]!.count++;
  expect(await f.engine().drive(lost)).toMatchObject({ status: "failed", error: "interrupted" });
  expect(() => f.engine().retry(lost, actor, "failed_step")).toThrow(/unsafe/i);
  expect(calls).toBe(0);
  expect(await f.engine().drive(reserved)).toMatchObject({ status: "succeeded", count: 2, exit: "done" });
  expect(calls).toBe(1);
});

it.each([2, 4, 8])("publishes no checkpoint with a lost child result when unwinding %d frames", async (depth) => {
  const checkpoints: string[] = [];
  const f = fixture(nested(depth), {}, (run) => {
    if (run.count === depth) checkpoints.push(run.status + ":" + run.frames.length);
  });
  expect((await f.run()).exit).toBe("done");
  // Once the leaf effect has returned, the next durable state must include
  // the parent's transition. An intermediate pop would lose the in-memory result.
  expect(checkpoints).toEqual(["running:" + depth, "succeeded:1"]);
});

it("never advertises a successful exit when its terminal commit fails", async () => {
  const f = fixture([graph(leaf)], {}, (run) => {
    if (run.status === "succeeded") throw new Error("Commit failed");
  });
  const result = await f.run();
  expect(result.status).toBe("failed");
  expect(result.exit).toBeUndefined();
  expect(f.latest().exit).toBeUndefined();
});

it("propagates deadline expiry to remaining fan-out workers even before the timer fires", async () => {
  const g = graph({ id: "batch", type: "foreach", items: "input.jobs", timeoutMs: 10, concurrency: 2,
    failure: "collect", action: { type: "tool", name: "job", args: { index: "$item" } } });
  g.inputs.jobs = "array";
  g.edges.push({ from: "batch", port: "partial", exit: "partial" });
  const first = Promise.withResolvers<void>();
  let now = 0;
  let reason: unknown;
  const f = fixture([g], { now: () => now, action: async (_, args, signal) => {
    if (args.index === 0) return first.promise;
    now = 10;
    first.resolve();
    return new Promise<void>((resolve) => signal.addEventListener("abort", () => {
      reason = signal.reason;
      resolve();
    }));
  } });
  expect(await f.run({ jobs: [0, 1, 2] })).toMatchObject({ status: "failed", error: "timeout" });
  expect(reason).toBe("timeout");
});

it("replays a returned child result after a failed unwind commit without starting another child", async () => {
  const graphs = nested(3);
  const root = graphs[0]!;
  root.nodes.push({ ...leaf, id: "consume", args: { answer: "$nodes.child.result.result.answer" } });
  root.edges = [{ from: "child", port: "ok", to: "consume" }, { from: "consume", port: "ok", exit: "done" }];
  const observed: unknown[] = [];
  let fail = true;
  const f = fixture(graphs, {
    action: async (_, args, _signal, accepted) => {
      observed.push(args);
      if (!args.answer) accepted(actor);
      return { answer: 42 };
    },
  }, run => {
    if (fail && run.frames[0]!.node === "consume") {
      fail = false;
      throw new Error("transient checkpoint failure");
    }
  });
  const failed = await f.run();
  expect(failed).toMatchObject({ status: "failed", rootNode: "child", failedStepRetry: true, activeChild: { slug: "g2", version: 1, node: "work" } });
  const engine = f.engine();
  expect(() => engine.retry(f.latest(), actor, "entry")).toThrow(/unsafe/i);
  engine.retry(f.latest(), actor, "failed_step");
  // A replacement owner sees only the new attempt's checkpoint.
  expect(await f.engine().drive(f.latest())).toMatchObject({ status: "succeeded", retryOf: failed.id, count: 4 });
  expect(observed).toEqual([{}, { answer: 42 }]);
});

it("fences uncertain child admissions and retries only the failed wait across scheduled owner shutdown", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 5 }), async (scheduler, depth) => {
    const clock = createSimulatedClock();
    try {
      const graphs = nested(depth);
      const child = graphs.at(-1)!;
      child.nodes.push({ type: "wait", id: "gate", when: "turn_completed", turnId: "$nodes.work.turnId", timeoutMs: 100 });
      child.edges = [{ from: "work", port: "ok", to: "gate" }, { from: "gate", port: "ok", exit: "done" }];
      let starts = 0;
      let retrying = false;
      const turns: unknown[] = [];
      const f = fixture(graphs, {
        now: clock.now,
        action: async (_, _args, _signal, admitted) => {
          starts++;
          admitted(actor);
          return scheduler.schedule(Promise.resolve({ turnId: actor.turnId }), "child returns");
        },
        gate: async node => {
          turns.push(node.type === "wait" && node.turnId);
          await scheduler.schedule(Promise.resolve(), "evidence");
          if (!retrying) throw new Error("evidence offline");
          return "ok";
        },
      });
      async function replay() {
        const running = f.run();
        await scheduler.schedule(Promise.resolve(), "shutdown");
        f.first.suspend();
        await running;
        const stopped = f.latest();
        const uncertain = turns.length === 0;
        clock.jump(-1);
        if (stopped.status !== "failed") await f.engine().drive(stopped);
        const source = f.latest();
        expect(source.status).toBe("failed");
        const engine = f.engine();
        if (uncertain) {
          expect(source.error).toBe("interrupted");
          for (const from of ["entry", "failed_step"] as const) {
            expect(() => engine.retry(source, actor, from)).toThrow(/unsafe/i);
          }
        } else {
          retrying = true;
          clock.advance(500);
          const attempt = engine.retry(source, actor, "failed_step");
          expect(await engine.drive(attempt)).toMatchObject({
            status: "succeeded", count: depth + 1, retryOf: source.id, retryFrom: "failed_step",
          });
          expect(turns.length).toBeGreaterThanOrEqual(2);
          expect(new Set(turns)).toEqual(new Set([actor.turnId]));
        }
        expect(starts).toBe(1);
      }
      let done = false;
      const task = Promise.allSettled([replay()]).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const [outcome] = await task;
      if (outcome.status === "rejected") throw outcome.reason;
    } finally {
      clock.restore();
    }
  }), {
    numRuns: dstRunCount(8),
    examples: [
      [fc.schedulerFor([2, 1]), 2], // Shutdown while the child result is unknown.
      [fc.schedulerFor([1, 2, 3, 4, 5]), 2], // Shutdown after the durable wait.
    ],
  });
});

it.each(["merge_conflict_push", "merge_pull_request", "start_review"])("rejects both retry modes after an uncertain %s", async name => {
  const f = fixture([graph({ ...leaf, name })], {
    action: async (_, _args, _signal, accepted) => {
      if (name === "start_review") accepted(actor);
      throw new Error("disconnected");
    },
  });
  const result = await f.run();
  expect(result.status).toBe("failed");
  expect(result.failedStepRetry).toBeFalsy();
  const before = f.saves.length;
  for (const from of ["entry", "failed_step"] as const) {
    expect(() => f.engine().retry(f.latest(), actor, from)).toThrow(/unsafe/i);
  }
  expect(f.saves).toHaveLength(before);
});

it("keeps the merge fence after a completed nested graph is popped", async () => {
  const graphs = nested(2);
  graphs[1]!.nodes = [{ ...leaf, name: "merge_pull_request" }];
  const root = graphs[0]!;
  root.nodes.push({ type: "wait", id: "confirm", when: "pr_merged", timeoutMs: 100 });
  root.edges = [{ from: "child", port: "ok", to: "confirm" }, { from: "confirm", port: "ok", exit: "done" }];
  const f = fixture(graphs, { gate: async () => { throw new Error("offline"); } });
  const result = await f.run();
  expect(result.node).toBe("confirm");
  expect(result.failedStepRetry).toBeFalsy();
  expect(() => f.engine().retry(f.latest(), actor, "entry")).toThrow(/unsafe/i);
});

it("persists script inference admission before a timeout and replaces the estimate without double charging", async () => {
  for (const final of [false, true]) {
    const pending = Promise.withResolvers<void>();
    const estimate = { estimatedMicros: 100_000, measuredMicros: 0, tokens: 0 };
    const measured = { estimatedMicros: 0, measuredMicros: 312, tokens: 150 };
    const f = fixture([graph({ id: "work", timeoutMs: 1000, type: "script", slug: "infer", inference: "bounded",
      pin: { revision: "a".repeat(64) } })], {
      action: async (_node, _args, _signal, _accepted, _step, _origin, spend) => {
        spend(estimate);
        if (final) spend(measured);
        return pending.promise;
      },
      sleep: async () => undefined,
    });
    expect(await f.run()).toMatchObject({ status: "failed", error: "timeout" });
    const receipt = f.latest().frames[0]!.step!.accounting;
    expect(receipt).toEqual([expect.objectContaining({ ...(final ? measured : estimate), units: 0 })]);
    pending.resolve();
    await pending.promise;
    expect(f.latest().frames[0]!.step!.accounting).toEqual(receipt);
  }
});

it.each(["entry", "failed_step"] as const)("permits %s after a failed reservation, never after an uncertain dispatch", async from => {
  let calls = 0;
  let fail = true;
  const f = fixture([graph(leaf)], { action: async () => {
    if (++calls === 1) return new Promise<never>(() => {});
    throw new Error("duplicate");
  } }, run => {
    if (fail && run.count === 1) {
      fail = false;
      throw new Error("cannot commit reservation");
    }
  });
  expect((await f.run()).status).toBe("failed");
  expect(calls).toBe(0);
  const engine = f.engine();
  const attempt = engine.retry(f.latest(), actor, from);
  const running = engine.drive(attempt);
  engine.suspend();
  await running;
  expect(await f.engine().drive(f.latest())).toMatchObject({ status: "failed", error: "interrupted", count: 1 });
  expect(calls).toBe(1);
  expect(() => engine.retry(f.latest(), actor, from)).toThrow(/unsafe/i);
});

it("does not advertise a gate retry for a custom merge-conflict binding", async () => {
  const custom = graph({ id: "check", type: "wait", when: "ci_passed", timeoutMs: 1000 });
  const f = fixture([custom], { gate: async () => { throw new Error("offline"); } });
  const run = Object.assign(f.first.create(custom, {}, actor), {
    forge: {
      event: "merge-conflict" as const, project: "/project", prKey: "org/repo#1", owner: actor,
      repository: { provider: "github" as const, host: "github.com", owner: "org", repo: "repo" },
    },
  });
  const result = await f.first.drive(run);
  expect(result.status).toBe("failed");
  expect(result.failedStepRetry).toBeFalsy();
  expect(() => f.engine().retry(f.latest(), actor, "entry")).toThrow(/unsafe/i);
});

it("claims a retried wait exactly once per owner, including after restart", async () => {
  const versions: number[] = [];
  const f = fixture([graph({ id: "check", type: "wait", when: "ci_passed", timeoutMs: 1000 })], {
    gate: async () => {
      versions.push(f.latest().revision);
      if (versions.length === 1) throw new Error("offline");
      if (versions.length === 2) return new Promise<never>(() => {});
      return "ok";
    },
  });
  await f.run();
  const fresh = f.engine();
  const attempt = fresh.retry(f.latest(), actor, "failed_step");
  const running = fresh.drive(attempt);
  fresh.suspend();
  await running;
  expect(await f.engine().drive(f.latest())).toMatchObject({ status: "succeeded" });
  expect(versions).toEqual([2, 1, 2]);
});

it("maps typed aliases after admission and validates only the answer inside the returned envelope", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.integer({ min: 0, max: 10 }),
    fc.boolean(), async (scheduler, approved, count, malformed) => {
      const review: WorkflowGraph = {
        ...graph(leaf),
        nodes: [
          { ...leaf, alias: "evidence" },
          { id: "review", type: "agent_turn", target: { agent: "reviewer" }, template: "review", costUsd: 1,
            vars: { count: "$aliases.evidence.count:number" }, timeoutMs: 1000,
            alias: "verdict", answerSchema: { approved: "boolean" } },
          { ...leaf, id: "report", args: { approved: "$aliases.verdict.answer.approved", id: "$aliases.verdict.taskId" } },
        ],
        edges: [
          { from: "work", port: "ok", to: "review" }, { from: "review", port: "ok", to: "report" },
          { from: "report", port: "ok", exit: "done" },
        ],
      };
      const calls: unknown[] = [];
      const test = fixture([review], { action: async (action, args, _signal, accepted) => {
        calls.push(args);
        if (action.type === "agent_turn") accepted(actor);
        return scheduler.schedule(Promise.resolve(action.type === "agent_turn"
          ? { turnId: actor.turnId, approved, text: JSON.stringify({ approved: malformed ? String(approved) : approved }) }
          : { count }));
      } }, undefined, (_run, step, index) => {
        // Task identity is assigned at owner admission, never by the model.
        Object.assign(step.accounting![index]!, { taskId: "child" });
      });
      let done = false;
      const run = test.run().finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      expect((await run).status).toBe(malformed ? "failed" : "succeeded");
      expect(calls).toEqual([{}, { count }, ...malformed ? [] : [{ approved, id: "child" }]]);
    }), {
      numRuns: dstRunCount(10),
      // Admission succeeded but the worker payload contained only turnId and text.
      examples: [[fc.schedulerFor([1, 2, 3]), false, 0, false]],
    });
});

it("freezes typed setup references and never treats a worker's skipped field as the owner's skip envelope", async () => {
  const def = graph({
    id: "review", type: "agent_turn", template: "review", role: "review", backend: "codex",
    model: "fixture", selector: "original", reasoningEffort: "low", timeoutMs: 1000, costUsd: 1,
    setupBindings: { template: "promptName", selector: "route" }, answerSchema: { approved: "boolean" },
  });
  def.setup = {
    promptName: { type: "string", label: "Prompt", format: "prompt", default: "custom.review" },
    route: { type: "string", label: "Route", format: "selector", default: "other" },
  };
  const dispatched: unknown[] = [];
  const attempt = (output: unknown) => fixture([def], {
    action: async action => { dispatched.push(action); return output; },
  }).run();
  expect(await attempt({ skipped: true })).toMatchObject({ status: "succeeded" });
  expect(await attempt({ text: '{"skipped":true}', taskId: "child" })).toMatchObject({ status: "failed" });
  expect(dispatched).toMatchObject(Array(2).fill({ template: "custom.review", selector: "other" }));
});

it("fails before decision dispatch when a typed alias has the wrong runtime type", async () => {
  const calls: string[] = [];
  const def: WorkflowGraph = {
    ...graph(leaf), nodes: [
      { ...leaf, alias: "result" },
      { id: "decision", type: "decision", timeoutMs: 1000, path: "answer", ports: ["yes"],
        args: { name: "choose", input: { count: "$aliases.result.count:number" } } },
    ],
    edges: [{ from: leaf.id, port: "ok", to: "decision" }, { from: "decision", port: "yes", exit: "done" }],
  };
  const attempt = (count: unknown) => fixture([def], {
    action: async (action, args) => {
      calls.push(action.type);
      return action.type === "decision" && (args.input as { count: unknown }).count === 0 ? { answer: "yes" } : { count };
    },
  }).run();
  expect(await attempt(false)).toMatchObject({ status: "failed" });
  expect(await attempt(0)).toMatchObject({ status: "succeeded" });
  expect(calls).toEqual(["tool", "tool", "decision"]);
});

it("preserves literal JSON Schema references when a graph is revalidated and executed", async () => {
  const args = { schema: { $ref: "input.json", type: "object" }, nested: [{ $ref: "nodes.work", type: "string" }] };
  const definition = graph({ ...leaf, args });
  const calls: unknown[] = [];
  const f = fixture([definition], { action: async (_, input) => { calls.push(input); return {}; } });
  expect((await f.run()).status).toBe("succeeded");
  expect(calls).toEqual([args]);
});
