import path from "node:path";
import { savingsWorker } from "./helpers/savings-worker";
import { readAutomationSavings } from "../automation-savings/summary";
import { savingsPresets } from "@pwragent/shared/automation-savings";
import { expect, it, vi } from "vitest";
import { WorkflowEngine, type WorkflowPorts } from "@pwragent/owner-core/workflow-graph-engine";
import { isRoutingDownshift } from "@pwragent/owner-core/turn-routing-engine";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { AutomationSavingsStore, savingsSignalsSql } from "@pwragent/sqlite-storage/automation-savings-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { buildLiveThreadUsageLine, buildTaskMonitorUsageLine, buildTaskMonitorUsageSnapshot } from "../app-server/thread-usage-math";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "parent", turnId: "parent-turn" };
const target = { ...actor, threadId: "worker", turnId: "child" };
const now = Date.now();

async function fixture(run: (db: StateDb, store: WorkflowGraphStore) => Promise<void>) {
  const { dbPath, tempDir } = createTempStateDb("savings-receipts-");
  const db = StateDb.open(dbPath);
  try {
    await run(db, new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []));
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
}

function engine(store: WorkflowGraphStore, action: WorkflowPorts["action"]) {
  return new WorkflowEngine(store, {
    now: Date.now, action, gate: async () => "ok",
    sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
  });
}

const graph: WorkflowGraph = {
  id: "fixture", slug: "fixture", version: 1, inputs: {}, limits: { maxStepsPerRun: 4, maxIterations: 1 },
  nodes: [{ id: "review", type: "tool", name: "start_review", timeoutMs: 30000 }],
  edges: [{ from: "review", port: "ok", exit: "done" }],
};

async function live(store: SqliteOverlayStore, turn = target, inputTokens = 500000) {
  const line = buildLiveThreadUsageLine({
    ...turn, createdAt: now - 1000, model: "gpt-5.4", tokenUsage: { inputTokens, outputTokens: 100 },
  })!;
  await store.upsertThreadUsageLine({ line });
  expect(line.status).toBe("pending");
  expect(await store.completeThreadUsageTurn({ ...turn, completedAt: now })).toBe(true);
  return line.totalCostMicros;
}

it("uses the completed live ledger even with pending status", () => fixture(async (db) => {
  const ledger = new AutomationSavingsStore(db);
  ledger.record("route", { at: now, kind: "routing", slug: "save", runId: "route",
    measuredMicros: 0, estimatedMicros: 0, units: 1 }, target);
  const cost = await live(new SqliteOverlayStore(db));
  expect(cost).toBeGreaterThan(0);
  expect(ledger.read(0, now, 1)[0]).toMatchObject({ units: 1, measuredMicros: cost });
}));

it.each(["live", "monitor", "snapshot"])("distinguishes absent and zero cache reads on a priced %s line", kind =>
  fixture(async db => {
    const ledger = new AutomationSavingsStore(db);
    const usage = new SqliteOverlayStore(db);
    for (const cachedInputTokens of [undefined, 0, 100]) {
      const id = kind + String(cachedInputTokens);
      const turn = { ...target, turnId: id };
      ledger.record("workflow:" + id + ":1:0", { at: now, kind: "workflow", slug: "ci", runId: id,
        measuredMicros: 0, estimatedMicros: 10000, units: 1 }, turn);
      const tokenUsage = { inputTokens: 5000, cachedInputTokens, outputTokens: 100 };
      const model = "gpt-5.4";
      const line = kind === "live"
        ? buildLiveThreadUsageLine({ ...turn, createdAt: now - 1000, model, tokenUsage })!
        : buildTaskMonitorUsageLine({ backend: actor.backend, monitorId: id, source: "monitor",
          monitorThreadId: turn.threadId, monitorTurnId: id, parentThreadId: actor.threadId, model,
          usage: kind === "snapshot" ? buildTaskMonitorUsageSnapshot({ model, tokenUsage })! : { tokenUsage } });
      await usage.upsertThreadUsageLine({ line });
      if (kind === "live") await usage.completeThreadUsageTurn({ ...turn, completedAt: now });
      const receipt = ledger.workflowReceipts(id)[0]!;
      expect(receipt.measuredMicros).toBeGreaterThan(0);
      expect(receipt.estimatedMicros).toBe(0);
      expect(receipt.promptCacheSavedMicros).toBe(cachedInputTokens === undefined ? undefined : cachedInputTokens ? 225 : 0);
      expect(ledger.read(0, now, 8).find(row => row.runId === id)?.promptCacheSavedMicros).toBe(receipt.promptCacheSavedMicros);
    }
  }));

