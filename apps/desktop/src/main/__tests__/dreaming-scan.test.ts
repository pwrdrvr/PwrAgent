import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { ThreadToolInvocationRecord, ThreadToolInvocationStatus } from "@pwragent/shared/contracts/normalized-app-server";
import { AutomationSavingsStore, dreamingSample } from "@pwragent/sqlite-storage/automation-savings-store";
import { rankDreaming } from "@pwragent/owner-core/dreaming-proposals";
import { readDreaming } from "../automation-savings/summary";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { savingsWorker } from "./helpers/savings-worker";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const now = Date.UTC(2026, 11, 15, 12);
const target = { source: "procedure", slug: "rg_then_sed" };
let tempDir: string;
let db: StateDb;
let ledger: AutomationSavingsStore;

beforeEach(() => {
  const fixture = createTempStateDb("dreaming-scan-");
  tempDir = fixture.tempDir;
  db = StateDb.open(fixture.dbPath);
  ledger = new AutomationSavingsStore(db);
  vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  removeTempStateDbDir(tempDir);
});

async function pair(turnId: string, first: ThreadToolInvocationStatus, second: ThreadToolInvocationStatus, at: number, tokens: number, command = "sed -n 1p") {
  await new SqliteOverlayStore(db).upsertThreadToolInvocations({
    invocations: [first, second].map((status, index) => ({
      backend: "codex", threadId: "t", turnId, itemId: String(index), invocationId: turnId + "-" + index,
      toolName: "exec_command", normalizedCommand: index ? command : "rg example", category: "shell", status,
      observedAt: at + index, updatedAt: at + index, outputChars: tokens * 4, outputLines: 1, estimatedOutputTokens: tokens,
      warningLines: 0, errorLines: 0, infoLines: 0, debugLines: 0, outputTruncated: false, noisy: false,
    })),
  });
}

async function baseline() {
  await pair("a", "completed", "completed", now - 10, 20000);
  await pair("b", "completed", "completed", now - 5, 20000);
}

it("counts a failed first command as a failed procedure even when the second command costs less", async () => {
  await baseline();
  const study = dreamingSample(db.raw, now, [], false, { ...target, id: "one" }).study!;
  await pair("c", "failed", "completed", now + 1, 500);
  await pair("d", "completed", "completed", now + 4, 500);
  expect(dreamingSample(db.raw, now + 6, [study], false).evaluations).toMatchObject([
    { status: "regressed", beforeSuccessPct: 100, afterSuccessPct: 50, afterRuns: 2 },
  ]);
});

it("does not classify unresolved or cancelled pairs as repeated completed work", async () => {
  await pair("a", "in_progress", "completed", now - 8, 20000);
  await pair("b", "cancelled", "completed", now - 4, 20000);
  expect(ledger.signals(now)).toEqual([]);
});

it("waits for the first command to finish and counts its redelivery once", async () => {
  await baseline();
  const study = dreamingSample(db.raw, now, [], false, { ...target, id: "one" }).study!;
  const progress = () => dreamingSample(db.raw, now + 6, [study], false).evaluations[0]!;
  await pair("c", "in_progress", "completed", now + 1, 500);
  expect(progress().afterRuns).toBe(0);
  await pair("d", "completed", "completed", now + 4, 500);
  expect(progress()).toMatchObject({ afterRuns: 1, status: "collecting" });
  await pair("c", "failed", "completed", now + 1, 500);
  await pair("c", "failed", "completed", now + 1, 500);
  expect(progress()).toMatchObject({ afterRuns: 2, afterSuccessPct: 50, status: "regressed" });
});

it("shares a burst of Dreaming previews per profile and sees newly committed evidence on the next scan", async () => {
  const launches = await savingsWorker(tempDir);
  const previews = await Promise.all(Array.from({ length: 4 }, () => readDreaming(new AutomationSavingsStore(db), true)));
  expect(previews.every(p => p.preview?.candidates.length === 0)).toBe(true);
  expect(launches).toHaveBeenCalledTimes(1);
  await baseline();
  expect((await readDreaming(ledger, true)).preview?.candidates).toMatchObject([{ ...target, runs: 2 }]);
  expect(launches).toHaveBeenCalledTimes(2);
});

