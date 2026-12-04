import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { SqliteFactoryReviewCoverageStore } from "@pwragent/sqlite-storage/factory-review-coverage-store";
import { FactoryReviewCoverageRuntime } from "../factory/factory-review-coverage-runtime";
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