it("replaces the admission estimate with the completed turn and its recorded cache rate", () => fixture(async (db) => {
  const ledger = new AutomationSavingsStore(db);
  ledger.record("workflow:cache:1:0", { at: now, kind: "workflow", slug: "ci", runId: "cache",
    measuredMicros: 0, estimatedMicros: 200000, units: 1 }, target);
  expect(ledger.workflowReceipts("cache")[0]?.promptCacheSavedMicros).toBeUndefined();
  const usage = new SqliteOverlayStore(db);
  const line = buildLiveThreadUsageLine({
    ...target, createdAt: now - 1000, model: "gpt-5.4", tokenUsage: { inputTokens: 5000, cachedInputTokens: 2000, outputTokens: 100 },
  })!;
  await usage.upsertThreadUsageLine({ line });
  expect(await usage.completeThreadUsageTurn({ ...target, completedAt: now })).toBe(true);
  const discount = Math.round(line.uncachedInputCostMicros * 2 / 3) - line.cachedInputCostMicros;
  expect(discount).toBeGreaterThan(0);
  expect(ledger.workflowReceipts("cache")).toEqual([expect.objectContaining({
    measuredMicros: line.totalCostMicros, estimatedMicros: 0, promptCacheSavedMicros: discount,
  })]);
}));

it.each(["failed", "timed_out"] as const)("keeps paid decisions for a %s script", (status) => fixture(async (db) => {
  const ledger = new AutomationSavingsStore(db);
  const scripts = new ScriptStore(db);
  scripts.finish("script", { slug: "paid", runId: "paid", version: 1, status, logs: [], durationMs: 1,
    toolCallCount: 0, decisionCallCount: 1, agentPromptCount: 0,
    decisionSpend: { measuredMicros: 123, estimatedMicros: 1000, tokens: 200 } }, new Map());
  expect(ledger.read(0, Date.now(), 8)).toContainEqual(expect.objectContaining({
    units: 0, measuredMicros: 123, estimatedMicros: 1000,
  }));
  expect(scripts.runs("script")[0]?.decisionSpend?.measuredMicros).toBe(123);
}));

it("charges the finalized helper line for a managed review exactly once", () => fixture(async (db, store) => {
  const usage = new SqliteOverlayStore(db);
  store.publish(graph);
  const owner = engine(store, async (_, __, ___, accept) => {
    accept(target);
    return { openFindings: 0 };
  });
  await owner.drive(owner.create(graph, {}, actor));
  const line = buildTaskMonitorUsageLine({ backend: actor.backend, monitorId: "review:child", source: "monitor",
    monitorThreadId: target.threadId, monitorTurnId: target.turnId, parentThreadId: actor.threadId, model: "gpt-5.4",
    usage: { tokenUsage: { inputTokens: 1000, outputTokens: 100 } } });
  await usage.upsertThreadUsageLine({ line });
  expect(line.totalCostMicros).toBeGreaterThan(0);
  expect(store.savings().read(0, Date.now(), 8)).toEqual([
    expect.objectContaining({ units: 1, measuredMicros: line.totalCostMicros }),
  ]);
}));

it("keeps cache reads, priced spend and unpriced reservations separate across every baseline and ledger view", () =>
  fixture(async (db, store) => {
    const worker = await savingsWorker(path.dirname(db.raw.name));
    try {
      const batch = { ...graph, nodes: [{ id: "review", type: "decision" as const, timeoutMs: 30000, path: "state",
        ports: ["completed", "stopped"], args: { name: "check", inputs: [1, 2] } }],
        edges: ["completed", "stopped"].map(port => ({ from: "review", port, exit: "done" })) };
      store.publish(batch);
      const owner = engine(store, async () => ({ state: "completed", succeeded: 2,
        usage: { priceStatus: "partial", estimatedCostUsd: 0.000123, pricedItems: 1, unpricedItems: 1,
          promptCacheSavedMicros: 90, inputTokens: 2130 } }));
      const run = owner.create(batch, {}, actor);
      await owner.drive(run);
      expect(run.status).toBe("succeeded");
      const ledger = store.savings();
      const expected = { measuredMicros: 123, estimatedMicros: 1000, promptCacheSavedMicros: 90 };
      expect(ledger.read(0, Date.now(), 2)).toEqual([expect.objectContaining(expected)]);
      const estimates = [];
      for (const baseline of savingsPresets) {
        const { steps, spend } = store.runs(actor, run.id, undefined, baseline);
        expect(steps?.[0]?.accounting).toEqual([expect.objectContaining(expected)]);
        expect(spend).toMatchObject({ measured: 123, estimated: 1000, promptCacheSavedMicros: 90, baseline });
        const summary = await readAutomationSavings({ baseline, days: 7 }, ledger);
        expect(summary).toMatchObject({ measuredUsd: 0.000123, estimatedUsd: 0.001, promptCacheSavedUsd: 0.00009 });
        expect(summary.savedUsd.p50).toEqual(spend!.saved / 1e6);
        estimates.push(spend!.saved);
      }
      expect(estimates).toEqual([200000, 1000000, 2000000, 6000000].map(gross => gross - 1123));
    } finally {
      worker.mockRestore();
    }
  }));