it("does not share a queued scan across incompatible project resolvers", async () => {
  const launches = await savingsWorker(tempDir);
  await Promise.all([
    readDreaming(ledger, true),
    readDreaming(ledger, true, undefined, undefined, () => "directory:/project"),
  ]);
  expect(launches).toHaveBeenCalledTimes(2);
});

it("batches readers arriving after dispatch behind a fresh snapshot", async () => {
  const launches = await savingsWorker(tempDir);
  const started = Promise.withResolvers<void>();
  const resolve = launches.getMockImplementation()!;
  launches.mockImplementationOnce((...args) => {
    started.resolve();
    return resolve(...args);
  });
  const first = readDreaming(ledger, true);
  await started.promise;
  await baseline();
  const next = await Promise.all(Array.from({ length: 3 }, () => readDreaming(ledger, true)));
  // The first scan may have already opened its snapshot when the writer committed.
  await first;
  expect(next.map(r => r.preview?.candidates[0]?.runs)).toEqual([2, 2, 2]);
  expect(launches).toHaveBeenCalledTimes(2);
});

it("isolates failed adoptions from queued readers and shares only the requested preview", async () => {
  await baseline();
  const launches = await savingsWorker(tempDir);
  const failed = readDreaming(ledger, false, { ...target, slug: "missing", id: "missing" });
  const status = readDreaming(ledger);
  const preview = readDreaming(ledger, true);
  await expect(failed).rejects.toThrow("Insufficient recent evidence");
  expect((await status).preview).toBeUndefined();
  expect((await preview).preview?.candidates).toMatchObject([{ ...target, runs: 2 }]);
  expect(ledger.studies()).toEqual([]);
  expect(launches).toHaveBeenCalledTimes(2);
});

it("returns both tracked baselines when two adoptions finish, even with a duplicate delivery", async () => {
  await baseline();
  await pair("c", "completed", "completed", now - 8, 20000, "cat example");
  await pair("d", "completed", "completed", now - 3, 20000, "cat example");
  const launches = await savingsWorker(tempDir);
  const results = await Promise.all(["one", "two", "two"].map(id =>
    readDreaming(new AutomationSavingsStore(db), false, { ...target, slug: id === "one" ? target.slug : "rg_then_cat", id })));
  expect(ledger.studies()).toHaveLength(2);
  expect(results.at(-1)?.evaluations.map(e => e.id)).toEqual(["two", "one"]);
  expect(launches).toHaveBeenCalledTimes(2);
});

it("never seals a still-collecting sample when an unrelated await crosses the deadline", async () => {
  await baseline();
  ledger.track(dreamingSample(db.raw, now, [], false, { ...target, id: "one" }).study!);
  const result = dreamingSample(db.raw, now + 1, ledger.studies(), false);
  ledger.finishStudies(result.evaluations, now + 8 * 86_400_000);
  expect(ledger.studies()[0]!.final).toBeUndefined();
});

it("keeps both versions of the built-in graph for saved inputs and checkpoints", async () => {
  const { builtinWorkflows } = await import("../workflows/builtin-workflows");
  const { WorkflowGraphStore } = await import("@pwragent/sqlite-storage/workflow-graph-store");
  const store = new WorkflowGraphStore(db, tempDir, builtinWorkflows);
  const { WorkflowEngine } = await import("@pwragent/owner-core/workflow-graph-engine");
  const actor = { backend: "codex" as const, threadId: "original", turnId: "1" };
  const engine = new WorkflowEngine(store, {
    now: () => now, sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    gate: async () => "ok",
    action: async () => ({ inputs: [], count: 0 }),
  });
  const old = engine.create(store.get("dreaming", 1), {}, actor);
  old.status = "cancelled";
  store.save(old);
  const replay = engine.retry(store.load(actor, old.id), actor, "entry");
  expect(await engine.drive(replay)).toMatchObject({ exit: "no_waste" });
  expect(store.get("dreaming", 1).inputs).toEqual({});
  expect(store.get("dreaming").version).toBe(2);
  expect(store.list().filter(g => g.slug === "dreaming")).toHaveLength(1);
});

