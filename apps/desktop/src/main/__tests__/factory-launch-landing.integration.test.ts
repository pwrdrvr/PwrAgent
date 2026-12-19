import { expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { selectFactoryDecisionRoute } from "@pwragent/shared/factory-landing-risk";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import type { GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { createFactoryRiskAssessor } from "../factory/factory-risk-assessment";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { journeySetup } from "./helpers/factory-journey-project";
import { mergeEvidence } from "./helpers/factory-merge-evidence";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const projectKey = "directory:/test/orchard";
const repository = "sample/orchard";
const model = "jev-1.14";
const threadId = "docs";
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);

it("checks both revisions, current decision authority and the separate opt-in before a single low-risk merge", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { tempDir, dbPath } = createTempStateDb("landing-journey-");
  const db = StateDb.open(dbPath);
  const setup = journeySetup(tempDir, projectKey, baseOid, [threadId], db);
  try {
    expect(await setup.assign("ask")).toMatchObject({ ok: true });
    await setup.enable(0.5, "observe");
    const threadRef = setup.refs[0]!;
    const publication = {
      projectKey, repository, prNumber: 1, prUrl: "https://github.com/" + repository + "/pull/1",
      threadId, threadRef, threadBackend: "codex", headOid, reviewedHeadOid: headOid, baseOid,
    };
    const policy = defaultFactoryPolicy({ ref: "main", commitOid: baseOid, found: true });
    policy.autopilot.mode = "semi_auto";
    const path = "docs/example.md";
    const live: GithubPrLiveSnapshot = {
      lifecycle: "open", draft: false, headOid, baseOid, checksPassedAtHead: true, mergeableState: "clean",
      title: "Document box counts", additions: 1, deletions: 0, fileCount: 1,
      patchFiles: [{ path, status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+Count a partial box." }],
      changedFiles: [path], humanApprovals: [], reviewComments: [],
    };
    let primary = repository;
    const owner = factoryLaunchAuthority({
      readSetup: setup.read, primaryRepository: async () => primary, leaseHeld: () => true,
      store: new SqliteFactoryLaunchSpendStore(db),
    });
    const requests: string[] = [];
    const merges: string[] = [];
    const assess = createFactoryRiskAssessor({
      readLivePrSnapshot: async () => ({ ...live }),
      resolveDecisionAuthority: async (key, ref, claimId) => {
        const current = await owner.readRiskAutomation(key, ref);
        if (!current) return;
        const route = selectFactoryDecisionRoute({ ...current, jevModel: model, openaiReady: false });
        if ("hold" in route) return route;
        const { planDigest } = current;
        let reserved = false;
        return {
          ...route, planDigest, expectedApiKeyId: "fixture", reserved: () => reserved,
          prepareDispatch: async () => {
            await owner.reserveSpend({ projectKey: key, threadRef: ref, claimId, planDigest, kind: "decision", maxUsd: route.maxUsd });
            reserved = true;
            return () => {};
          },
        };
      },
      invokeFactoryAssessment: async (_caller, route, packet) => {
        (await route.prepareDispatch())();
        requests.push(String(packet.baseSha));
        return {
          provider: "jev", model, name: "factory_pr_review_v1", version: 1,
          answers: [
            { type: "choice", name: "impact", choice: "limited", confidence: 1 },
            { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
            { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
          ],
        };
      },
    });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db));
    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      readPolicy: async () => policy, readPublicationAuthority: owner.readPublicationAuthority,
      readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async gate => {
        const covers = gate.reviewedHeadOid === live.headOid && gate.publishedBaseOid === live.baseOid;
        const requirements = mergeEvidence(headOid, live.baseOid!);
        const evidence = deriveFactoryEvidence({
          repositoryId: repository, pullRequest: {
            number: publication.prNumber, url: publication.prUrl, title: live.title!, firstParty: true, lifecycle: "open", draft: false,
          },
          revision: { headOid, baseOid: live.baseOid! }, requiredChecks: requirements.requiredChecks,
          checks: requirements.successfulChecks.map(name => ({
            kind: "test", name, headOid, baseOid: live.baseOid, status: "current", source: "github",
          })),
          checkContextsComplete: true, checksTruncated: false, checkRollup: "SUCCESS", reviews: [], reviewCoverage: "complete",
        });
        const risk = await assess({
          ...publication, caller: { backend: "codex", threadId }, policy, live: { ...live }, ready: true,
          reviewedHeadOid: covers ? headOid : undefined, settledReviews: [], evidence,
        });
        return {
          ...requirements, lifecycle: "open", draft: false, headOid, checksHeadOid: headOid,
          checksState: "passed", mergeableState: "clean", independentReviewCoversHead: covers, openReviewBlockers: 0,
          changedFiles: risk.changedFiles, assessment: risk.assessment,
          riskBand: risk.assessment.band, assessmentImpact: risk.decision?.answers.impact,
        };
      },
      raiseDecisionTodo: async () => ({}),
      mergePullRequest: async params => {
        await params.revalidate();
        params.assertCurrent();
        merges.push(params.headOid + "/" + params.baseOid);
        return { merged: true, summary: "Synthetic merge" };
      },
    });
    const deliver = () => coordinator.observePublication(publication);
    const initial = await measureSqliteWrites(deliver);
    expect(initial.result).toMatchObject({
      recommendation: "merge", targetHeadOid: headOid,
      assessment: { status: "assessed", band: "low", model, reservedUsd: 0.02, spendStatus: "unavailable" },
    });
    expectSqliteWriteBudget({ scenario: "factory-launch-landing", writes: initial.writes,
      note: "Record a PR Late publication, reserve one decision and retain an observation-only recommendation" });
    expect(requests).toEqual([baseOid]);
    expect(merges).toEqual([]);
    await setup.enable(0.5, "auto_low");
    live.baseOid = "c".repeat(40);
    expect((await deliver())?.status).not.toBe("merged");
    expect(merges).toEqual([]);
    live.baseOid = baseOid;
    primary = "other/orchard";
    expect((await deliver())?.status).not.toBe("merged");
    primary = repository;
    setup.state.complete = false;
    expect((await deliver())?.status).not.toBe("merged");
    expect(merges).toEqual([]);
    setup.state.complete = true;
    await Promise.all([deliver(), deliver()]);
    expect((await deliver())?.status).toBe("merged");
    expect(merges).toEqual([headOid + "/" + baseOid]);
    expect(requests).toEqual([baseOid]);
    if (process.env.FACTORY_LAUNCH_METRICS === "1") console.info(JSON.stringify({
      fixture: "landing", headOid, baseOid, model, decisions: requests.length, merges: merges.length,
      recommendation: initial.result?.recommendation, reservedUsd: initial.result?.assessment?.reservedUsd,
      spendStatus: initial.result?.assessment?.spendStatus,
    }));
  } finally {
    setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