it("charges partial batches, credits only valid successful outcomes and keeps missing price reservations", () =>
  fixture(async (_db, store) => {
    const batch = { ...graph, nodes: [{ id: "review", type: "decision" as const, timeoutMs: 30000, path: "state",
      ports: ["completed", "stopped"], args: { name: "check", inputs: [1, 2, 3, 4] } }],
      edges: ["completed", "stopped"].map((port) => ({ from: "review", port, exit: "done" })) };
    store.publish(batch);
    for (const state of ["completed", "stopped", "unknown"]) {
      const owner = engine(store, async () => ({ state, succeeded: 2, failed: 1, skipped: 1,
        usage: { priceStatus: "partial", estimatedCostUsd: 0.000123, pricedItems: 1, unpricedItems: 1 } }));
      const run = owner.create(batch, {}, actor);
      await owner.drive(run);
      expect(run.status).toBe(state === "unknown" ? "failed" : "succeeded");
      expect(store.savings().workflowReceipts(run.id)[0]?.promptCacheSavedMicros).toBeUndefined();
      expect.soft(store.savings().read(0, Date.now(), 10).find((row) => row.runId === run.id)).toMatchObject({
        units: state === "unknown" ? 0 : 2, measuredMicros: 123, estimatedMicros: 1000,
      });
    }
    const owner = engine(store, async () => ({ state: "completed", succeeded: 2, failed: 2,
      usage: { priceStatus: "unavailable", estimatedCostUsd: 0, unpricedItems: 2, pricedItems: 0 } }));
    const run = owner.create(batch, {}, actor);
    await owner.drive(run);
    expect(store.savings().workflowReceipts(run.id)[0]?.promptCacheSavedMicros).toBeUndefined();
    expect(store.savings().read(0, Date.now(), 10).find((row) => row.runId === run.id)).toMatchObject({
      units: 2, measuredMicros: 0, estimatedMicros: 2000,
    });
  }));

it("does not reinsert an expired admission as new work on terminal delivery", () => fixture(async (db, store) => {
  store.publish(graph);
  const owner = engine(store, async (_, __, ___, accept) => {
    accept(target);
    db.raw.prepare("DELETE FROM automation_savings WHERE turn_id = ?").run(target.turnId);
    return { openFindings: 0 };
  });
  await owner.drive(owner.create(graph, {}, actor));
  expect(store.savings().read(0, Date.now(), 1)).toEqual([]);
}));

