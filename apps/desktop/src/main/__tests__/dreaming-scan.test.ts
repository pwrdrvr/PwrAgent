import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadToolInvocationStatus } from "@pwragent/shared/contracts/normalized-app-server";
import { AutomationSavingsStore, dreamingSample } from "@pwragent/sqlite-storage/automation-savings-store";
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
