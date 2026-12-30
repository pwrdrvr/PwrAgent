import { fileURLToPath } from "node:url";
import type { ElectronApplication } from "@playwright/test";
import type {
  FactoryAutopilotProjectSnapshot,
  FactoryPolicy,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import type {
  FactoryProjectProjection,
  FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import type { FactoryReviewTriageSnapshot } from "@pwragent/shared/factory-review-triage";
import { FACTORY_AUTOPILOT_CHANNEL, FACTORY_PROJECT_READ_CHANNEL } from "../src/shared/ipc";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import {
  factoryRepositoryName,
  factoryRepositoryOwner,
  openFactoryBoard,
  seedFactoryBoard,
} from "./fixtures/factory-board";
import { retryTransientRpcCall } from "./fixtures/transient-rpc-poll";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));

const BASE_OID = "1f9a0c3b8e7d6c5a4b3c2d1e0f9a8b7c6d5e4f3a";
const HEAD_418_PREV = "5a1d9c8e7f6b5a4c3d2e1f0a9b8c7d6e5f4a3b2c";
const HEAD_418 = "7c1e2b0a9f8d7e6c5b4a39281706f5e4d3c2b1a0";
const HEAD_419 = "9e2b4d1a0c8f7e6d5c4b3a291807f6e5d4c3b2a1";
const HEAD_420 = "3a9f1c2b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3b";

const REPO = {
  host: "github.com" as const,
  owner: factoryRepositoryOwner,
  name: factoryRepositoryName,
  id: "R_factory_review_triage",
};

const POLICY: FactoryPolicy = {
  policySource: "local",
  source: {
    ref: "refs/remotes/origin/main",
    commitOid: BASE_OID,
    path: ".pwragent/FACTORY.md",
    found: false,
  },
  autopilot: {
    mode: "semi_auto",
    dailySpendUsd: 40,
    maxConcurrentRuns: 3,
  },
  intake: { label: "factory", redMain: false },
  triage: { specNeededThreshold: 0.7, sensitiveForcesHuman: true },
  verify: { commands: ["pnpm typecheck"], uiPaths: [] },
  review: {
    maxRounds: 3,
    laterRounds: "new_diff",
    twoTierEnabled: true,
    maxAgentBatches: 2,
    threshold: 0.5,
    concernThreshold: 0.6,
    driftThreshold: 0.6,
    tier1Provider: "auto",
  },
  seats: {
    byBand: { low: 0, medium: 1, high: 2 },
    alwaysHuman: ["**/auth/**", "**/migrations/**"],
    agentApprovalCounts: false,
  },
};

function makeRun(input: {
  prNumber: number;
  title: string;
  headOid: string;
  triage: FactoryReviewTriageSnapshot;
  projectKey: string;
}): FactoryRun {
  const now = 1_790_000_060_000;
  return {
    id: `run-pr-${input.prNumber}`,
    revision: 2,
    projectKey: input.projectKey,
    repository: `${REPO.owner}/${REPO.name}`,
    sourceKey: `pr:${REPO.owner}/${REPO.name}#${input.prNumber}`,
    source: {
      kind: "manual_pr",
      repository: `${REPO.owner}/${REPO.name}`,
      repositoryId: REPO.id,
      prNumber: input.prNumber,
      url: `https://github.com/${REPO.owner}/${REPO.name}/pull/${input.prNumber}`,
    },
    title: input.title,
    referenceLabel: `#${input.prNumber}`,
    stage: input.triage.verdict === "clean" ? "land" : "review",
    status: "active",
    policy: POLICY,
    prNumber: input.prNumber,
    prUrl: `https://github.com/${REPO.owner}/${REPO.name}/pull/${input.prNumber}`,
    prLifecycle: "open",
    headOid: input.headOid,
    baseOid: BASE_OID,
    changedFiles: input.triage.batches.flatMap((b) => b.files),
    spec: { required: false, approved: true },
    review: {
      round: 2,
      maxRounds: 3,
      lastReviewedHeadOid: input.triage.lastReviewedHeadOid ?? input.headOid,
      openBlockers: input.triage.findings.filter((f) => f.severity === "block").length,
      postedFindingKeys: [],
      roundCapHit: false,
      stewardPushes: 0,
      settled: input.triage.tier2SkippedClean,
      triage: input.triage,
    },
    threads: {},
    steps: [],
    spendUsd: input.triage.commitsTable.reduce((sum, r) => sum + r.tier1Usd + r.tier2Usd, 0),
    createdAt: now - 120_000,
    updatedAt: now,
  };
}