it("ranks and measures dispatched roles by the admitted project even without a conversation", async () => {
  await savingsWorker(tempDir);
  const projectKey = "directory:/dispatch";
  const parent = "directory:/origin";
  const resolve = (_: string, id: string) => id === "lead" ? parent : undefined;
  const insert = db.raw.prepare("INSERT INTO task_edges(id,parent_backend,parent_thread,backend,thread,metadata) VALUES (?, ?, ?, ?, ?, ?)");
  for (const [i, origin] of ["lead", "operator:2", "lead", "operator:4", "lead"].entries()) {
    insert.run(String(i), "codex", origin, "codex", "child-" + i, JSON.stringify({
      projectKey: i === 4 ? parent : projectKey, roleSlug: "review", finishedAt: now - 10 + i,
      ...([2, 3].includes(i) ? { status: "completed" } : { status: "failed", failure: "timeout" }),
    }));
  }
  const rows = dreamingSample(db.raw, now, [], true).evidence!;
  const ranked = rankDreaming(rows, {}, resolve);
  expect.soft(ranked.proposals).toMatchObject([{ projectKey, slug: "review.timeout", runs: 4, failures: 2 }]);
  expect(rankDreaming(rows, {}, resolve, undefined, new Set([parent])).proposals).toEqual([]);
  expect.soft(rankDreaming(rows, { projectKey: parent }, resolve).proposals).toEqual([]);
  db.setMeta("dreaming.studies", JSON.stringify([{
    id: "study", builderKey: "dream-build-" + "a".repeat(64), projectKey, source: "role", slug: "review.timeout",
    startedAt: now - 9, beforeRuns: 2, metric: "failurePct", before: 100,
  }]));
  expect((await readDreaming(ledger, false, undefined, undefined, resolve)).evaluations)
    .toMatchObject([{ projectKey, afterRuns: 2, after: 0, status: "improved" }]);
});

it("includes successful role controls without spend and keeps retry evidence separate from the classifier", () => {
  for (const [i, status] of ["failed", "failed", "completed"].entries()) {
    db.raw.prepare("INSERT INTO task_edges(id,parent_backend,parent_thread,backend,thread,metadata) VALUES (?, ?, ?, ?, ?, ?)")
      .run(String(i), "codex", "lead", "codex", "role", JSON.stringify({
        status, roleSlug: "review", finishedAt: now - i, failure: status === "failed" ? "timeout" : undefined,
      }));
  }
  const sample = dreamingSample(db.raw, now, [], true);
  expect(sample.preview!.candidates).toEqual([]);
  expect(sample.evidence!.filter(r => r.slug === "review.timeout").map(r => r.success).sort()).toEqual([0, 0, 1]);
});

function call(turnId: string, n: number, command: string, status: "failed" | "completed" = "completed"): ThreadToolInvocationRecord {
  return {
    backend: "codex", threadId: "scoped", turnId, itemId: String(n), invocationId: turnId + "-" + n,
    toolName: "exec_command", normalizedCommand: command, category: "shell", status, observedAt: now - 50 + n,
    updatedAt: now, outputChars: 4, outputLines: 1, estimatedOutputTokens: 1, warningLines: 0,
    errorLines: 0, infoLines: 0, debugLines: 0, outputTruncated: false, noisy: false,
  };
}

