import type { ElectronApplication } from "@playwright/test";
import type {
  FactoryAutopilotProjectSnapshot,
  FactoryPolicy,
  FactoryRun,
  FactoryRunStep,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import {
  FACTORY_AUTOPILOT_CHANNEL,
  FACTORY_PROJECT_READ_CHANNEL,
  FEDERATION_GET_HEALTH_CHANNEL,
} from "../../src/shared/ipc";
import { factoryRepositoryName, factoryRepositoryOwner } from "./factory-board";
import { retryTransientRpcCall } from "./transient-rpc-poll";

type PullRequest = FactoryProjectProjection["pullRequests"][number];

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const revision = { headOid: "7c1e2b0" + "a".repeat(33), baseOid: "e04d9a3" + "b".repeat(33) };
const repository = {
  host: "github.com",
  owner: factoryRepositoryOwner,
  name: factoryRepositoryName,
  id: "R_timeline_fixture",
} as const;

const CONTRIVED_POLICY: FactoryPolicy = {
  source: { ref: "main", commitOid: revision.baseOid, path: ".pwragent/factory.toml", found: true },
  autopilot: { mode: "semi_auto", dailySpendUsd: 60, maxConcurrentRuns: 4 },
  intake: { linearTeam: "AST", label: "factory", redMain: false },
  triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
  verify: { commands: ["pnpm test"], uiPaths: [] },
  review: { maxRounds: 3, laterRounds: "new_diff" },
  seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
};

function makePr(
  now: number,
  number: number,
  title: string,
  author: string,
  updatedAgoMs: number,
  rest: Partial<PullRequest>,
): PullRequest {
  return {
    number,
    title,
    url: `https://github.com/${repository.owner}/${repository.name}/pull/${number}`,
    lifecycle: "open",
    draft: false,
    firstParty: true,
    revision,
    ...rest,
    activity: {
      author,
      updatedAt: now - updatedAgoMs,
      size: { additions: 40 + (number % 120), deletions: 10 + (number % 45), files: 2 + (number % 9) },
      ...rest.activity,
    },
  };
}

function makeStep(
  id: string,
  stage: FactoryRunStep["stage"],
  kind: FactoryRunStep["kind"],
  status: FactoryRunStep["status"],
  startedAt: number,
  completedAt?: number,
  threadRef?: string,
): FactoryRunStep {
  return {
    id,
    stage,
    kind,
    status,
    title: kind,
    detail: kind,
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(threadRef ? { threadRef } : {}),
  };
}

function makeShowcaseRuns(projectKey: string, now: number): FactoryRun[] {
  const repoSlug = `${repository.owner}/${repository.name}`;
  const baseRun = (
    id: string,
    prNumber: number | undefined,
    issueKey: string,
    title: string,
    stage: FactoryRun["stage"],
    status: FactoryRun["status"],
    activeRole: FactoryRun["activeRole"],
    createdAgoMs: number,
    steps: FactoryRunStep[],
    extra: Partial<FactoryRun> = {},
  ): FactoryRun => ({
    id,
    projectKey,
    repository: repoSlug,
    sourceKey: `linear:${issueKey}`,
    source: {
      kind: "issue",
      workItem: { provider: "linear", id: issueKey },
      referenceLabel: issueKey,
    },
    title,
    referenceLabel: issueKey,
    policy: CONTRIVED_POLICY,
    stage,
    status,
    ...(activeRole ? { activeRole } : {}),
    ...(prNumber !== undefined
      ? {
          prNumber,
          prUrl: `https://github.com/${repoSlug}/pull/${prNumber}`,
          prLifecycle: extra.prLifecycle ?? "open",
          prDraft: false,
          prFirstParty: true,
        }
      : {}),
    headOid: revision.headOid,
    baseOid: revision.baseOid,
    changedFiles: [],
    spec: { required: false, approved: true },
    review: {
      round: 1,
      maxRounds: 3,
      postedFindingKeys: [],
      settled: false,
      openBlockers: 0,
      roundCapHit: false,
      stewardPushes: 0,
      ...extra.review,
    },
    threads: extra.threads ?? {},
    steps,
    spendUsd: extra.spendUsd ?? 1.24,
    revision: 1,
    createdAt: now - createdAgoMs,
    updatedAt: now - 5 * MINUTE_MS,
    ...extra,
  });

  return [
    baseRun(
      "run-431",
      431,
      "AST-231",
      "Cache resolved feature flags per request",
      "land",
      "waiting",
      "Builder",
      9.6 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 9.6 * HOUR_MS, now - 7.5 * HOUR_MS, "pwragent://thread/tl-431?backend=codex&instanceId=peer-studio"),
        makeStep("s2", "verify", "verifier_started", "done", now - 7.5 * HOUR_MS, now - 7.0 * HOUR_MS),
        makeStep("s3", "review", "review_started", "done", now - 7.0 * HOUR_MS, now - 4.2 * HOUR_MS),
        makeStep("s4", "land", "seats_evaluated", "gate", now - 4.2 * HOUR_MS),
      ],
      {
        review: { round: 1, maxRounds: 3, lastReviewedHeadOid: revision.headOid, postedFindingKeys: [], settled: true, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: { builder: "pwragent://thread/tl-431?backend=codex&instanceId=peer-studio" },
      },
    ),
    baseRun(
      "run-427",
      427,
      "AST-227",
      "Trim unused locale bundles from the web build",
      "land",
      "waiting",
      "Builder",
      3.4 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 3.4 * HOUR_MS, now - 2.2 * HOUR_MS, "pwragent://thread/tl-427?backend=claude"),
        makeStep("s2", "verify", "verifier_started", "done", now - 2.2 * HOUR_MS, now - 1.6 * HOUR_MS),
        makeStep("s3", "review", "review_started", "done", now - 1.6 * HOUR_MS, now - 0.87 * HOUR_MS),
        makeStep("s4", "land", "seats_evaluated", "gate", now - 0.87 * HOUR_MS),
      ],
      {
        review: { round: 1, maxRounds: 3, lastReviewedHeadOid: revision.headOid, postedFindingKeys: [], settled: true, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: { builder: "pwragent://thread/tl-427?backend=claude" },
      },
    ),
    baseRun(
      "run-428",
      428,
      "AST-228",
      "Retry webhook deliveries with jittered backoff",
      "verify",
      "active",
      "Steward",
      6.2 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 6.2 * HOUR_MS, now - 4.3 * HOUR_MS),
        makeStep("s2", "verify", "verifier_started", "done", now - 4.3 * HOUR_MS, now - 3.9 * HOUR_MS),
        makeStep("s3", "review", "review_started", "done", now - 3.9 * HOUR_MS, now - 2.8 * HOUR_MS),
        makeStep("s4", "build", "steward_push", "done", now - 2.8 * HOUR_MS, now - 2.2 * HOUR_MS),
        makeStep("s5", "verify", "verifier_started", "done", now - 2.2 * HOUR_MS, now - 1.85 * HOUR_MS),
        makeStep("s6", "review", "snoozed", "done", now - 1.85 * HOUR_MS, now - 0.25 * HOUR_MS),
        makeStep("s7", "verify", "verifier_started", "running", now - 0.25 * HOUR_MS, undefined, "pwragent://thread/tl-428?backend=claude&instanceId=peer-outpost"),
      ],
      {
        threads: { reviewer: "pwragent://thread/tl-428?backend=claude&instanceId=peer-outpost" },
      },
    ),
    baseRun(
      "run-433",
      433,
      "AST-233",
      "Paginate the audit log export",
      "verify",
      "active",
      "Builder",
      1.4 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 1.4 * HOUR_MS, now - 0.05 * HOUR_MS),
        makeStep("s2", "verify", "verifier_started", "running", now - 0.05 * HOUR_MS),
      ],
      {
        threads: { builder: "pwragent://thread/tl-433?backend=claude&instanceId=peer-outpost" },
      },
    ),
    baseRun(
      "run-425",
      425,
      "AST-225",
      "Move session tokens to the encrypted store",
      "verify",
      "needs_you",
      "Steward",
      11.0 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 11.0 * HOUR_MS, now - 8.6 * HOUR_MS),
        makeStep("s2", "verify", "verifier_started", "done", now - 8.6 * HOUR_MS, now - 8.1 * HOUR_MS),
        makeStep("s3", "build", "steward_push", "done", now - 8.1 * HOUR_MS, now - 7.3 * HOUR_MS),
        makeStep("s4", "verify", "verifier_started", "done", now - 7.3 * HOUR_MS, now - 6.8 * HOUR_MS),
        makeStep("s5", "build", "steward_push", "done", now - 6.8 * HOUR_MS, now - 6.1 * HOUR_MS),
        makeStep("s6", "verify", "verifier_started", "done", now - 6.1 * HOUR_MS, now - 5.6 * HOUR_MS),
        makeStep("s7", "verify", "verifier_failed", "gate", now - 5.6 * HOUR_MS),
      ],
      {
        blockerKind: "checks_failed",
        blockerReason: "CI fix budget 3/5",
        threads: { steward: "pwragent://thread/tl-425?backend=codex" },
      },
    ),
    baseRun(
      "run-419",
      419,
      "AST-219",
      "Upgrade the ORM to 6.2",
      "review",
      "needs_you",
      "Builder",
      20.0 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 20.0 * HOUR_MS, now - 17.0 * HOUR_MS),
        makeStep("s2", "verify", "verifier_started", "done", now - 17.0 * HOUR_MS, now - 16.4 * HOUR_MS),
        makeStep("s3", "review", "review_started", "done", now - 16.4 * HOUR_MS, now - 11.4 * HOUR_MS),
        makeStep("s4", "review", "snoozed", "waiting", now - 11.4 * HOUR_MS),
      ],
      {
        blockerKind: "merge_hold",
        blockerReason: "Blocked on AST-207",
        threads: { builder: "pwragent://thread/tl-419?backend=claude&instanceId=peer-outpost" },
      },
    ),
    baseRun(
      "run-426",
      426,
      "AST-226",
      "Explain plan output in the query console",
      "review",
      "waiting",
      "Reviewer",
      7.4 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 7.4 * HOUR_MS, now - 5.4 * HOUR_MS),
        makeStep("s2", "verify", "verifier_started", "done", now - 5.4 * HOUR_MS, now - 4.9 * HOUR_MS),
        makeStep("s3", "review", "review_round", "running", now - 4.9 * HOUR_MS),
      ],
      {
        review: { round: 2, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: { reviewer: "pwragent://thread/tl-426?backend=codex&instanceId=peer-studio" },
      },
    ),
    baseRun(
      "run-434",
      434,
      "AST-234",
      "Show the billing period in the invoice header",
      "build",
      "active",
      "Builder",
      38 * MINUTE_MS,
      [
        makeStep("s1", "build", "builder_started", "running", now - 38 * MINUTE_MS, undefined, "pwragent://thread/tl-434?backend=claude&instanceId=peer-outpost"),
      ],
      {
        threads: { builder: "pwragent://thread/tl-434?backend=claude&instanceId=peer-outpost" },
      },
    ),
    baseRun(
      "run-435",
      435,
      "AST-235",
      "Index orders by customer and created date",
      "build",
      "active",
      "Builder",
      12 * MINUTE_MS,
      [
        makeStep("s1", "build", "builder_started", "running", now - 12 * MINUTE_MS, undefined, "pwragent://thread/tl-435?backend=codex"),
      ],
      {
        threads: { builder: "pwragent://thread/tl-435?backend=codex" },
      },
    ),
    baseRun(
      "run-422",
      422,
      "AST-222",
      "Collapse duplicate toast notifications",
      "land",
      "completed",
      "Land",
      6.0 * HOUR_MS,
      [
        makeStep("s1", "build", "builder_started", "done", now - 6.0 * HOUR_MS, now - 4.6 * HOUR_MS),
        makeStep("s2", "verify", "verifier_started", "done", now - 4.6 * HOUR_MS, now - 4.1 * HOUR_MS),
        makeStep("s3", "review", "review_started", "done", now - 4.1 * HOUR_MS, now - 2.9 * HOUR_MS),
        makeStep("s4", "land", "seats_evaluated", "gate", now - 2.9 * HOUR_MS, now - 2.2 * HOUR_MS),
        makeStep("s5", "land", "enqueued", "done", now - 2.2 * HOUR_MS, now - 2.0 * HOUR_MS),
        makeStep("s6", "land", "merged", "done", now - 2.0 * HOUR_MS, now - 2.0 * HOUR_MS),
        makeStep("s7", "land", "post_merge", "done", now - 1.6 * HOUR_MS, now - 1.5 * HOUR_MS),
      ],
      {
        prLifecycle: "merged",
        postMerge: {
          mergedAt: now - 2.0 * HOUR_MS,
          mergeCommitOid: revision.headOid,
          requesterNotifiedAt: now - 1.5 * HOUR_MS,
        },
        threads: { builder: "pwragent://thread/tl-422?backend=codex&instanceId=peer-studio" },
      },
    ),
    baseRun(
      "run-spec-240",
      undefined,
      "AST-240",
      "Draft rate-limit policy for webhooks",
      "spec",
      "active",
      "Spec",
      19 * MINUTE_MS,
      [
        makeStep("s1", "spec", "spec_drafted", "running", now - 19 * MINUTE_MS, undefined, "pwragent://thread/tl-spec-240?backend=claude"),
      ],
      {
        threads: { spec: "pwragent://thread/tl-spec-240?backend=claude" },
      },
    ),
  ];
}