const TRIAGE_418: FactoryReviewTriageSnapshot = {
  headOid: HEAD_418,
  baseOid: BASE_OID,
  lastReviewedHeadOid: HEAD_418_PREV,
  scope: "delta",
  commitCount: 2,
  unitMode: "hunks",
  totalUnits: 14,
  threshold: 0.5,
  protectedPaths: [],
  tier2SkippedClean: false,
  claims: {
    intent: "Bound webhook retry jitter and add circuit-breaker threshold",
    statedRisk: "Low — retry timer adjustment only",
    touchedAreas: ["API", "logic", "tests"],
  },
  tier1: {
    provider: "typesafe_jev",
    modelLabel: "Jev",
    calls: 4,
    estimatedUsd: 0.004,
    durationMs: 2_000,
  },
  tier2: {
    batchesDispatched: 2,
    maxAgentBatches: 2,
    estimatedUsd: 0.14,
    statusLabel: "running on peer",
    runningOnPeer: { hostLabel: "Linux Outpost", remote: true },
  },
  batches: [
    {
      category: "API",
      hunks: 6,
      files: ["webhooks/retry-policy.ts"],
      score: 0.82,
      note: "Retry cap widened without circuit-breaker guard.",
      route: "agent",
      alwaysHumanMatches: [],
    },
    {
      category: "logic",
      hunks: 4,
      files: ["webhooks/backoff.ts"],
      score: 0.64,
      note: "Backoff jitter can exceed timeout window.",
      route: "agent",
      alwaysHumanMatches: [],
    },
    {
      category: "tests",
      hunks: 4,
      files: ["webhooks/__tests__/retry-policy.test.ts"],
      score: 0.12,
      note: "Unit coverage aligns with stated behavior.",
      route: "clear",
      alwaysHumanMatches: [],
    },
  ],
  findings: [
    {
      id: "f-418-1",
      batchCategory: "API",
      severity: "block",
      title: "Unbounded retry amplification under 503 burst",
      location: "webhooks/retry-policy.ts:58",
      body: "Retrying 12 times without a shared breaker multiplies outage traffic.",
      status: "running",
      hostLabel: "Linux Outpost",
      remote: true,
    },
  ],
  verdict: "running",
  commitsTable: [
    {
      oid: HEAD_418_PREV,
      message: "Initial webhook retry policy",
      scope: "full",
      tier1Usd: 0.008,
      tier2Usd: 0.21,
      verdict: "superseded",
      isHead: false,
      superseded: true,
      reviewedAt: 1_790_000_000_000,
    },
    {
      oid: HEAD_418,
      message: "Tune retry jitter and cap",
      scope: "delta",
      tier1Usd: 0.004,
      tier2Usd: 0.14,
      verdict: "running",
      isHead: true,
      superseded: false,
      reviewedAt: 1_790_000_060_000,
    },
  ],
  triagedAt: 1_790_000_060_000,
};