it("uses a settled family once across raw overlap, replay and no-match searches", async () => {
  const store = new SqliteOverlayStore(db);
  const rows = [
    call("mixed", 0, "pnpm test PRIVATE", "failed"), call("mixed", 1, "pnpm test other"),
    call("mixed", 2, "rg secret", "failed"), call("mixed", 3, "rg secret"),
    call("mixed", 4, "sed PRIVATE"),
  ];
  rows[2]!.exitCode = 1;
  await store.upsertThreadToolInvocations({ invocations: rows });
  for (let pass = 0; pass < 2; pass++) {
    for (const row of rows) store.observeToolCompletion(row, false);
    store.finishToolTurn("codex", "scoped", "mixed");
  }
  const controls = [call("mixed", 4, "sed PRIVATE"), call("clean", 0, "sed PRIVATE")];
  await store.upsertThreadToolInvocations({ invocations: [controls[1]!] });
  for (const row of controls) {
    store.observeToolCompletion(row, false);
    store.finishToolTurn("codex", "scoped", row.turnId!);
  }
  const { evidence } = dreamingSample(db.raw, now, [], true);
  expect(evidence?.filter(r => r.source === "tool")).toHaveLength(4);
  expect(evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ slug: "pnpm-test", tokens: 2, success: 0, retries: 0 }),
    expect.objectContaining({ slug: "rg", tokens: 2, success: 1, retries: 0 }),
    expect.objectContaining({ slug: "rg_then_sed", success: 1 }),
  ]));
  expect(JSON.stringify(ledger.toolControls())).not.toMatch(/secret|PRIVATE/);
});

it("keeps incident-only gaps as boundaries for mixed raw turns", async () => {
  const store = new SqliteOverlayStore(db);
  await store.upsertThreadToolInvocations({ invocations: [
    call("gap", 0, "rg hidden"), call("gap", 2, "sed hidden"),
  ] });
  await store.persistThreadToolInvocationBoundary({ invocation: call("gap", 1, "cat hidden"), alerts: [] });
  expect(dreamingSample(db.raw, now, [], true).evidence?.map(row => row.slug).sort()).toEqual(["rg", "sed"]);
});

it("matches dense history under duplicate deliveries, unknown calls and sparse incidents", async () => {
  const store = new SqliteOverlayStore(db);
  let run = 0;
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(
    fc.constantFrom("pnpm test A", "pnpm test B", "rg hidden", "cat hidden", "pwd"),
    fc.boolean(), fc.boolean(), fc.boolean(),
  ), { minLength: 1, maxLength: 12 }), async steps => {
    const turnId = "round-" + run++;
    const rows = steps.map(([command, failed, error], i) => ({
      ...call(turnId, i, command, failed ? "failed" : "completed"), threadId: turnId, errorLines: Number(error),
    }));
    await store.upsertThreadToolInvocations({ invocations: rows });
    const read = () => dreamingSample(db.raw, now, [], true).evidence!.filter(row => row.threadId === turnId)
      .sort((a, b) => a.slug.localeCompare(b.slug));
    const expected = read();
    for (const [i, row] of rows.entries()) {
      store.observeToolCompletion(row, steps[i]![3]);
      store.observeToolCompletion(row, false);
    }
    store.finishToolTurn("codex", turnId, turnId);
    store.finishToolTurn("codex", turnId, turnId);
    expect(read()).toEqual(expected);
  }), { numRuns: 5 });
});

it("bounds the owner-local control sample, including repeated settlement, without writing history", () => {
  const store = new SqliteOverlayStore(db);
  for (let n = 0; n < 2300; n++) {
    const row = call("clean-" + n, 0, "pnpm test /private");
    store.observeToolCompletion(row, false);
    store.finishToolTurn("codex", "scoped", row.turnId!);
  }
  expect(ledger.toolControls()).toHaveLength(2048);
  expect(db.raw.prepare("SELECT count(*) FROM thread_tool_turn_summaries").pluck().get()).toBe(0);
  expect(dreamingSample(db.raw, now, [], true).evidence).toHaveLength(2048);
});