/**
 * 100% contrived multi-host Factory Timeline fixture matching northwind-labs/Aster-Factory-Fixture
 * across MacBook Pro (local), Mac Studio, and Linux Outpost peers.
 */
export function buildTimelineShowcasePullRequests(now: number): PullRequest[] {
  return [
    makePr(now, 431, "Cache resolved feature flags per request", "mira", 4.2 * HOUR_MS, {
      activity: { checks: "passed", review: "approved" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-431?backend=codex&instanceId=peer-studio",
          running: false, snoozed: false, settled: false,
          instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "connected",
          title: "Cache resolved feature flags per request", harnessLabel: "Codex · gpt-5.5-codex",
        }],
        agentRunning: false, snoozed: false, settled: false, managedReview: "settled", mergeable: "mergeable",
      },
    }),
    makePr(now, 427, "Trim unused locale bundles from the web build", "casey", 52 * MINUTE_MS, {
      activity: { checks: "passed", review: "approved" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-427?backend=claude",
          running: false, snoozed: false, settled: false,
          title: "Trim unused locale bundles", harnessLabel: "Claude · opus-5.5",
        }],
        agentRunning: false, snoozed: false, settled: false, managedReview: "settled", mergeable: "mergeable",
      },
    }),
    makePr(now, 428, "Retry webhook deliveries with jittered backoff", "devon", 14 * MINUTE_MS, {
      activity: { checks: "pending", review: "review_required" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-428?backend=claude&instanceId=peer-outpost",
          running: true, snoozed: false, settled: false,
          instanceId: "peer-outpost", instanceLabel: "Linux Outpost", peerStatus: "connected",
          title: "Review: Retry webhook deliveries", harnessLabel: "Claude · sonnet-5.5",
        }],
        agentRunning: true, snoozed: false, settled: false,
      },
    }),
    makePr(now, 433, "Paginate the audit log export", "noor", 3 * MINUTE_MS, {
      activity: { checks: "pending", review: "review_required" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-433?backend=claude&instanceId=peer-outpost",
          running: true, snoozed: false, settled: false,
          instanceId: "peer-outpost", instanceLabel: "Linux Outpost", peerStatus: "connected",
          title: "Paginate the audit log export", harnessLabel: "Claude · sonnet-5.5",
        }],
        agentRunning: true, snoozed: false, settled: false,
      },
    }),
    makePr(now, 425, "Move session tokens to the encrypted store", "alex", 5.6 * HOUR_MS, {
      activity: { checks: "failed", review: "review_required" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-425?backend=codex",
          running: false, snoozed: false, settled: false,
          title: "Move session tokens to the encrypted store", harnessLabel: "Codex · gpt-5.5-codex",
        }],
        agentRunning: false, snoozed: false, settled: false,
      },
    }),
    makePr(now, 419, "Upgrade the ORM to 6.2", "jordan", 11.4 * HOUR_MS, {
      activity: { checks: "passed", review: "review_required" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-419?backend=claude&instanceId=peer-outpost",
          running: false, snoozed: false, settled: false,
          instanceId: "peer-outpost", instanceLabel: "Linux Outpost", peerStatus: "connected",
          title: "Upgrade the ORM to 6.2", harnessLabel: "Claude · opus-5.5",
        }],
        agentRunning: false, snoozed: false, settled: false, mergeable: "conflicting",
      },
    }),
    makePr(now, 430, "Add a retry budget to the outbound mailer", "riley", 2.67 * HOUR_MS, {
      activity: { checks: "passed", review: "review_required" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-430?backend=claude",
          running: false, snoozed: false, settled: false,
          title: "Mailer retry budget", harnessLabel: "Claude · opus-5.5",
        }],
        agentRunning: false, snoozed: false, settled: false,
      },
    }),
    makePr(now, 426, "Explain plan output in the query console", "lee", 4.9 * HOUR_MS, {
      activity: { checks: "passed", review: "review_required" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-426?backend=codex&instanceId=peer-studio",
          running: false, snoozed: false, settled: false,
          instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "disconnected",
          title: "Explain plan output · review round 2", harnessLabel: "Codex · gpt-5.5-codex",
        }],
        agentRunning: false, snoozed: false, settled: false, managedReview: "running",
      },
    }),
    makePr(now, 434, "Show the billing period in the invoice header", "quinn", 38 * MINUTE_MS, {
      activity: { checks: "absent" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-434?backend=claude&instanceId=peer-outpost",
          running: true, snoozed: false, settled: false,
          instanceId: "peer-outpost", instanceLabel: "Linux Outpost", peerStatus: "connected",
          title: "Show the billing period in the invoice header", harnessLabel: "Claude · opus-5.5",
        }],
        agentRunning: true, snoozed: false, settled: false,
      },
    }),
    makePr(now, 435, "Index orders by customer and created date", "ash", 12 * MINUTE_MS, {
      activity: { checks: "absent" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-435?backend=codex",
          running: true, snoozed: false, settled: false,
          title: "Index orders by customer and created date", harnessLabel: "Codex · gpt-5.5-codex",
        }],
        agentRunning: true, snoozed: false, settled: false,
      },
    }),
    makePr(now, 436, "Spike: stream CSV export", "sasha", 26 * HOUR_MS, {
      draft: true,
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-436?backend=claude",
          running: false, snoozed: false, settled: false,
          title: "Stream CSV export spike", harnessLabel: "Claude · opus-5.5",
        }],
        agentRunning: false, snoozed: false, settled: false,
      },
    }),
    makePr(now, 422, "Collapse duplicate toast notifications", "kai", 2 * HOUR_MS, {
      lifecycle: "merged",
      activity: { checks: "passed", review: "approved" },
      localState: {
        threads: [{
          threadRef: "pwragent://thread/tl-422?backend=codex&instanceId=peer-studio",
          running: false, snoozed: false, settled: true,
          instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "connected",
          title: "Collapse duplicate toast notifications", harnessLabel: "Codex · gpt-5.5-codex",
        }],
        agentRunning: false, snoozed: false, settled: true,
      },
    }),
  ];
}

