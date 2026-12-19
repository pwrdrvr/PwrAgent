import { rm } from "node:fs/promises";
import { expect, it } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { mergeEvidence } from "./helpers/factory-merge-evidence";
import { createTempStateDb } from "./sqlite-test-utils";

const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const publication = {
  projectKey: "directory:/fixture", repository: "test/fixture", prNumber: 11,
  prUrl: "https://github.com/test/fixture/pull/11", threadId: "t", threadRef: "fixture",
  threadBackend: "codex", headOid, baseOid, reviewedHeadOid: headOid,
};

it("observes a published PR by default, then admits one authorized head through concurrent owners and restart", async () => {
  const prev = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-merge-publication-");
  let db = StateDb.open(dbPath);
  try {
    const policy = defaultFactoryPolicy({ ref: "main", commitOid: baseOid, found: true });
    policy.autopilot.mode = "semi_auto";
    const merges: string[] = [];
    let time = 1_790_000_000_000;
    const create = (authorized: boolean) => createFactoryConditionalMergeCoordinator(
      new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++time }), {
        now: () => ++time,
        readPolicy: async () => policy,
        readPublicationAuthority: authorized ? async () => "auto_low" : undefined,
        readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLiveObservation: async (gate) => ({
          ...mergeEvidence(headOid, baseOid), lifecycle: "open", draft: false, headOid, checksHeadOid: headOid,
          checksState: "passed", mergeableState: "clean", independentReviewCoversHead: gate.reviewedHeadOid === headOid,
          openReviewBlockers: 0, riskBand: "low", assessmentImpact: "limited",
        }),
        raiseDecisionTodo: async () => { throw new Error("Unexpected decision"); },
        mergePullRequest: async (params) => {
          merges.push(params.headOid);
          return { merged: true, summary: "merged" };
        },
      },
    );
    const observe = create(false);
    const first = await measureSqliteWrites(async () => {
      const gate = await observe.observePublication(publication);
      expect(gate).toMatchObject({
        publication: true, recommendation: "merge", targetHeadOid: headOid,
        assessment: { status: "assessed", baseOid, headOid }, status: "waiting_review_and_ci",
      });
      expect(merges).toEqual([]);
    });
    expectSqliteWriteBudget({
      scenario: "factory-merge-publication-observe", writes: first.writes,
      note: "Attach published PR, record the gate and its observation-only recommendation",
    });
    db.close();
    db = StateDb.open(dbPath);
    const repeat = await measureSqliteWrites(() => create(false).observePublication(publication));
    expect(repeat.writes.commits).toBe(0);
    const admitted = await measureSqliteWrites(async () => {
      await Promise.all([create(true).observePublication(publication), create(true).observePublication(publication)]);
    });
    expectSqliteWriteBudget({
      scenario: "factory-merge-publication-admit", writes: admitted.writes,
      note: "Claim and settle a single authorized merge under duplicate delivery",
    });
    db.close();
    db = StateDb.open(dbPath);
    const replay = await create(true).observePublication(publication);
    expect(replay?.status).toBe("merged");
    expect(merges).toEqual([headOid]);
  } finally {
    db.close();
    if (prev === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prev;
    await rm(tempDir, { force: true, recursive: true });
  }
});