const TRIAGE_419: FactoryReviewTriageSnapshot = {
  headOid: HEAD_419,
  baseOid: BASE_OID,
  scope: "first_review",
  commitCount: 1,
  unitMode: "hunks",
  totalUnits: 3,
  threshold: 0.5,
  protectedPaths: ["packages/auth/session-guard.ts"],
  tier2SkippedClean: false,
  claims: {
    intent: "Refresh token clock-skew tolerance",
    statedRisk: "Medium — auth token validation path",
    touchedAreas: ["auth"],
  },
  tier1: {
    provider: "local_clef",
    modelLabel: "Clef (local)",
    calls: 2,
    estimatedUsd: 0,
    durationMs: 900,
  },
  tier2: {
    batchesDispatched: 0,
    maxAgentBatches: 2,
    estimatedUsd: 0,
    statusLabel: "human required",
  },
  batches: [
    {
      category: "auth",
      hunks: 3,
      files: ["packages/auth/session-guard.ts"],
      score: 0.22,
      note: "Protected path (alwaysHuman). Full independent review required.",
      route: "human",
      alwaysHumanMatches: ["packages/auth/session-guard.ts"],
    },
  ],
  findings: [],
  verdict: "human_required",
  commitsTable: [
    {
      oid: HEAD_419,
      message: "Tighten session guard clock skew",
      scope: "full",
      tier1Usd: 0,
      tier2Usd: 0,
      verdict: "human review",
      isHead: true,
      superseded: false,
      reviewedAt: 1_790_000_060_000,
    },
  ],
  triagedAt: 1_790_000_060_000,
};

const TRIAGE_420: FactoryReviewTriageSnapshot = {
  headOid: HEAD_420,
  baseOid: BASE_OID,
  scope: "first_review",
  commitCount: 1,
  unitMode: "hunks",
  totalUnits: 2,
  threshold: 0.5,
  protectedPaths: [],
  tier2SkippedClean: true,
  claims: {
    intent: "Fix typo in webhook docs",
    statedRisk: "Low — documentation only",
    touchedAreas: ["docs"],
  },
  tier1: {
    provider: "local_clef",
    modelLabel: "Clef (local)",
    calls: 1,
    estimatedUsd: 0,
    durationMs: 400,
  },
  tier2: {
    batchesDispatched: 0,
    maxAgentBatches: 2,
    estimatedUsd: 0,
    statusLabel: "skipped",
  },
  batches: [
    {
      category: "docs",
      hunks: 2,
      files: ["docs/webhooks.md"],
      score: 0.08,
      note: "Documentation typo fix only.",
      route: "clear",
      alwaysHumanMatches: [],
    },
  ],
  findings: [],
  verdict: "clean",
  commitsTable: [
    {
      oid: HEAD_420,
      message: "Fix webhook docs typo",
      scope: "full",
      tier1Usd: 0,
      tier2Usd: 0,
      verdict: "clean",
      isHead: true,
      superseded: false,
      reviewedAt: 1_790_000_060_000,
    },
  ],
  triagedAt: 1_790_000_060_000,
};