/** Builds a 55-PR dataset (showcase + 43 additional synthetic PRs) for scale & zoom tests. */
export function buildLargeTimelinePullRequests(count = 55, now = Date.now() - 40_000): PullRequest[] {
  const list = buildTimelineShowcasePullRequests(now);
  let nextNum = 500;
  while (list.length < count) {
    const idx = list.length;
    const checks = (["passed", "pending", "failed", "absent"] as const)[idx % 4]!;
    const remote = idx % 2 === 0;
    list.push(
      makePr(now, nextNum, `Improve pipeline stage ${nextNum}`, "mira", ((idx % 20) + 1) * 35 * MINUTE_MS, {
        draft: idx % 9 === 0,
        activity: {
          checks,
          review: checks === "passed" ? "approved" : "review_required",
        },
        localState: {
          threads: idx % 4 === 0
            ? [{
                threadRef: `pwragent://thread/tl-${nextNum}?backend=codex${remote ? "&instanceId=peer-studio" : ""}`,
                running: idx % 8 === 0,
                snoozed: false,
                settled: false,
                ...(remote ? { instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "connected" as const } : {}),
                title: `Work on pipeline stage ${nextNum}`,
                harnessLabel: "Codex · gpt-5.5-codex",
              }]
            : [],
          agentRunning: idx % 8 === 0,
          snoozed: false,
          settled: false,
          mergeable: checks === "passed" ? "mergeable" : "unknown",
        },
      }),
    );
    nextNum += 1;
  }
  return list;
}

