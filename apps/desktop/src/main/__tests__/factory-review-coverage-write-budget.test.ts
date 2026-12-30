import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SqliteFactoryReviewCoverageStore } from "@pwragent/sqlite-storage/factory-review-coverage-store";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import {
  FactoryReviewCoverageRuntime,
  resolveReviewCoverageDecisionPort,
} from "../factory/factory-review-coverage-runtime";
import { createOpenAIDecisionsReviewPort } from "../factory/factory-review-triage-runtime";
import { OpenAIDecisionsService } from "../openai-decisions/openai-decisions-service";
import { OpenAIDecisionStore } from "../storage/openai-decision-store";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import type { ReviewCoverageGitDelta } from "../factory/factory-review-staleness";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const LOGIC: ReviewCoverageGitDelta = {
  files: [{ path: "apps/desktop/src/main/factory/factory-board-loader.ts", added: 12, deleted: 3 }],
  reviewedFootprint: ["apps/desktop/src/main/factory/factory-board-loader.ts"],
  mergeBase: "b".repeat(40),
  interdiff: [],
};

it("stores one Decision Model coverage verdict per (PR, head) and nothing for cached or deterministic reads", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-review-coverage-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryReviewCoverageStore(db);
  let modelCalls = 0;
  const deltas = new Map<string, ReviewCoverageGitDelta>([
    ["d".repeat(40), LOGIC],
    ["e".repeat(40), LOGIC],
    ["f".repeat(40), { files: [], patchEqual: true, interdiff: [] }],
  ]);
  const make = () => new FactoryReviewCoverageRuntime({
    operatorRequiresExactHead: () => false,
    readDelta: async ({ currentHeadSha }) => deltas.get(currentHeadSha)!,
    resolveDecisionPort: async () => ({
      label: "test",
      async ask() {
        modelCalls += 1;
        return { coverage: "covered", dominant_change: "review_finding_fix", narrative_matches_diff: true, residual_risk: "low" };
      },
    }),
    verdicts: store,
    now: () => 1_790_000_000_000,
  });
  const request = (currentHead: string) => ({
    prKey: "github.com/northwind-labs/aster#10",
    projectDir: "/example/aster",
    currentHead,
    baseSha: "b".repeat(40),
    anchor: {
      reviewId: "review-1",
      reviewedHead: "a".repeat(40),
      settled: true,
      openFindings: 0,
      createdAt: 1_000,
      findings: [],
    },
    threads: [],
  });

  const fleet = await measureSqliteWrites(async () => {
    const runtime = make();
    const result = await runtime.evaluate({ ...request("d".repeat(40)), readOnly: true });
    expect(result.verdict).toBe("needs_review");
  });
  expect(modelCalls).toBe(0);
  expect(fleet.writes.commits).toBe(0);
  expect(fleet.writes.walCommits).toBe(0);

  const { writes } = await measureSqliteWrites(async () => {
    const runtime = make();
    // Head 1: one model call, one commit; ten repeat board reads write nothing.
    for (let read = 0; read < 10; read += 1) await runtime.evaluate(request("d".repeat(40)));
    // Exact head and a rebase-only head are deterministic: no model, no write.
    await runtime.evaluate(request("a".repeat(40)));
    await runtime.evaluate(request("f".repeat(40)));
    // Head 2 replaces the PR's row: one model call, one commit.
    await runtime.evaluate(request("e".repeat(40)));
    // A restarted owner reuses the stored verdict: no model call, no write.
    await make().evaluate(request("e".repeat(40)));
  });

  expect(modelCalls).toBe(2);
  expect(writes.commits).toBe(2);
  expect(db.raw.prepare("SELECT count(*) AS total FROM factory_review_coverage_verdicts").get()).toEqual({ total: 1 });
  expectSqliteWriteBudget({
    scenario: "factory-review-coverage-verdicts",
    note: "One commit per Decision Model coverage verdict per (PR, head); zero commits for repeat board reads, exact-head and rebase-only fast passes, and a restarted owner reusing the stored verdict.",
    writes,
  });
});