async function serveReviewTriageBoard(electronApp: ElectronApplication) {
  const now = 1_790_000_060_000;
  const pullRequests: FactoryProjectProjection["pullRequests"] = [
    {
      number: 418,
      title: "Bound webhook retry jitter and circuit breaker",
      url: `https://github.com/${REPO.owner}/${REPO.name}/pull/418`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD_418, baseOid: BASE_OID },
      activity: { author: "mira", updatedAt: now - 60_000, checks: "passed", review: "review_required" },
    },
    {
      number: 419,
      title: "Tighten session guard clock skew tolerance",
      url: `https://github.com/${REPO.owner}/${REPO.name}/pull/419`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD_419, baseOid: BASE_OID },
      activity: { author: "devon", updatedAt: now - 120_000, checks: "passed", review: "review_required" },
    },
    {
      number: 420,
      title: "Fix webhook setup documentation typo",
      url: `https://github.com/${REPO.owner}/${REPO.name}/pull/420`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD_420, baseOid: BASE_OID },
      activity: { author: "alex", updatedAt: now - 180_000, checks: "passed", review: "approved" },
    },
  ];

  const runsByPr = {
    418: TRIAGE_418,
    419: TRIAGE_419,
    420: TRIAGE_420,
  };

  await retryTransientRpcCall(() =>
    electronApp.evaluate(
      ({ ipcMain }, input) => {
        ipcMain.removeHandler(input.projectChannel);
        ipcMain.handle(input.projectChannel, (_event, request: FactoryProjectReadRequest): FactoryProjectProjection => {
          const observed: FactoryProjectProjection = {
            projectKey: request.projectKey,
            repository: input.repo,
            inventory: "observed",
            truncated: false,
            authority: { source: "local_owner_github", observedAt: input.now },
            pullRequests: input.pullRequests,
          };
          const match = input.pullRequests.find((pr) => pr.number === request.selection?.number);
          if (match && match.revision) {
            observed.selected = {
              kind: "observed",
              evidence: {
                pullRequest: { ...match, activity: undefined, localState: undefined },
                revision: match.revision,
                revisionState: "current",
                ci: "passed",
                review: "inconclusive",
                reviewCoverage: "complete",
                candidate: { kind: "none" },
                digest: `triage-${match.number}`,
                receipts: [
                  { kind: "test", name: "ci / unit-tests", headOid: match.revision.headOid, source: "github", status: "current", required: true },
                  { kind: "integration", name: "ci / typecheck", headOid: match.revision.headOid, source: "github", status: "current", required: true },
                ],
              },
            };
          }
          return observed;
        });

        ipcMain.removeHandler(input.autopilotChannel);
        let currentPolicy = input.policy;
        ipcMain.handle(input.autopilotChannel, (_event, command: {
          action?: string;
          projectKey?: string;
          patch?: {
            autopilotMode?: "off" | "observe" | "semi_auto";
            riskRouting?: { allowLowRiskFastPath?: boolean; allowGithubApprovedReady?: boolean };
            reviewPolicy?: { maxRounds?: number };
            preferredBackend?: string;
          };
        }): FactoryAutopilotProjectSnapshot => {
          const projectKey = command?.projectKey ?? "directory:/aster";
          if (command?.action === "update_local_policy" && command.patch) {
            currentPolicy = {
              ...currentPolicy,
              autopilot: {
                ...currentPolicy.autopilot,
                mode: command.patch.autopilotMode ?? currentPolicy.autopilot.mode,
              },
              review: {
                ...currentPolicy.review,
                ...(command.patch.reviewPolicy?.maxRounds !== undefined
                  ? { maxRounds: command.patch.reviewPolicy.maxRounds }
                  : {}),
              },
              riskRouting: {
                ...currentPolicy.riskRouting,
                ...command.patch.riskRouting,
              },
              preferredBackend: command.patch.preferredBackend ?? currentPolicy.preferredBackend,
            };
          }
          const runs = input.runs.map((run) => ({ ...run, projectKey }));
          return {
            projectKey,
            policy: currentPolicy,
            policyWarnings: [],
            runs,
            todaySpendUsd: 35.362,
            dailySpendCapUsd: 40,
            budget: {
              day: "2026-12-26", spentUsd: 0.362, heldUsd: 35, usedUsd: 35.362, limitUsd: 40, remainingUsd: 4.638,
              limits: [{ source: "setup", usd: 500 }, { source: "repository", usd: 40 }],
            },
            activeRunCount: runs.length,
            maxConcurrentRuns: 3,
            observeSummary: {
              windowDays: 14,
              rows: [],
              mergedCount: 4,
              revertedCount: 0,
              spendUsd: 0.362,
              capUsd: 40,
            },
            observeEntries: [],
            observedAt: input.now,
          };
        });
      },
      {
        projectChannel: FACTORY_PROJECT_READ_CHANNEL,
        autopilotChannel: FACTORY_AUTOPILOT_CHANNEL,
        repo: REPO,
        pullRequests,
        policy: POLICY,
        runs: [
          makeRun({ prNumber: 418, title: pullRequests[0]!.title, headOid: HEAD_418, triage: runsByPr[418], projectKey: "directory:/aster" }),
          makeRun({ prNumber: 419, title: pullRequests[1]!.title, headOid: HEAD_419, triage: runsByPr[419], projectKey: "directory:/aster" }),
          makeRun({ prNumber: 420, title: pullRequests[2]!.title, headOid: HEAD_420, triage: runsByPr[420], projectKey: "directory:/aster" }),
        ],
        now,
      },
    ),
  );
}

