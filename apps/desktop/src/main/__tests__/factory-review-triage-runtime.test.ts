import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import {
  FACTORY_REVIEW_MAX_FILES_PER_BATCH,
  FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT,
} from "@pwragent/shared/factory-review-triage";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { runGitCommand } from "../app-server/git-executable";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { createFactoryAutopilotSteward } from "../factory/factory-autopilot-steward";
import {
  createGitReviewTriagePort,
  createHeuristicDecisionPort,
  createOpenAIDecisionsReviewPort,
  createSystemOneReviewDecisionPort,
  resolveTier1DecisionPort,
  runTwoTierReviewTriage,
  type ReviewTriageDecisionPort,
  type ReviewTriageTier2Port,
} from "../factory/factory-review-triage-runtime";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function initTempGitRepo(): Promise<{
  dir: string;
  baseOid: string;
  firstHead: string;
  linearSecondHead: string;
  rebasedHead: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-review-triage-git-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args: string[]) => {
    const res = await runGitCommand(dir, args, {
      timeout: 5_000,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Aster Fixture",
        GIT_AUTHOR_EMAIL: "aster@northwind.example",
        GIT_COMMITTER_NAME: "Aster Fixture",
        GIT_COMMITTER_EMAIL: "aster@northwind.example",
      },
    });
    return res.stdout.trim();
  };

  await git("init", "-b", "main");
  await writeFile(path.join(dir, "AGENTS.md"), "# Repo Rules\n- Keep retry loops bounded.\n");
  await writeFile(path.join(dir, "retry.ts"), "export const MAX_RETRIES = 3;\n");
  await git("add", ".");
  await git("commit", "-m", "Initial baseline");
  const baseOid = await git("rev-parse", "HEAD");

  // Commit 1 on branch
  await git("checkout", "-b", "feat/retry-policy");
  await writeFile(path.join(dir, "retry.ts"), "export const MAX_RETRIES = 4;\nexport const JITTER_MS = 50;\n");
  await git("add", "retry.ts");
  await git("commit", "-m", "Add retry jitter constant");
  const firstHead = await git("rev-parse", "HEAD");

  // Commit 2 linear child of firstHead
  await writeFile(path.join(dir, "retry.ts"), "export const MAX_RETRIES = 5;\nexport const JITTER_MS = 75;\n");
  await git("add", "retry.ts");
  await git("commit", "-m", "Tune retry jitter window");
  const linearSecondHead = await git("rev-parse", "HEAD");

  // Rebased/force-pushed branch off baseOid (firstHead is NOT an ancestor of rebasedHead)
  await git("checkout", "-b", "feat/rebased", baseOid);
  await writeFile(path.join(dir, "retry.ts"), "export const MAX_RETRIES = 6;\nexport const JITTER_MS = 100;\n");
  await git("add", "retry.ts");
  await git("commit", "-m", "Rebased retry jitter change");
  const rebasedHead = await git("rev-parse", "HEAD");

  return { dir, baseOid, firstHead, linearSecondHead, rebasedHead };
}

async function openTestEngine(overrides?: { alwaysHuman?: string[]; maxAgentBatches?: number; threshold?: number }) {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-triage-db-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = {
    ...base,
    autopilot: { ...base.autopilot, mode: "enforce" as const },
    review: {
      ...base.review,
      maxAgentBatches: overrides?.maxAgentBatches ?? 2,
      threshold: overrides?.threshold ?? 0.5,
    },
    seats: {
      ...base.seats,
      alwaysHuman: overrides?.alwaysHuman ?? ["**/auth/**"],
    },
  };
  return { engine, policy, nextClock: () => ++clock };
}