it.each([true, false])("orders overlapping owners at the same millisecond (old finishes first: %s)", async (oldFirst) => {
  const dir = await mkdtemp(path.join(tmpdir(), "review-owners-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = new SqliteFactoryReviewCoverageStore(db);
  const request = {
    prKey: "example#1", projectDir: "/example", currentHead: "b".repeat(40),
    anchor: { reviewId: "r", reviewedHead: "a".repeat(40), settled: true, openFindings: 0, createdAt: 1, findings: [] },
    threads: [], waitForModel: true,
  };
  const now = 100;
  const make = (answer: Promise<boolean>) => new FactoryReviewCoverageRuntime({
    now: () => now,
    verdicts: store,
    operatorRequiresExactHead: () => false,
    readDelta: async () => LOGIC,
    readPostReviewTurns: async () => [],
    resolveDecisionPort: async () => ({
      label: "test",
      ask: async () => ({
        coverage: "covered", dominant_change: "review_finding_fix",
        residual_risk: "medium", narrative_matches_diff: await answer,
      }),
    }),
  });
  const late = Promise.withResolvers<boolean>();
  const old = Promise.withResolvers<boolean>();
  const oldResult = make(old.promise).evaluate({ ...request, currentHead: "c".repeat(40) });
  const racing = make(late.promise).evaluate(request);
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (oldFirst) {
    old.resolve(false);
    await oldResult;
  }
  const winner = await make(Promise.resolve(true)).evaluate(request);
  expect(winner.verdict).toBe("covered");
  late.resolve(false);
  expect.soft(await racing).toEqual(winner);
  old.resolve(false);
  expect((await oldResult).verdict).toBe("needs_review");
  const restarted = make(Promise.resolve(false));
  expect(await restarted.evaluate({ ...request, turnCursor: "later" })).toEqual(winner);
  expect(restarted.modelCallCount).toBe(0);
});

// Each reset module graph has its own start counter and database connection,
// as two processes sharing a profile do.
it.each([
  { repairFirst: true, advanced: undefined },
  { repairFirst: false, advanced: undefined },
  { repairFirst: true, advanced: "original" },
  { repairFirst: false, advanced: "original" },
  { repairFirst: true, advanced: "repair" },
])("keeps repair evidence when separate processes start in one millisecond ($repairFirst, $advanced)", async ({ repairFirst, advanced }) => {
  const dir = await mkdtemp(path.join(tmpdir(), "review-processes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  cleanups.push(() => { vi.unstubAllEnvs(); });
  const repairTurns = [{ request: "Fix the guard", outcome: "Changed the condition" }];
  const startProcess = async () => {
    vi.resetModules();
    const { FactoryReviewCoverageRuntime: Runtime } = await import("../factory/factory-review-coverage-runtime");
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(() => db.close());
    return (options: {
      answer?: Promise<boolean>;
      turns?: typeof repairTurns;
      now?: number;
      strict?: boolean;
      readOnly?: boolean;
      prKey?: string;
    }) => {
      const runtime = new Runtime({
        now: () => options.now ?? 100,
        verdicts: new SqliteFactoryReviewCoverageStore(db),
        operatorRequiresExactHead: () => options.strict ?? false,
        readDelta: async () => LOGIC,
        readPostReviewTurns: async () => options.turns ?? [],
        resolveDecisionPort: async () => ({
          label: "test",
          ask: async () => ({
            coverage: "covered", dominant_change: "review_finding_fix",
            residual_risk: "medium", narrative_matches_diff: await options.answer,
          }),
        }),
      });
      return runtime.evaluate({
        prKey: options.prKey ?? "example#1", projectDir: "/example", currentHead: "b".repeat(40),
        anchor: { reviewId: "r", reviewedHead: "a".repeat(40), settled: true, openFindings: 0, createdAt: 1, findings: [] },
        threads: [], waitForModel: true, readOnly: options.readOnly ?? false,
      }).then((result) => ({ ...result, asks: runtime.modelCallCount }));
    };
  };
  const original = await startProcess();
  const repair = await startProcess();
  // An unrelated read moves only this process's start counter.
  if (advanced) await (advanced === "original" ? original : repair)({ prKey: "example#2", strict: true });

  const approval = Promise.withResolvers<boolean>();
  const rejection = Promise.withResolvers<boolean>();
  const originalResult = original({ answer: approval.promise });
  const repairResult = repair({ answer: rejection.promise, turns: repairTurns });
  const { writes } = await measureSqliteWrites(async () => {
    const finish = [
      async () => { rejection.resolve(false); await repairResult; },
      async () => { approval.resolve(true); await originalResult; },
    ];
    for (const step of repairFirst ? finish : finish.reverse()) await step();
  });
  expect(writes.statements).toBe(2);
  expect(writes.rowsChanged).toBe(repairFirst ? 1 : 2);

  const restarted = await startProcess();
  const lookup = { turns: repairTurns, readOnly: true };
  expect(await restarted(lookup)).toMatchObject({ reasonCode: "decision_model_rejected", asks: 0 });
  expect(await restarted({ ...lookup, strict: true })).toMatchObject({ verdict: "needs_review", asks: 0 });

  // The next millisecond's evidence still replaces the row.
  const newer = [...repairTurns, { request: "Handle empty input", outcome: "Added a guard" }];
  await original({ answer: Promise.resolve(true), turns: newer, now: 101 });
  expect(await repair({ turns: newer, readOnly: true })).toMatchObject({ reasonCode: "decision_model_covered", asks: 0 });

  // Two owners asking about the same evidence share the first stored answer.
  const slow = Promise.withResolvers<boolean>();
  const loser = original({ answer: slow.promise, turns: repairTurns, now: 102 });
  await repair({ answer: Promise.resolve(false), turns: repairTurns, now: 102 });
  slow.resolve(true);
  expect((await loser).reasonCode).toBe("decision_model_rejected");
});

// Each pair arrives in both orders, so a rank cannot depend on completion.
it.each([
  { name: "added turns in the same millisecond", a: ["rc:x", 100.001], b: ["rc:x:t1", 100], winner: "rc:x:t1" },
  { name: "a bare scope in the next millisecond", a: ["rc:x:t1", 100.999], b: ["rc:x", 101], winner: "rc:x" },
  { name: "another decision by start order", a: ["rc:x:t1", 100], b: ["rc:y", 100.001], winner: "rc:y" },
  { name: "a scope that only shares a prefix", a: ["rc:x", 100.001], b: ["rc:xy", 100], winner: "rc:x" },
  { name: "other evidence at an equal start", a: ["rc:x:t1", 100], b: ["rc:x:t2", 100], winner: undefined },
] as const)("ranks $name", async ({ a, b, winner }) => {
  const dir = await mkdtemp(path.join(tmpdir(), "review-rank-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = new SqliteFactoryReviewCoverageStore(db);
  for (const [prKey, order] of [["example#1", [a, b]], ["example#2", [b, a]]] as const) {
    for (const [cacheKey, judgedAt] of order) {
      store.record({
        prKey, headOid: "b".repeat(40), cacheKey, verdict: "covered",
        reasonCode: "decision_model_covered", reason: "test", judgedAt,
      });
    }
    // Without a winner, neither is known to be newer and the stored row stays.
    expect(store.read(prKey, winner ?? order[0][0])).toBeDefined();
  }
});

it("batches Factory OpenAI Decisions coverage and triage usage writes instead of committing per call", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-decisions-usage-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const overlay = new SqliteOverlayStore(db);
  const service = new OpenAIDecisionsService({
    store: new OpenAIDecisionStore(db),
    readApiKey: async () => "sk-test-factory-budget-key",
    readAccountSettings: () => ({}),
    profileId: () => "test-profile",
    recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
  });
  const recordUsage = (entry: Parameters<OpenAIDecisionsService["recordAttemptsUsage"]>[0]) =>
    service.recordAttemptsUsage(entry);
  const fetchImpl: typeof globalThis.fetch = async () => new Response(JSON.stringify({
    model: OPENAI_DECISIONS_MODEL,
    answers: [
      { type: "choice", name: "coverage", choice: "covered" },
      { type: "choice", name: "category", choice: "logic" },
    ],
    usage: {
      input_tokens: 1_000,
      input_tokens_details: { cached_tokens: 400, cache_write_tokens: 0 },
      output_tokens: 5,
    },
  }), { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_factory_budget" } });

  const coveragePort = await resolveReviewCoverageDecisionPort({
    settings: {
      resolveDecisionModelSettings: () => ({ model: "off", local: { enabled: false }, jev: { enabled: false } }),
      resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
      resolveOpenAIDecisionsApiKey: async () => "sk-test-factory-budget-key",
      resolveDecisionApiKey: async () => undefined,
      hasOpenAIDecisionsApiKey: async () => true,
      hasDecisionApiKey: async () => false,
    },
    fetchImpl,
    recordUsage,
  });
  const triagePort = createOpenAIDecisionsReviewPort({
    apiKey: "sk-test-factory-budget-key",
    fetchImpl,
    recordUsage,
  });

  const { writes } = await measureSqliteWrites(async () => {
    // 60 triage calls + 4 coverage calls = 64 OpenAI Decisions HTTP calls:
    // coalesced by the 50-request batcher into 2 SQLite commits (at 50 and on flush), never 64.
    for (let index = 0; index < 60; index += 1) {
      await triagePort.tagUnit({
        id: `u-${index}`,
        path: `src/file-${index}.ts`,
        header: "@@ -1,1 +1,2 @@",
        diff: `+export const v = ${index};`,
        additions: 1,
        deletions: 0,
        kind: "hunk",
      });
    }
    for (let index = 0; index < 4; index += 1) {
      await coveragePort!.ask({ pr: index }, AbortSignal.timeout(5_000));
    }
    await service.flushUsage();
  });

  expect(writes.commits).toBe(2);
  expectSqliteWriteBudget({
    scenario: "factory-decisions-usage-batched",
    note: "60 review-triage calls plus 4 review-coverage calls through the shared OpenAI Decisions batcher: 2 SQLite commits (at 50 calls and on flush) instead of 64, without dummy turn rows. ~113 KB WAL per large PR triage (~5.8 MB/day at 50 large triages/day); 0 commits idle.",
    writes,
  });
});