test("renders two-tier review triage in Evidence & CI and explicit-save Review policy in Policy panel", async () => {
  const app = await launchElectronApp({
    fixturePath,
    appearance: { theme: "dark" },
    contextRailPinned: false,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    preLaunchHook: async (homeRoot) => {
      await seedFactoryBoard(homeRoot);
    },
  });

  try {
    const factory = await openFactoryBoard(app);
    await serveReviewTriageBoard(app.electronApp);
    await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();

    // 1. Delta re-review with running Tier-2 finding and Cost per commit table (#418)
    await factory.getByRole("button", { name: /Bound webhook retry jitter/ }).click();
    const drawer = factory.getByRole("complementary");
    await expect(drawer).toBeVisible();
    await drawer.getByRole("tab", { name: "Evidence & CI" }).click();

    await expect(drawer.getByRole("heading", { name: "Review triage" })).toBeVisible();
    await expect(drawer.getByText(/verdict binds to 7c1e2b0 only/)).toBeVisible();
    await expect(drawer.getByText(/Delta re-review · 2 commits since 5a1d9c8/)).toBeVisible();
    await expect(drawer.getByText("Claims extracted from the PR")).toBeVisible();
    await expect(drawer.getByText("Unbounded retry amplification under 503 burst")).toBeVisible();
    await expect(drawer.getByText("USD · estimates from provider usage")).toBeVisible();
    await expect(drawer.getByText("$0.362").first()).toBeVisible();

    // 2. Protected alwaysHuman path (#419) NEVER displays Cleared at Tier 1 or Tier 2 skipped
    await factory.keyboard.press("Escape");
    await factory.getByRole("button", { name: /Tighten session guard clock skew/ }).click();
    await drawer.getByRole("tab", { name: "Evidence & CI" }).click();
    await expect(drawer.getByText("Protected path · full independent review")).toBeVisible();
    await expect(drawer.getByText("Always human")).toBeVisible();
    await expect(drawer.getByText("Tier 2 skipped · clean, low-risk")).toHaveCount(0);
    await expect(drawer.getByText("Cleared at Tier 1")).toHaveCount(0);

    // 3. Clean low-risk PR (#420) displays Tier 2 skipped chip
    await factory.keyboard.press("Escape");
    await factory.getByRole("button", { name: /Fix webhook setup documentation typo/ }).click();
    await drawer.getByRole("tab", { name: "Evidence & CI" }).click();
    await expect(drawer.getByText("Tier 2 skipped · clean, low-risk")).toBeVisible();

    // 4. Local-first Autopilot drawer exposes Review policy & risk routing (zero native <select>)
    await factory.getByTestId("factory-autopilot-pill").click();
    const autopilotPanel = factory.getByTestId("factory-local-autopilot");
    await expect(autopilotPanel).toBeVisible();
    await expect(autopilotPanel.locator("select")).toHaveCount(0);

    // The title bar and the panel show one budget, with reservations apart from spending.
    await expect(factory.getByTestId("factory-titlebar-spend")).toHaveText("Today $0.36 + $35.00 held of $40");
    const budget = autopilotPanel.getByTestId("factory-budget-summary");
    await expect(budget).toContainText("$40.00 per day · $0.36 spent · $35.00 held · $4.64 left");
    await expect(budget).toContainText("Project setup allows $500.00, but repository policy stops at $40.00.");

    await autopilotPanel.getByRole("combobox", { name: "Review policy" }).click();
    await factory.getByRole("option", { name: "Managed review on every PR" }).click();
    await expect(factory.getByText(/Saved to profile/)).toBeVisible();
    await expect(autopilotPanel.getByRole("combobox", { name: "Review policy" })).toContainText("Managed review on every PR");

    await autopilotPanel.getByRole("combobox", { name: "Review policy" }).click();
    await factory.getByRole("option", { name: "Managed review unless low-risk" }).click();
    await expect(autopilotPanel.getByRole("combobox", { name: "Review policy" })).toContainText("Managed review unless low-risk");
    await expect(factory.getByRole("button", { name: /Export \.pwragent\/FACTORY\.md/ })).toBeVisible();
  } finally {
    await app.close();
  }
});