/**
 * Serves contrived Timeline PRs, multi-step Autopilot runs, and contrived
 * Federation host labels (`MacBook Pro` / `Mac Studio` / `Linux Outpost`) over
 * the real main-process IPC channels.
 */
export async function serveFactoryTimelineBoard(
  electronApp: ElectronApplication,
  options: { count?: number; includeRuns?: boolean } = {},
) {
  const now = Date.now() - 40_000;
  const pullRequests = options.count && options.count > 12
    ? buildLargeTimelinePullRequests(options.count, now)
    : buildTimelineShowcasePullRequests(now);
  const runsTemplate = options.includeRuns === false ? [] : makeShowcaseRuns("__PROJECT_KEY__", now);

  await retryTransientRpcCall(() => electronApp.evaluate(({ ipcMain }, input) => {
    ipcMain.removeHandler(input.healthChannel);
    ipcMain.handle(input.healthChannel, () => ({
      health: {
        instanceId: "inst-mbp-fixture",
        localLabel: "MacBook Pro",
        peers: [
          { id: "peer-studio", label: "Mac Studio", status: "connected", capabilities: [] },
          { id: "peer-outpost", label: "Linux Outpost", status: "connected", capabilities: [] },
        ],
      },
    }));

    ipcMain.removeHandler(input.autopilotChannel);
    ipcMain.handle(input.autopilotChannel, (_event, request: { projectKey: string }): FactoryAutopilotProjectSnapshot => ({
      projectKey: request.projectKey,
      repository: `${input.repository.owner}/${input.repository.name}`,
      policy: input.policy,
      policyWarnings: [],
      todaySpendUsd: 7.42,
      dailySpendCapUsd: 60,
      activeRunCount: 4,
      maxConcurrentRuns: 4,
      runs: input.runsTemplate.map((run) => ({ ...run, projectKey: request.projectKey })),
      observeSummary: {
        windowDays: 7,
        rows: [],
        mergedCount: 3,
        revertedCount: 0,
        spendUsd: 7.42,
        capUsd: 60,
      },
      observeEntries: [],
      observedAt: input.now,
    }));

    ipcMain.removeHandler(input.readChannel);
    ipcMain.handle(input.readChannel, (_event, request: FactoryProjectReadRequest): FactoryProjectProjection => {
      const observed: FactoryProjectProjection = {
        projectKey: request.projectKey,
        repository: input.repository,
        inventory: "observed",
        truncated: false,
        authority: { source: "local_owner_github", observedAt: input.now },
        pullRequests: input.pullRequests,
      };
      const match = input.pullRequests.find((candidate) => candidate.number === request.selection?.number);
      if (match) {
        const checks = match.activity?.checks;
        observed.selected = {
          kind: "observed",
          evidence: {
            pullRequest: { ...match, activity: undefined, localState: undefined },
            revision: input.revision,
            revisionState: "current",
            ci: checks === "failed" ? "failed" : checks === "pending" ? "pending" : "passed",
            review: "inconclusive",
            reviewCoverage: "complete",
            candidate: { kind: "none" },
            digest: `timeline-${match.number}`,
            receipts: [
              {
                kind: "test",
                name: "desktop-e2e (macos-26)",
                headOid: input.revision.headOid,
                source: "github",
                required: true,
                status: checks === "failed" ? "failed" : checks === "pending" ? "pending" : "current",
              },
              {
                kind: "test",
                name: "unit (linux)",
                headOid: input.revision.headOid,
                source: "github",
                required: true,
                status: "current",
              },
            ],
          },
        };
      }
      return observed;
    });
  }, {
    readChannel: FACTORY_PROJECT_READ_CHANNEL,
    autopilotChannel: FACTORY_AUTOPILOT_CHANNEL,
    healthChannel: FEDERATION_GET_HEALTH_CHANNEL,
    repository,
    revision,
    policy: CONTRIVED_POLICY,
    pullRequests,
    runsTemplate,
    now,
  }));
}