describe("factory review triage runtime", () => {
  it("uses real Git ancestry to choose delta on linear push and full_fallback on force-push/rebase", async () => {
    const repo = await initTempGitRepo();
    const gitPort = createGitReviewTriagePort();

    expect(await gitPort.isAncestor(repo.dir, repo.firstHead, repo.linearSecondHead)).toBe(true);
    expect(await gitPort.isAncestor(repo.dir, repo.firstHead, repo.rebasedHead)).toBe(false);
    expect(await gitPort.countCommits(repo.dir, repo.firstHead, repo.linearSecondHead)).toBe(1);

    const { engine, policy, nextClock } = await openTestEngine();
    const projectKey = `directory:${repo.dir}`;
    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 282,
      title: "Add retry jitter policy",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/282",
      policy,
      headOid: repo.firstHead,
      baseOid: repo.baseOid,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    // Round 1 on firstHead -> first_review
    const r1 = await runTwoTierReviewTriage({
      engine,
      projectKey,
      runId: attached.run.id,
      projectDir: repo.dir,
      headOid: repo.firstHead,
      baseOid: repo.baseOid,
      prTitle: "Add retry jitter policy",
      git: gitPort,
      decision: createHeuristicDecisionPort(),
      now: nextClock,
    });
    expect(r1.snapshot.scope).toBe("first_review");
    expect(r1.snapshot.headOid).toBe(repo.firstHead);

    // Push linearSecondHead -> delta re-review (firstHead is ancestor)
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "pr_observed",
      prNumber: 282,
      prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/282",
      headOid: repo.linearSecondHead,
      baseOid: repo.baseOid,
      checksState: "passed",
      at: nextClock(),
    });
    const r2 = await runTwoTierReviewTriage({
      engine,
      projectKey,
      runId: attached.run.id,
      projectDir: repo.dir,
      headOid: repo.linearSecondHead,
      baseOid: repo.baseOid,
      prTitle: "Add retry jitter policy",
      git: gitPort,
      decision: createHeuristicDecisionPort(),
      now: nextClock,
    });
    expect(r2.snapshot.scope).toBe("delta");
    expect(r2.snapshot.lastReviewedHeadOid).toBe(repo.firstHead);
    expect(r2.snapshot.commitCount).toBe(1);
    expect(r2.snapshot.commitsTable.filter((c) => c.isHead)).toHaveLength(1);
    expect(r2.snapshot.commitsTable.find((c) => c.oid === repo.firstHead)?.superseded).toBe(true);

    // Force-push / rebase to rebasedHead -> full_fallback even with 1 commit!
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "pr_observed",
      prNumber: 282,
      prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/282",
      headOid: repo.rebasedHead,
      baseOid: repo.baseOid,
      checksState: "passed",
      at: nextClock(),
    });
    const r3 = await runTwoTierReviewTriage({
      engine,
      projectKey,
      runId: attached.run.id,
      projectDir: repo.dir,
      headOid: repo.rebasedHead,
      baseOid: repo.baseOid,
      prTitle: "Add retry jitter policy",
      git: gitPort,
      decision: createHeuristicDecisionPort(),
      now: nextClock,
    });
    expect(r3.snapshot.scope).toBe("full_fallback");
    expect(r3.snapshot.lastReviewedHeadOid).toBe(repo.linearSecondHead);
  });

  it("caps Tier-2 agent dispatches at maxAgentBatches and caps findings at 3 per batch", async () => {
    const { engine, policy, nextClock } = await openTestEngine({ maxAgentBatches: 2, threshold: 0.5 });
    const projectKey = "directory:/aster";
    const head = "b".repeat(40);
    const base = "a".repeat(40);

    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 301,
      title: "Refactor API, DB, and UI handlers",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/301",
      policy,
      headOid: head,
      baseOid: base,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    const multiCategoryDiff = [
      "diff --git a/src/api/routes.ts b/src/api/routes.ts",
      "--- a/src/api/routes.ts",
      "+++ b/src/api/routes.ts",
      "@@ -1,1 +1,2 @@",
      " export const api = 1;",
      "+export const apiV2 = 2;",
      "diff --git a/src/db/migration.sql b/src/db/migration.sql",
      "--- a/src/db/migration.sql",
      "+++ b/src/db/migration.sql",
      "@@ -1,1 +1,2 @@",
      " SELECT 1;",
      "+ALTER TABLE jobs ADD COLUMN retries INTEGER;",
      "diff --git a/src/ui/Panel.tsx b/src/ui/Panel.tsx",
      "--- a/src/ui/Panel.tsx",
      "+++ b/src/ui/Panel.tsx",
      "@@ -1,1 +1,2 @@",
      " export const Panel = () => null;",
      "+export const Badge = () => null;",
    ].join("\n");

    const decision: ReviewTriageDecisionPort = {
      provider: "typesafe_jev",
      modelLabel: "Jev",
      estimateCallUsd: 0.0003,
      async tagUnit(unit) {
        if (unit.path.includes("/api/")) return "API";
        if (unit.path.includes("/db/")) return "database";
        return "UI";
      },
      async scoreBatch({ category }) {
        const scores: Record<string, number> = { database: 0.91, API: 0.78, UI: 0.62 };
        const s = scores[category] ?? 0.5;
        return {
          concernScore: s,
          driftScore: 0.3,
          riskScore: s,
          categoryConcernScore: s,
          repoRuleScore: 0.2,
          note: `Scored ${category} at ${s.toFixed(2)}`,
        };
      },
    };

    const tier2Spy = vi.fn<ReviewTriageTier2Port["reviewBatch"]>(async ({ batch }) => ({
      estimatedUsd: 0.09,
      statusLabel: "done",
      findings: [1, 2, 3, 4, 5].map((n) => ({
        id: `${batch.category}-${n}`,
        batchCategory: batch.category,
        severity: n === 1 ? "block" : "comment",
        title: `Finding ${n}`,
        location: `${batch.files[0] ?? "file.ts"}:${n * 10}`,
        body: `Detail ${n}`,
        status: "final" as const,
      })),
    }));

    const result = await runTwoTierReviewTriage({
      engine,
      projectKey,
      runId: attached.run.id,
      projectDir: "/aster",
      headOid: head,
      baseOid: base,
      prTitle: "Refactor API, DB, and UI handlers",
      git: {
        isAncestor: async () => true,
        countCommits: async () => 1,
        readCommitSubject: async () => "Refactor API, DB, and UI handlers",
        readDiff: async () => multiCategoryDiff,
        readRepoRules: async () => undefined,
      },
      decision,
      tier2: { reviewBatch: tier2Spy },
      now: nextClock,
    });

    // Only top 2 batches (database 0.91, API 0.78) dispatched; UI 0.62 capped!
    expect(tier2Spy).toHaveBeenCalledTimes(2);
    expect(result.snapshot.tier2.batchesDispatched).toBe(2);
    expect(result.snapshot.tier2.maxAgentBatches).toBe(2);
    // Max 3 findings per batch -> 2 batches * 3 = 6 findings total.
    expect(result.snapshot.findings).toHaveLength(6);
    expect(result.snapshot.verdict).toBe("request_changes");
  });

  it("wires System One HTTP responses for Local Clef and TypeSafe Jev and falls back cleanly on error", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          category: { choice: "database" },
          general_concern: { noul: 0.84 },
          claim_drift: { noul: 0.42 },
          overall_risk: { noul: 0.79 },
          category_concern: { noul: 0.81 },
          repo_rule_violation: { noul: 0.15 },
        },
      }),
    })) as unknown as typeof globalThis.fetch;

    const port = createSystemOneReviewDecisionPort({
      provider: "typesafe_jev",
      modelLabel: "Jev",
      target: { endpoint: "https://jev.example/v1/decide", apiKey: "test-key", model: "jev-fast" },
      estimateCallUsd: 0.0003,
      fetchImpl: fetchMock,
    });

    const tagged = await port.tagUnit({
      id: "u1",
      path: "src/db/schema.sql",
      header: "@@ -1,1 +1,2 @@",
      diff: "+ALTER TABLE t ADD COLUMN x INT;",
      additions: 1,
      deletions: 0,
      kind: "hunk",
    });
    expect(tagged).toBe("database");

    const scored = await port.scoreBatch({
      category: "database",
      files: ["src/db/schema.sql"],
      hunks: 1,
      diffExcerpt: "+ALTER TABLE t ADD COLUMN x INT;",
      claims: { intent: "Add column", statedRisk: "Medium", touchedAreas: ["database"] },
      alwaysHumanMatches: [],
    });
    expect(scored.concernScore).toBeCloseTo(0.84, 2);
    expect(scored.riskScore).toBeCloseTo(0.79, 2);
    expect(scored.driftScore).toBeCloseTo(0.42, 2);

    // Default decision settings have model: "off" with enabled.local: true; auto MUST NOT pick local Clef!
    const defaultDecisionSettings = resolveDecisionModelSettings(undefined);
    const resolvedOff = await resolveTier1DecisionPort({
      settings: {
        resolveDecisionModelSettings: () => ({ ...defaultDecisionSettings }),
        resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
        resolveOpenAIDecisionsApiKey: async () => undefined,
        resolveDecisionApiKey: async () => undefined,
        hasOpenAIDecisionsApiKey: async () => false,
        hasDecisionApiKey: async () => false,
      },
      preference: "auto",
    });
    expect(resolvedOff.provider).toBe("heuristic");

    // Explicit openai_decisions preference uses OpenAI Decisions when key is present and NEVER falls through to Jev/Clef when absent.
    const openAIFetch = vi.fn(async () => new Response(JSON.stringify({
      model: "gpt-6-luna",
      answers: [
        { type: "choice", name: "category", choice: "API" },
        { type: "predicate", name: "general_concern", probability: 0.72 },
        { type: "predicate", name: "claim_drift", probability: 0.35 },
        { type: "predicate", name: "overall_risk", probability: 0.65 },
        { type: "predicate", name: "category_concern", probability: 0.70 },
        { type: "predicate", name: "repo_rule_violation", probability: 0.12 },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch;

    const resolvedOpenAI = await resolveTier1DecisionPort({
      settings: {
        resolveDecisionModelSettings: () => ({
          ...defaultDecisionSettings,
          model: "local",
        }),
        resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
        resolveOpenAIDecisionsApiKey: async () => "sk-test-openai",
        resolveDecisionApiKey: async () => "jev-key",
        hasOpenAIDecisionsApiKey: async () => true,
        hasDecisionApiKey: async () => true,
      },
      preference: "openai_decisions",
      fetchImpl: openAIFetch,
    });
    expect(resolvedOpenAI.provider).toBe("openai_decisions");
    const openAITag = await resolvedOpenAI.tagUnit({
      id: "u2",
      path: "src/api/handler.ts",
      header: "@@ -1,1 +1,2 @@",
      diff: "+export const ok = true;",
      additions: 1,
      deletions: 0,
      kind: "hunk",
    });
    expect(openAITag).toBe("API");

    const openAIMissingKey = await resolveTier1DecisionPort({
      settings: {
        resolveDecisionModelSettings: () => ({
          ...defaultDecisionSettings,
          model: "local",
        }),
        resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
        resolveOpenAIDecisionsApiKey: async () => undefined,
        resolveDecisionApiKey: async () => "jev-key",
        hasOpenAIDecisionsApiKey: async () => false,
        hasDecisionApiKey: async () => true,
      },
      preference: "openai_decisions",
    });
    expect(openAIMissingKey.provider).toBe("heuristic");

    const openAIDirect = createOpenAIDecisionsReviewPort({
      apiKey: "sk-test-openai",
      fetchImpl: openAIFetch,
    });
    const openAIScore = await openAIDirect.scoreBatch({
      category: "API",
      files: ["src/api/handler.ts"],
      hunks: 1,
      diffExcerpt: "+export const ok = true;",
      claims: { intent: "Add API", statedRisk: "Low", touchedAreas: ["API"] },
      alwaysHumanMatches: [],
    });
    expect(openAIScore.concernScore).toBeCloseTo(0.72, 2);
  });

  it("fails closed on git diff errors or empty diff instead of marking PR clean", async () => {
    const repo = await initTempGitRepo();
    const gitPort = createGitReviewTriagePort();
    await expect(
      gitPort.readDiff(repo.dir, repo.baseOid, "0".repeat(40)),
    ).rejects.toThrow();

    const { engine, policy, nextClock } = await openTestEngine({ alwaysHuman: [] });
    const projectKey = `directory:${repo.dir}`;
    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 409,
      title: "Large PR diff overflow",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/409",
      policy,
      headOid: repo.firstHead,
      baseOid: repo.baseOid,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    await expect(
      runTwoTierReviewTriage({
        engine,
        projectKey,
        runId: attached.run.id,
        projectDir: repo.dir,
        headOid: repo.firstHead,
        baseOid: repo.baseOid,
        prTitle: "Large PR diff overflow",
        changedFiles: ["src/massive.ts"],
        git: {
          isAncestor: async () => true,
          countCommits: async () => 1,
          readCommitSubject: async () => "Large PR",
          readDiff: async () => "",
          readRepoRules: async () => undefined,
        },
        decision: createHeuristicDecisionPort(),
        now: nextClock,
      }),
    ).rejects.toThrow(/failing closed/i);

    const after = engine.readRun(projectKey, attached.run.id);
    expect(after?.stage).toBe("review");
    expect(after?.review.settled).toBe(false);
  });

  it("steward skips full review via runTwoTierReviewTriage, persists state, forwards onTransition, avoids duplicate Tier-2, and falls back to full diff on rebase", async () => {
    const { engine, policy, nextClock } = await openTestEngine({ alwaysHuman: ["**/auth/**"] });
    const projectKey = "directory:/aster";
    const head1 = "c".repeat(40);
    const head2 = "d".repeat(40);
    const base = "a".repeat(40);

    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 404,
      title: "Docs typo fix",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/404",
      policy,
      headOid: head1,
      baseOid: base,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    const startPinnedReview = vi.fn(
      async (_input: { run: unknown; scope: { triageScope: string; diffScope: string } }) => ({ reviewId: "rev-1" }),
    );
    const onTransition = vi.fn();
    const steward = createFactoryAutopilotSteward(engine, {
      checkCommitAncestor: async () => false,
      runReviewTriage: async ({ run, headOid }) =>
        await runTwoTierReviewTriage({
          engine,
          projectKey: run.projectKey,
          runId: run.id,
          projectDir: "/aster",
          headOid,
          baseOid: base,
          prTitle: run.title,
          git: {
            isAncestor: async () => true,
            countCommits: async () => 1,
            readCommitSubject: async () => "Docs typo fix",
            readDiff: async () => [
              "diff --git a/docs/readme.md b/docs/readme.md",
              "--- a/docs/readme.md",
              "+++ b/docs/readme.md",
              "@@ -1,1 +1,2 @@",
              " Hello",
              "+World",
            ].join("\n"),
            readRepoRules: async () => undefined,
          },
          decision: createHeuristicDecisionPort(),
          now: nextClock,
        }),
      startPinnedReview,
      dispatchStewardFix: async () => undefined,
      onTransition,
      now: nextClock,
    });

    await steward.handleTransition(attached);
    // Clean Tier-1 skip short-circuited launching a heavy coding-agent review AND persisted + forwarded transition!
    expect(startPinnedReview).not.toHaveBeenCalled();
    const persisted = engine.readRun(projectKey, attached.run.id);
    expect(persisted?.stage).toBe("land");
    expect(persisted?.review.settled).toBe(true);
    expect(persisted?.review.triage?.tier2SkippedClean).toBe(true);
    expect(onTransition).toHaveBeenCalledTimes(1);
    expect(onTransition.mock.calls[0]?.[0]?.run.stage).toBe("land");

    // Completed selective Tier-2 review inside runReviewTriage MUST NOT fall through to duplicate startPinnedReview!
    const attachedTier2 = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 406,
      title: "Selective Tier-2 review",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/406",
      policy,
      headOid: head1,
      baseOid: base,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    const dispatchStewardFix = vi.fn(async () => ({ threadRef: "pwragent://thread/fix?backend=codex" }));
    const stewardSelectiveTier2 = createFactoryAutopilotSteward(engine, {
      runReviewTriage: async ({ run, headOid }) =>
        await runTwoTierReviewTriage({
          engine,
          projectKey: run.projectKey,
          runId: run.id,
          projectDir: "/aster",
          headOid,
          baseOid: base,
          prTitle: run.title,
          git: {
            isAncestor: async () => true,
            countCommits: async () => 1,
            readCommitSubject: async () => "API change",
            readDiff: async () => [
              "diff --git a/src/api/routes.ts b/src/api/routes.ts",
              "--- a/src/api/routes.ts",
              "+++ b/src/api/routes.ts",
              "@@ -1,1 +1,2 @@",
              " export const a = 1;",
              "+export const b = 2;",
            ].join("\n"),
            readRepoRules: async () => undefined,
          },
          decision: createHeuristicDecisionPort(),
          tier2: {
            reviewBatch: async ({ batch }) => ({
              estimatedUsd: 0.08,
              statusLabel: "done",
              findings: [{
                id: "t2-blocker",
                batchCategory: batch.category,
                severity: "block",
                title: "Missing validation",
                location: "src/api/routes.ts:2",
                body: "Validate request payload.",
                status: "final",
              }],
            }),
          },
          now: nextClock,
        }),
      startPinnedReview,
      dispatchStewardFix,
      onTransition,
      now: nextClock,
    });
    await stewardSelectiveTier2.handleTransition(attachedTier2);
    expect(startPinnedReview).not.toHaveBeenCalled();
    expect(dispatchStewardFix).toHaveBeenCalledTimes(1);

    // Now test rebase fallback when Tier-1 does NOT skip:
    const attached2 = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 405,
      title: "Rebased auth fix",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/405",
      policy,
      headOid: head1,
      baseOid: base,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    engine.applyEvent(projectKey, attached2.run.id, {
      kind: "review_completed",
      headOid: head1,
      reviewId: "rev-old",
      findings: [{ path: "src/a.ts", line: 1, severity: "blocker", summary: "Fix" }],
      at: nextClock(),
    });
    engine.applyEvent(projectKey, attached2.run.id, {
      kind: "steward_pushed",
      previousHeadOid: head1,
      headOid: head2,
      summary: "Rebased fix",
      at: nextClock(),
    });
    const observed = engine.applyEvent(projectKey, attached2.run.id, {
      kind: "pr_observed",
      prNumber: 405,
      prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/405",
      headOid: head2,
      baseOid: base,
      checksState: "passed",
      at: nextClock(),
    });

    const stewardNoSkip = createFactoryAutopilotSteward(engine, {
      checkCommitAncestor: async () => false,
      startPinnedReview,
      dispatchStewardFix: async () => undefined,
      now: nextClock,
    });
    await stewardNoSkip.handleTransition(observed);
    expect(startPinnedReview).toHaveBeenCalledTimes(1);
    const callScope = startPinnedReview.mock.calls[0]?.[0]?.scope;
    expect(callScope?.triageScope).toBe("full_fallback");
    expect(callScope?.diffScope).toBe("full_diff");
  });

  it("preserves optional contract fields in review_triage_completed IPC command parser", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-triage-ipc-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const head = "e".repeat(40);
    const base = "a".repeat(40);
    const projectKey = "directory:/aster";
    const runtime = createOwnerFactoryAutopilot({
      leaseHeld: () => true,
      store: new SqliteFactoryAutopilotStore(db),
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: true }),
          warnings: [],
        }),
      },
      resolveProjectDir: async () => "/aster",
    });
    const attached = runtime.engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster-Factory-Fixture",
      repositoryId: "R_aster",
      prNumber: 410,
      title: "IPC contract test",
      url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/410",
      policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: true }),
      headOid: head,
      baseOid: base,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    await runtime.command({
      action: "review_triage_completed",
      projectKey,
      runId: attached.run.id,
      headOid: head,
      triage: {
        headOid: head,
        baseOid: base,
        scope: "first_review",
        commitCount: 1,
        unitMode: "hunks",
        totalUnits: 2,
        threshold: 0.5,
        protectedPaths: [],
        tier2SkippedClean: false,
        claims: {
          intent: "Update API schema",
          statedRisk: "Medium",
          touchedAreas: ["API"],
          breakingChanges: "Renames retry_limit field",
        },
        tier1: { provider: "typesafe_jev", modelLabel: "Jev", calls: 2, estimatedUsd: 0.002, durationMs: 600 },
        tier2: {
          batchesDispatched: 1,
          maxAgentBatches: 2,
          estimatedUsd: 0.09,
          statusLabel: "running on peer",
          runningOnPeer: { hostLabel: "Linux Outpost", remote: true },
        },
        batches: [{
          category: "API",
          hunks: 2,
          files: ["src/api.ts"],
          score: 0.82,
          concernScore: 0.82,
          driftScore: 0.41,
          riskScore: 0.77,
          note: "Breaking rename.",
          route: "agent",
          alwaysHumanMatches: [],
        }],
        findings: [{
          id: "f-ipc",
          batchCategory: "API",
          severity: "block",
          title: "Keep legacy alias",
          location: "src/api.ts:12",
          body: "Preserve backwards compatibility.",
          suggestedPatch: "+export const retry_limit = retryLimit;",
          status: "final",
        }],
        verdict: "request_changes",
        commitsTable: [{
          oid: head,
          message: "Update API schema",
          scope: "full",
          tier1Usd: 0.002,
          tier2Usd: 0.09,
          verdict: "1 blocker",
          isHead: true,
          superseded: false,
          reviewedAt: 1_790_000_000_000,
        }],
        triagedAt: 1_790_000_000_000,
      },
    });

    const saved = runtime.engine.readRun(projectKey, attached.run.id)?.review.triage;
    expect(saved?.claims.breakingChanges).toBe("Renames retry_limit field");
    expect(saved?.tier2.runningOnPeer).toEqual({ hostLabel: "Linux Outpost", remote: true });
    expect(saved?.findings[0]?.suggestedPatch).toBe("+export const retry_limit = retryLimit;");
    expect(saved?.batches[0]?.concernScore).toBeCloseTo(0.82, 2);
    expect(saved?.batches[0]?.driftScore).toBeCloseTo(0.41, 2);
    expect(saved?.batches[0]?.riskScore).toBeCloseTo(0.77, 2);
  });

  it("caps Tier-1 tagUnit calls at 60 and bounds batch.files on 61-file and 240-file diffs while preserving alwaysHuman", async () => {
    for (const regularFileCount of [61, 240]) {
      const { engine, policy, nextClock } = await openTestEngine();
      const projectKey = `directory:/aster-scale-${regularFileCount}`;
      const head = "d".repeat(40);
      const base = "c".repeat(40);

      const attached = engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster-Factory-Fixture",
        repositoryId: "R_aster",
        prNumber: 700 + regularFileCount,
        title: `Large refactor (${regularFileCount} files)`,
        url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${700 + regularFileCount}`,
        policy,
        headOid: head,
        baseOid: base,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });

      const diffLines: string[] = [];
      for (let i = 0; i < regularFileCount; i += 1) {
        const file = `src/mod_${i % 4}/file_${i}.ts`;
        diffLines.push(
          `diff --git a/${file} b/${file}`,
          `--- a/${file}`,
          `+++ b/${file}`,
          "@@ -1,1 +1,2 @@",
          `+export const v_${i} = ${i};`,
        );
      }
      diffLines.push(
        "diff --git a/AGENTS.md b/AGENTS.md",
        "--- a/AGENTS.md",
        "+++ b/AGENTS.md",
        "@@ -1,1 +1,2 @@",
        "+Keep review calls bounded.",
      );
      const diff = diffLines.join("\n");

      let tagCalls = 0;
      let scoreCalls = 0;
      const decision: ReviewTriageDecisionPort = {
        provider: "typesafe_jev",
        modelLabel: "Jev",
        estimateCallUsd: 0.0003,
        async tagUnit() {
          tagCalls += 1;
          return "logic";
        },
        async scoreBatch() {
          scoreCalls += 1;
          return {
            concernScore: 0.1,
            driftScore: 0.1,
            riskScore: 0.1,
            categoryConcernScore: 0.1,
            repoRuleScore: 0.1,
          };
        },
      };

      const result = await runTwoTierReviewTriage({
        engine,
        projectKey,
        runId: attached.run.id,
        projectDir: "/aster-scale",
        headOid: head,
        baseOid: base,
        git: {
          isAncestor: async () => true,
          countCommits: async () => 1,
          readCommitSubject: async () => "Large refactor",
          readDiff: async () => diff,
          readRepoRules: async () => undefined,
        },
        decision,
        now: nextClock,
      });

      expect(result.snapshot.unitMode).toBe("files");
      expect(result.snapshot.totalUnits).toBe(regularFileCount + 1);
      expect(tagCalls).toBeLessThanOrEqual(FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT);
      expect(scoreCalls).toBeLessThanOrEqual(8);
      expect(result.snapshot.protectedPaths).toContain("AGENTS.md");
      expect(result.snapshot.tier2SkippedClean).toBe(false);
      expect(result.snapshot.verdict).toBe("human_required");
      for (const batch of result.snapshot.batches) {
        expect(batch.files.length).toBeLessThanOrEqual(FACTORY_REVIEW_MAX_FILES_PER_BATCH);
      }
    }
  });

  it("avoids redundant Git subprocess calls on Round 2+ delta, rebase fallback, full_diff, and steward handoff", async () => {
    const base = "1".repeat(40);
    const prevHead = "2".repeat(40);
    const nextHead = "3".repeat(40);
    const smallDiff = [
      "diff --git a/src/retry.ts b/src/retry.ts",
      "--- a/src/retry.ts",
      "+++ b/src/retry.ts",
      "@@ -1,1 +1,2 @@",
      "+export const retries = 3;",
    ].join("\n");

    const runCase = async (opts: {
      laterRounds: "new_diff" | "full_diff";
      isAncestor: boolean;
      flagBatch: boolean;
    }) => {
      const { engine, policy: basePolicy, nextClock } = await openTestEngine();
      const policy = {
        ...basePolicy,
        review: { ...basePolicy.review, laterRounds: opts.laterRounds },
      };
      const projectKey = "directory:/aster-git-budget";
      const attached = engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster-Factory-Fixture",
        repositoryId: "R_aster",
        prNumber: 750,
        title: "Delta git budget",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/750",
        policy,
        headOid: prevHead,
        baseOid: base,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });
      // Settle round 1 on prevHead so round 2 has lastReviewedHeadOid = prevHead.
      engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_completed",
        headOid: prevHead,
        reviewId: "rev-r1",
        findings: [],
        at: nextClock(),
      });
      const moved = engine.applyEvent(projectKey, attached.run.id, {
        kind: "pr_observed",
        prNumber: 750,
        prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/750",
        headOid: nextHead,
        baseOid: base,
        checksState: "passed",
        at: nextClock(),
      });

      const gitOps: string[] = [];
      const pinnedScopes: Array<"full_diff" | "new_diff"> = [];
      const steward = createFactoryAutopilotSteward(engine, {
        checkCommitAncestor: async () => {
          gitOps.push("steward:checkCommitAncestor");
          return opts.isAncestor;
        },
        runReviewTriage: async ({ run, headOid }) =>
          await runTwoTierReviewTriage({
            engine,
            projectKey: run.projectKey,
            runId: run.id,
            projectDir: "/aster-git-budget",
            headOid,
            baseOid: run.baseOid,
            git: {
              isAncestor: async () => { gitOps.push("triage:isAncestor"); return opts.isAncestor; },
              countCommits: async (_dir, from) => {
                gitOps.push(from === base ? "triage:countBase" : "triage:countDelta");
                return 2;
              },
              readCommitSubject: async () => { gitOps.push("triage:subject"); return "fix: retry"; },
              readDiff: async () => { gitOps.push("triage:diff"); return smallDiff; },
              readRepoRules: async () => undefined,
            },
            decision: {
              provider: "typesafe_jev",
              modelLabel: "Jev",
              estimateCallUsd: 0.0003,
              tagUnit: async () => "logic",
              scoreBatch: async () => {
                const s = opts.flagBatch ? 0.85 : 0.1;
                return { concernScore: s, driftScore: s, riskScore: s, categoryConcernScore: s, repoRuleScore: 0 };
              },
            },
            now: nextClock,
          }),
        startPinnedReview: async ({ scope }) => {
          pinnedScopes.push(scope.diffScope);
          return { reviewId: "rev-r2" };
        },
        dispatchStewardFix: async () => undefined,
        now: nextClock,
      });

      await steward.handleTransition(moved);
      return { gitOps, pinnedScopes };
    };

    const deltaClean = await runCase({ laterRounds: "new_diff", isAncestor: true, flagBatch: false });
    expect(deltaClean.gitOps).toEqual(["triage:isAncestor", "triage:countDelta", "triage:diff", "triage:subject"]);
    expect(deltaClean.pinnedScopes).toEqual([]);

    const deltaFlagged = await runCase({ laterRounds: "new_diff", isAncestor: true, flagBatch: true });
    expect(deltaFlagged.gitOps).toEqual(["triage:isAncestor", "triage:countDelta", "triage:diff", "triage:subject"]);
    expect(deltaFlagged.pinnedScopes).toEqual(["new_diff"]);

    const rebaseFallback = await runCase({ laterRounds: "new_diff", isAncestor: false, flagBatch: true });
    expect(rebaseFallback.gitOps).toEqual(["triage:isAncestor", "triage:countBase", "triage:diff", "triage:subject"]);
    expect(rebaseFallback.pinnedScopes).toEqual(["full_diff"]);

    const forcedFull = await runCase({ laterRounds: "full_diff", isAncestor: true, flagBatch: false });
    expect(forcedFull.gitOps).toEqual(["triage:countBase", "triage:diff", "triage:subject"]);
    expect(forcedFull.pinnedScopes).toEqual([]);
  });
});