it("recovers accepted work after shutdown before terminal delivery without re-dispatch", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  try {
    await fixture(async (db, store) => {
      store.publish(graph);
      const started = Promise.withResolvers<void>();
      const owner = engine(store, async (_, __, signal, accept) => {
        accept(target);
        started.resolve();
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      });
      const run = owner.create(graph, {}, actor);
      const { writes } = await measureSqliteWrites(async () => {
        const driving = owner.drive(run);
        await started.promise;
        owner.suspend();
        await driving;
      });
      expect(store.savings().read(0, Date.now(), 1)[0]).toMatchObject({ units: 0, runId: run.id });
      const pending = store.runs(actor, run.id);
      const [recovered] = store.recover(() => false);
      const dispatch = vi.fn();
      await engine(store, dispatch).drive(recovered!);
      expect(dispatch).not.toHaveBeenCalled();
      const cost = await live(new SqliteOverlayStore(db));
      expect(store.savings().read(0, Date.now(), 1)[0]).toMatchObject({ units: 0, measuredMicros: cost });
      expect(pending.steps).toMatchObject([{ status: "running", accounting: [{ turn: target, units: 0 }] }]);
      const recoveredReceipt = store.runs(actor, run.id);
      expect(recoveredReceipt.spend?.measured).toBe(cost);
      expect(recoveredReceipt.steps).toMatchObject([{
        status: "failed", accounting: [{ turn: target, units: 0, measuredMicros: cost, tokens: 500100 }],
      }]);
      expectSqliteWriteBudget({ scenario: "savings-accepted", note: "One workflow dispatch and durable turn admission before shutdown", writes });
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("reads a run and its steps at one revision while another owner closes the run", () =>
  fixture(async (db, store) => {
    store.publish(graph);
    const owner = engine(store, async () => { owner.suspend(); });
    const run = owner.create(graph, {}, actor);
    await owner.drive(run);
    const other = StateDb.open(db.raw.name);
    const peer = new WorkflowGraphStore(other, path.join(path.dirname(db.raw.name), "graphs"), []);
    const prepare = db.raw.prepare.bind(db.raw);
    let closed = false;
    const queries = vi.spyOn(db.raw, "prepare").mockImplementation(sql => {
      if (!closed && sql.includes("FROM workflow_graph_steps")) {
        closed = peer.failActive(run.id, run.revision, "persistence_failed");
      }
      return prepare(sql);
    });
    try {
      const snapshot = store.runs(actor, run.id);
      expect(closed).toBe(true);
      expect(snapshot.runs[0]?.status).toBe("running");
      expect(snapshot.steps?.[0]?.status).toBe(snapshot.runs[0]?.status);
      expect(store.runs(actor, run.id).steps?.[0]?.status).toBe("failed");
    } finally {
      queries.mockRestore();
      other.close();
    }
  }));

it("bounds run and pinned definition reads independently of unrelated history", () =>
  fixture(async (db, store) => {
    store.publish(graph);
    const run = engine(store, async () => ({})).create(graph, {}, actor);
    const addRun = db.raw.prepare(`INSERT INTO workflow_graph_runs (id, scope, owner, revision, active, summary, checkpoint)
      SELECT ?, scope, owner, revision, active, json_set(summary, '$.slug', 'other'), checkpoint
      FROM workflow_graph_runs WHERE id = ?`);
    const addVersion = db.raw.prepare(`INSERT INTO workflow_graph_versions (slug, version, id, file)
      SELECT slug, ?, id, file FROM workflow_graph_versions WHERE slug = ? AND version = 1`);
    let visits = 0;
    db.raw.function("visit", () => ++visits);
    const prepare = db.raw.prepare.bind(db.raw);
    const queries = vi.spyOn(db.raw, "prepare").mockImplementation(sql =>
      prepare(/^\s*SELECT[\s\S]*FROM workflow_graph_(runs|versions)\b/.test(sql)
        ? sql.replace("WHERE ", "WHERE visit() AND ") : sql));
    try {
      for (let i = 0; i < 16; i++) {
        addRun.run("other-" + i, run.id);
        addVersion.run(i + 2, graph.slug);
      }
      expect(store.runs(actor, run.id, graph.slug).runs[0]?.id).toBe(run.id);
      expect(store.runs(actor, undefined, graph.slug).runs.map(r => r.id)).toEqual([run.id]);
      expect(store.get(graph.slug, graph.version)).toEqual(graph);
      expect(visits).toBe(3);
      expect(store.runs(actor, run.id, "other").runs).toEqual([]);
      expect(store.runs({ ...actor, threadId: "other" }, run.id).runs).toEqual([]);
    } finally {
      queries.mockRestore();
    }
  }));

it("ignores late price revisions for work completed outside the seven-day window", () => fixture(async (db, store) => {
  db.raw.prepare(`INSERT INTO automations
    (automation_id, backend, thread_id, name, status, backlog_policy, created_at, updated_at, payload)
    VALUES ('daily', 'codex', 'test', 'Daily', 'active', 'skip', 0, 0, '{}')`).run();
  const insert = db.raw.prepare(`INSERT INTO automation_runs
    (run_id, automation_id, backend, thread_id, status, trigger, completed_at, created_at, updated_at, payload, accounted_cost_micros)
    VALUES (?, 'daily', 'codex', 'test', 'completed', 'timer', ?, 0, ?, '{}', 500000)`);
  insert.run("old", now - 8 * 86400000, now);
  insert.run("fresh", now, now);
  expect(store.savings().signals(now)).toEqual([]);
  insert.run("second", now, now);
  expect(store.savings().signals(now)).toMatchObject([{ source: "automation", runs: 2, micros: 1000000 }]);
  const plan = JSON.stringify(db.raw.prepare("EXPLAIN QUERY PLAN " + savingsSignalsSql).all({ 1: 0, 2: now }));
  expect(plan).toContain("automation_runs_completed");
  expect(plan.match(/idx_thread_usage_lines_turn/g)).toHaveLength(2);
}));

it("reconciles completed turn tokens as well as price when looking for repeated workflow spend", () => fixture(async (db, store) => {
  const usage = new SqliteOverlayStore(db);
  const factory = new SqliteFactoryWorkflowRunStore(db);
  const ledger = store.savings();
  for (const source of ["factory", "workflow"]) {
    for (const n of [1, 2]) {
      const threadId = source + n;
      const turnId = "turn-" + threadId;
      const turn = { ...target, threadId, turnId };
      if (source === "factory") {
        factory.upsert({ backend: "codex", threadId, workflowId: "build", updatedAt: now, done: [], resumedGates: [],
          running: { stepId: "check", startedAt: now - 1000, turnId } });
      } else {
        ledger.record(threadId, { at: now, kind: "workflow", slug: "check", runId: threadId, units: 1,
          measuredMicros: 0, estimatedMicros: 0 }, turn);
      }
      const cost = await live(usage, turn, 11000);
      expect(cost * 2).toBeLessThan(500000);
    }
  }
  expect(ledger.read(0, now, 2).map(row => row.tokens)).toEqual([11100, 11100]);
  expect(ledger.signals(now)).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: "workflow", runs: 2, tokens: 22200 }),
    expect.objectContaining({ source: "factory", runs: 2, tokens: 22200 }),
  ]));
}));

it("requires two distinct Factory executions with their own paid turns", () => fixture(async (db, store) => {
  const usage = new SqliteOverlayStore(db);
  const factory = new SqliteFactoryWorkflowRunStore(db);
  async function submit(threadId: string, turnId: string, workflowId: string) {
    const cost = await live(usage, { ...target, threadId, turnId });
    factory.upsert({ backend: "codex", threadId, workflowId, updatedAt: now, done: [], resumedGates: [],
      running: { stepId: "build", startedAt: now - 1000, turnId } });
    return cost;
  }
  const cost = await submit("a", "first", "expensive");
  await submit("a", "second", "expensive");
  expect(store.savings().signals()).toEqual([]);
  await submit("b", "third", "expensive");
  expect(store.savings().signals()).toMatchObject([{ source: "factory", slug: "expensive", runs: 2, micros: cost * 3 }]);
  await submit("b", "fourth", "other");
  expect(store.savings().signals()).toEqual([]);
  await submit("c", "fifth", "other");
  expect(store.savings().signals()).toMatchObject([{ slug: "other", runs: 2, micros: cost * 2 }]);
}));

it("never treats a priority to ultrafast upgrade as a saving", () => {
  const target = (serviceTier: string) => ({ backend: "codex" as const, model: "gpt-6.2-sol", serviceTier });
  const check = (before: string, after: string) => isRoutingDownshift({
    original: target(before), effective: target(after), changed: true, diagnostics: [],
    matchedRuleIds: [], matchedRules: [], auditReason: "routed",
  });
  expect(check("priority", "ultrafast")).toBe(false);
  expect(check("ultrafast", "default")).toBe(true);
});

it("uses a median of completed priced live turns for the local calibration reference", () => fixture(async (db) => {
  const usage = new SqliteOverlayStore(db);
  const ledger = new AutomationSavingsStore(db);
  const cost = await live(usage);
  for (let i = 1; i < 5; i++) await live(usage, { ...target, turnId: String(i) });
  ledger.record("route", { at: now, kind: "routing", slug: "save", runId: "route",
    measuredMicros: 0, estimatedMicros: 0, units: 1 }, target);
  const worker = await savingsWorker(path.dirname(db.raw.name));
  try {
    const report = await readAutomationSavings({ days: 7 }, ledger);
    expect(report.calibration).toEqual({ samples: 5, medianUsd: cost / 1e6 });
  } finally {
    worker.mockRestore();
  }
}));

it("shows just the admitted turns of an interrupted fan-out in numeric order", () => fixture(async (_, store) => {
  const batch: WorkflowGraph = {
    ...graph, inputs: { items: "array" }, limits: { ...graph.limits, maxStepsPerRun: 12 },
    nodes: [{ id: "review", type: "foreach", timeoutMs: 30000, items: "input.items", concurrency: 1, failure: "fail",
      action: { type: "tool", name: "start_review", args: { position: "$item" } } }],
  };
  store.publish(batch);
  const owner = engine(store, async (_, args, __, accept) => {
    if (args.position === 2 || args.position === 10) accept({ ...target, turnId: String(args.position) });
    if (args.position === 10) owner.suspend();
    return {};
  });
  const run = owner.create(batch, { items: Array.from({ length: 11 }, (_, i) => i) }, actor);
  await owner.drive(run);
  const receipt = store.runs(actor, run.id);
  expect(receipt.steps?.[0]?.accounting?.map(r => r.turn?.turnId)).toEqual(["2", "10"]);
}));
