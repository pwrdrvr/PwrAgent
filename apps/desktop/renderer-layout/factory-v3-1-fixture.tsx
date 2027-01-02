import { createRoot } from "react-dom/client";
import { createEmptyDeliveryLoopAttempts, defaultFactoryDeliveryLoopConfig, type FactoryDeliveryLoopSnapshot } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";

type FactoryPullRequestProjection = FactoryProjectProjection["pullRequests"][number];
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { deriveLocalPrePrPlan, disposeLocalThread, resolveEffectiveProjectWorkflow, resolveFactoryProjectAutomation, type FactoryLaunchUxActionState, type FactoryLocalItem, type FactoryPlannedStep } from "@pwragent/shared/factory-workflow";
import { NAVIGATION_QUERY_PROTOCOL_VERSION } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { FactoryWindow } from "../src/renderer/src/features/factory/FactoryWindow";
import {
  checkFocusRingContainment,
  checkInlineIconGap,
  checkInteractiveHitTests,
  checkLayoutBoxPreserved,
  checkNoHorizontalOverflow,
  checkNoTextOverlap,
  checkNoUnmarkedTextClipping,
  checkPaneContentInsets,
  checkPopoverViewportBounds,
  checkPrimaryActionInViewport,
  checkStackedSectionGaps,
  describeElement,
  rectSnapshot,
  type InvariantViolation,
  type RectSnapshot,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";
import "../src/renderer/src/features/factory/factory.css";

const NOW = 1_790_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;
const BASE_OID = "a".repeat(40);
const HEAD_OID = (n: number) => `${n}`.padStart(40, "c");

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const linearScopeFixture = params.get("linearScope") === "1" || params.get("linearScope") === "many";
// "many" lists enough projects that the project field becomes a search popover.
const manyLinearProjects = params.get("linearScope") === "many";
const LINEAR_PROJECT_NAMES = [
  "Archive Tools", "Billing", "Cartography", "Dormer", "Echo", "Fjord", "Garnet", "Harbor", "Iris", "Juniper",
  "Kestrel", "Lumen", "Mesa", "Nimbus", "Onyx", "Pylon", "Quill", "Rgit", "Sable", "Tern", "Umber",
  "Vesper", "Willow", "Xenon", "Yarrow", "Zephyr", "Alder", "Basalt", "Cobalt", "Delta", "Ember",
];
// "held" keeps the Linear and Jira scope lists loading until the spec settles them.
let settleScopeOptions: (outcome: "loaded" | "failed") => void = () => undefined;
const scopeOptionsSettled = params.get("scopeOptions") === "held"
  ? new Promise<"loaded" | "failed">((resolve) => { settleScopeOptions = resolve; })
  : Promise.resolve("loaded" as const);
async function readScopeOptions<T>(options: T): Promise<T> {
  if (await scopeOptionsSettled === "failed") throw new Error("Scope lists unavailable");
  return options;
}
// The saved scope has names wider than the pickers' minimum size.
const longScopeNames = params.get("longScopeNames") === "1";
const LONG_LINEAR_PROJECT = { id: "long-project", name: "Aster Platform Reliability", identifier: "AST-LONG" };
const LONG_ATLASSIAN_SITE = { id: "c-long", site: "acme-global-operations.atlassian.net", name: "Acme Global Operations" };
const selectedLinearProject = new Map<string, string | null>();
// A machine with Atlassian Rovo MCP configured; without it the fixture shows no Jira at all.
const atlassianFixture = params.get("atlassian") === "1";
const selectedAtlassianScope = new Map<string, { site: string | null; project: string | null }>();
const errorBanner = params.get("errorBanner") === "1";
const withLocalItem = params.get("local") === "1";
/** A PR Late UX action on the local item: restart, design, review, stalled or blocked. */
const uxFixture = params.get("ux");
const withSpecRun = params.get("spec") === "1";
// The local item's agent is running but has not reported for a long time: a Stuck problem.
const stalledLocalItem = params.get("stall") === "1";
// A failed action receipt from earlier in this window's session.
const failedReceipt = params.get("receipt") === "failed";
// Director voice is available, but the call never connects.
const voiceConnecting = params.get("voice") === "connecting";
const platform = params.get("platform") || "darwin";
document.documentElement.setAttribute("data-theme", theme);
document.documentElement.setAttribute("data-platform", platform);
window.localStorage.clear();

const pwrAgnt: FactoryProjectOption = {
  key: "directory:/Users/harold/pwrdrvr/PwrAgnt",
  label: params.has("outside") ? "Aster" : "PwrAgnt",
  path: "/Users/harold/pwrdrvr/PwrAgnt",
  origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
  tracked: true,
};

const docsSite: FactoryProjectOption = {
  key: "directory:/Users/harold/pwrdrvr/docs.pwragent.ai",
  label: "docs.pwragent.ai",
  path: "/Users/harold/pwrdrvr/docs.pwragent.ai",
  origin: { owner: "pwrdrvr", repository: "docs.pwragent.ai" },
  tracked: true,
};

const untrackedRepos: FactoryProjectOption[] = [
  {
    key: "directory:/Users/harold/pwrdrvr/pwragent-site",
    label: "pwragent-site",
    path: "/Users/harold/pwrdrvr/pwragent-site",
    origin: { owner: "pwrdrvr", repository: "pwragent-site" },
    tracked: false,
  },
  {
    key: "directory:/Users/harold/pwrdrvr/pwrsuite-lab",
    label: "pwrsuite-lab",
    path: "/Users/harold/pwrdrvr/pwrsuite-lab",
    origin: { owner: "pwrdrvr", repository: "pwrsuite-lab" },
    tracked: false,
  },
  {
    key: "directory:/Users/harold/pwrdrvr/runpod-mcp",
    label: "runpod-mcp",
    path: "/Users/harold/pwrdrvr/runpod-mcp",
    origin: { owner: "pwrdrvr", repository: "runpod-mcp" },
    tracked: false,
  },
];

const untrackableDir: FactoryProjectOption = {
  key: "directory:/Users/harold/notes/scratch-notes",
  label: "scratch-notes",
  path: "/Users/harold/notes/scratch-notes",
  tracked: false,
};

function externalThreadSnapshot(projectKey: string, showOutside: boolean): FactoryDeliveryLoopSnapshot {
  const threadRef = "pwragent://thread/aster-rollout?backend=codex";
  const issueFields = {
    source: "linear" as const, labels: [], updatedAt: NOW, blockedBy: [],
    preflightStatus: "posted" as const, attempts: createEmptyDeliveryLoopAttempts(),
  };
  const config = {
    ...defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "AST" }),
    enrolled: true,
  };
  return {
    projectKey, config, linearConnected: true, liveExecutionAvailable: true,
    issues: [
      { ...issueFields, id: "export", key: "AST-16", title: "Stream large archive exports", state: "todo" },
      { ...issueFields, id: "retry", key: "AST-19", title: "Retry stalled import batches", state: "in_progress" },
      { ...issueFields, id: "schedule", key: "AST-25", title: "Keep archived schedules out of reports", state: "in_progress" },
    ],
    ...(showOutside ? {
      externalThreads: [{
        title: "Coordinate the Aster archive rollout", threadRef, hostLabel: "Studio Mac",
        status: "active" as const, issueKeys: ["AST-16", "AST-19"], adoptableIssueKeys: ["AST-16", "AST-19"],
      }, {
        title: "Audit release notes", threadRef: "pwragent://thread/aster-notes?backend=claude",
        hostLabel: "Build Mac", status: "idle" as const, issueKeys: [], adoptableIssueKeys: [],
      }, ...Array.from({ length: params.get("outside") === "overflow" ? 40 : 0 }, (_, index) => ({
        title: `Audit archive batch ${index + 1}`, threadRef: `pwragent://thread/batch-${index}?backend=codex`,
        hostLabel: "Build Mac", status: "idle" as const, issueKeys: [], adoptableIssueKeys: [],
      }))],
      dispatchHoldsByIssueId: {
        export: { kind: "external_thread", reason: "Active in thread Coordinate the Aster archive rollout (managed outside Factory)", threadRef },
        retry: { kind: "external_thread", reason: "Active in thread Coordinate the Aster archive rollout (managed outside Factory)", threadRef },
        schedule: { kind: "tracker_in_progress", reason: "Already In Progress in the tracker (managed outside Factory)" },
      },
      lastTick: {
        dryRun: true, evaluatedAt: NOW, actions: [], cycleGroups: [],
        controls: { ok: true, errors: [], issuesRead: 3 },
        tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
      },
    } : {}),
  };
}

function pr(
  repo: string,
  overrides: Partial<FactoryPullRequestProjection> & { number: number; title: string },
): FactoryPullRequestProjection {
  const { number, title, ...rest } = overrides;
  return {
    number,
    title,
    url: `https://github.com/${repo}/pull/${number}`,
    lifecycle: "open",
    firstParty: true,
    draft: false,
    revision: { headOid: HEAD_OID(number), baseOid: BASE_OID },
    activity: {
      checks: "passed",
      updatedAt: NOW - 10 * MIN,
      author: "huntharo",
      isBot: false,
      files: [{ path: "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx", additions: 28, deletions: 9 }],
      changedFiles: ["apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx"],
    },
    localState: {
      threads: [],
      agentRunning: false,
      snoozed: false,
      settled: false,
      mergeable: "mergeable",
    },
    ...rest,
  };
}

const pwrAgntPrs: FactoryPullRequestProjection[] = [
  // Ready 1: Low-risk docs PR
  pr("pwrdrvr/PwrAgnt", {
    number: 5084,
    title: "docs(factory): clarify local profile policy precedence over repo FACTORY.md",
    activity: {
      checks: "passed",
      updatedAt: NOW - 12 * MIN,
      author: "huntharo",
      files: [{ path: "docs/factory-autopilot.md", additions: 34, deletions: 8 }],
      changedFiles: ["docs/factory-autopilot.md"],
    },
  }),
  // Ready 2: GitHub Approved PR
  pr("pwrdrvr/PwrAgnt", {
    number: 5082,
    title: "fix(desktop): deduplicate Factory inventory reads when regaining window focus",
    activity: {
      checks: "passed",
      review: "approved",
      updatedAt: NOW - 35 * MIN,
      author: "huntharo",
      files: [
        { path: "apps/desktop/src/main/factory/projection-service.ts", additions: 19, deletions: 6 },
        { path: "apps/desktop/src/main/__tests__/factory-projection.test.ts", additions: 42, deletions: 0 },
      ],
      changedFiles: [
        "apps/desktop/src/main/factory/projection-service.ts",
        "apps/desktop/src/main/__tests__/factory-projection.test.ts",
      ],
    },
  }),
  // Ready 3: Managed-review covered PR
  pr("pwrdrvr/PwrAgnt", {
    number: 5080,
    title: "feat(factory): persist tracked sidebar projects in local profile configuration",
    activity: {
      checks: "passed",
      updatedAt: NOW - 55 * MIN,
      author: "huntharo",
      files: [
        { path: "packages/owner-core/src/factory/local-policy.ts", additions: 64, deletions: 11 },
        { path: "packages/owner-core/src/__tests__/factory-local-policy.test.ts", additions: 88, deletions: 0 },
      ],
      changedFiles: [
        "packages/owner-core/src/factory/local-policy.ts",
        "packages/owner-core/src/__tests__/factory-local-policy.test.ts",
      ],
    },
    localState: {
      threads: [{ threadRef: "pwragent://thread/t-5080?backend=codex", running: false, snoozed: false, settled: false }],
      agentRunning: false,
      snoozed: false,
      settled: false,
      mergeable: "mergeable",
      managedReview: "settled",
      reviewCoverage: {
        mode: "substantial",
        verdict: "covered",
        reasonCode: "exact_head",
        reason: "Managed review covers current head.",
        reviewedHead: HEAD_OID(5080),
        currentHead: HEAD_OID(5080),
        judgedBy: "exact",
      },
    },
  }),
  // Needs you 1: Fresh human failure (5m ago)
  pr("pwrdrvr/PwrAgnt", {
    number: 5083,
    title: "feat(factory): widen queue rail to two-line titles and unify rollback risk assessment",
    activity: {
      checks: "failed",
      updatedAt: NOW - 5 * MIN,
      author: "huntharo",
      files: [
        { path: "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx", additions: 96, deletions: 24 },
        { path: "apps/desktop/src/renderer/src/features/factory/FactoryProofStrip.tsx", additions: 54, deletions: 18 },
        { path: "apps/desktop/src/renderer/src/features/factory/__tests__/FactoryV31.test.tsx", additions: 140, deletions: 0 },
      ],
      changedFiles: [
        "apps/desktop/src/renderer/src/features/factory/FactoryQueueView.tsx",
        "apps/desktop/src/renderer/src/features/factory/FactoryProofStrip.tsx",
        "apps/desktop/src/renderer/src/features/factory/__tests__/FactoryV31.test.tsx",
      ],
    },
    localState: {
      threads: [{ threadRef: "pwragent://thread/t-5083?backend=codex", running: false, snoozed: false, settled: false }],
      agentRunning: false,
      snoozed: false,
      settled: false,
      mergeable: "mergeable",
    },
  }),
  // Needs you 2: Dependabot failed PR (4d ago) with package.json + pnpm-lock.yaml
  pr("pwrdrvr/PwrAgnt", {
    number: 4255,
    title: "build(deps): bump react and react-dom from 18.3.1 to 19.0.0",
    activity: {
      checks: "failed",
      updatedAt: NOW - 4 * DAY,
      author: "dependabot[bot]",
      isBot: true,
      files: [
        { path: "package.json", additions: 1, deletions: 1 },
        { path: "pnpm-lock.yaml", additions: 184, deletions: 172 },
      ],
      changedFiles: ["package.json", "pnpm-lock.yaml"],
    },
  }),
  // Needs you 3: Dependabot review-needed PR (6d ago)
  pr("pwrdrvr/PwrAgnt", {
    number: 4219,
    title: "build(deps-dev): bump @types/node from 22.10.1 to 22.13.4",
    activity: {
      checks: "passed",
      updatedAt: NOW - 6 * DAY,
      author: "dependabot[bot]",
      isBot: true,
      files: [
        { path: "package.json", additions: 1, deletions: 1 },
        { path: "pnpm-lock.yaml", additions: 22, deletions: 18 },
      ],
      changedFiles: ["package.json", "pnpm-lock.yaml"],
    },
  }),
  // Quiet 10d+ rows (collapsed by default; >80 lines so they need review instead of low-risk fast path)
  pr("pwrdrvr/PwrAgnt", {
    number: 3910,
    title: "chore(storage): drop legacy migration compatibility shim",
    activity: {
      checks: "passed",
      updatedAt: NOW - 14 * DAY,
      author: "huntharo",
      files: [{ path: "packages/sqlite-storage/src/compat.ts", additions: 34, deletions: 62 }],
      changedFiles: ["packages/sqlite-storage/src/compat.ts"],
    },
  }),
  pr("pwrdrvr/PwrAgnt", {
    number: 3892,
    title: "refactor(federation): tighten peer capability advertisement payload",
    activity: {
      checks: "passed",
      updatedAt: NOW - 19 * DAY,
      author: "huntharo",
      files: [{ path: "packages/federation/src/capabilities.ts", additions: 58, deletions: 41 }],
      changedFiles: ["packages/federation/src/capabilities.ts"],
    },
  }),
  // Stale unowned drafts (moved to footer Drafts popover)
  pr("pwrdrvr/PwrAgnt", {
    number: 3801,
    title: "WIP: exploratory SQLite WAL checkpoint scheduler",
    draft: true,
    activity: {
      checks: "pending",
      updatedAt: NOW - 12 * DAY,
      author: "huntharo",
      files: [{ path: "packages/sqlite-storage/src/checkpoint.ts", additions: 44, deletions: 0 }],
      changedFiles: ["packages/sqlite-storage/src/checkpoint.ts"],
    },
  }),
  pr("pwrdrvr/PwrAgnt", {
    number: 3774,
    title: "WIP: spike headless Linux tray icon fallback",
    draft: true,
    activity: {
      checks: "pending",
      updatedAt: NOW - 21 * DAY,
      author: "huntharo",
      files: [{ path: "apps/desktop/src/main/tray.ts", additions: 25, deletions: 3 }],
      changedFiles: ["apps/desktop/src/main/tray.ts"],
    },
  }),
];

const docsPrs: FactoryPullRequestProjection[] = [
  pr("pwrdrvr/docs.pwragent.ai", {
    number: 94,
    title: "docs: add Factory v3.1 Semi-auto quickstart without FACTORY.md",
    activity: {
      checks: "passed",
      review: "approved",
      updatedAt: NOW - 22 * MIN,
      author: "huntharo",
      files: [{ path: "content/docs/factory/semi-auto.mdx", additions: 72, deletions: 14 }],
      changedFiles: ["content/docs/factory/semi-auto.mdx"],
    },
  }),
];

// A red-main run still in Spec: no PR yet, so its Queue row leads with the
// spec chip instead of a PR number or branch mark.
const specRuns = (policy: FactoryAutopilotProjectSnapshot["policy"]): FactoryRun[] => withSpecRun
  ? [{
    id: "run-spec-red-main",
    projectKey: pwrAgnt.key,
    repository: "pwrdrvr/PwrAgnt",
    sourceKey: "red_main:ci",
    source: { kind: "red_main", repository: "pwrdrvr/PwrAgnt", workflowName: "ci" },
    title: "Restore the flaky snapshot upload retry on main",
    referenceLabel: "main · ci",
    policy,
    stage: "spec",
    status: "needs_you",
    changedFiles: [],
    spec: { required: true, approved: false },
    review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: NOW - 30 * MIN,
    updatedAt: NOW - 12 * MIN,
  }]
  : [];

const budgetOnly = params.has("budget-only");
const localMode = params.get("autopilot") === "semi-auto" ? "semi_auto" : "off";
const snapshots: Record<string, FactoryAutopilotProjectSnapshot> = {
  [pwrAgnt.key]: {
    projectKey: pwrAgnt.key,
    repository: "pwrdrvr/PwrAgnt",
    policySource: budgetOnly ? "repo" : "local",
    repoPolicyFound: budgetOnly,
    localMode,
    policy: {
      source: {
        ref: "refs/remotes/origin/main", commitOid: BASE_OID, path: ".pwragent/FACTORY.md", found: budgetOnly,
        rawMarkdown: budgetOnly ? "---\nautopilot:\n  daily_spend_usd: 500\n---\n" : undefined,
      },
      autopilot: { mode: localMode, repoMode: budgetOnly ? null : undefined, dailySpendUsd: budgetOnly ? 500 : 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true, linearTeam: "PWR" },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" },
      seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
      riskRouting: { allowLowRiskFastPath: true, allowGithubApprovedReady: true },
      preferredBackend: "codex",
    },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: budgetOnly ? 100 : 60,
    budget: budgetOnly ? {
      day: new Date(NOW).toISOString().slice(0, 10), spentUsd: 0, heldUsd: 0, usedUsd: 0,
      limitUsd: 100, remainingUsd: 100, limits: [{ source: "setup", usd: 100 }, { source: "repository", usd: 500 }],
    } : undefined,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt: NOW,
  },
  [docsSite.key]: {
    projectKey: docsSite.key,
    repository: "pwrdrvr/docs.pwragent.ai",
    policySource: "local",
    repoPolicyFound: false,
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: BASE_OID, path: ".pwragent/FACTORY.md", found: false },
      autopilot: { mode: "off", dailySpendUsd: 30, maxConcurrentRuns: 2 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" },
      seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
      riskRouting: { allowLowRiskFastPath: true, allowGithubApprovedReady: true },
      preferredBackend: "codex",
    },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 30,
    activeRunCount: 0,
    maxConcurrentRuns: 2,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 270 },
    observeEntries: [],
    observedAt: NOW,
  },
};

const pwrAgntSnapshot = snapshots[pwrAgnt.key]!;
pwrAgntSnapshot.runs = specRuns(pwrAgntSnapshot.policy);

const sampleTodos: ThreadTodo[] = [
  {
    id: "todo-1",
    backend: "codex",
    threadId: "t-5083",
    kind: "reminder",
    title: "Add keyboard shortcut to collapse Quiet 10d+ rows",
    detail: "Allow pressing Q in the Queue rail to toggle quiet PRs older than 10 days.",
    status: "open",
    action: { type: "start_thread", prompt: "Add keyboard shortcut Q for Quiet 10d+ toggle." },
    sourceProject: {
      key: pwrAgnt.key,
      label: pwrAgnt.label,
      path: pwrAgnt.path,
      repositoryKey: "github.com/pwrdrvr/pwragnt",
    },
    createdAt: NOW - 2 * DAY,
    updatedAt: NOW - 2 * DAY,
  },
];

let projectsList = [pwrAgnt, docsSite, ...untrackedRepos, untrackableDir];

const makeProjection = (projectKey: string): FactoryProjectProjection => {
  const isDocs = projectKey === docsSite.key;
  return {
    projectKey,
    repository: {
      host: "github.com",
      owner: "pwrdrvr",
      name: isDocs ? "docs.pwragent.ai" : "PwrAgnt",
    },
    authority: { source: "local_owner_github", observedAt: NOW },
    inventory: "observed",
    truncated: false,
    pullRequests: isDocs ? docsPrs : projectKey === pwrAgnt.key ? pwrAgntPrs : [],
  };
};

// The New brief panel's start: the project's new-thread settings and this
// machine's provider catalog, as the composer reads them.
const fixtureBackends = [
  {
    kind: "codex",
    label: "Codex",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "gpt-5.5", label: "GPT-5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-5.5-mini", label: "GPT-5.5 mini", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
      ],
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
    },
  },
  {
    kind: "claude",
    label: "Claude",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high", "max"] },
      ],
    },
  },
] as unknown as BackendSummary[];

const localCommitStep: FactoryPlannedStep = {
  step: { id: "step-commit", kind: "commit", label: "Commit", gate: "auto" },
  phase: "pre_pr",
  status: "done",
  subLabel: "↑3",
};
const localOpenPrStep: FactoryPlannedStep = {
  step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask" },
  phase: "pre_pr",
  status: "current",
  subLabel: "Ready",
};

// A detached pre-PR thread on this Mac: the Factory window shows it in the
// Queue's Needs-you lane and, when selected, in FactoryLocalDrawer.
const localItems: FactoryLocalItem[] = [
  {
    key: "thread:codex:thr-local-checksum",
    projectKey: pwrAgnt.key,
    projectLabel: pwrAgnt.label,
    backend: "codex",
    threadId: "thr-local-checksum",
    threadRef: "pwragent://thread/codex/thr-local-checksum",
    title: "Stream checksum validation for snapshot uploads",
    harnessLabel: "Codex · gpt-5.5",
    detached: true,
    baseBranch: "main",
    headOid: HEAD_OID(77),
    agentRunning: stalledLocalItem,
    lastActivityAt: NOW - 42 * MIN,
    git: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 3,
      baseAheadCommitCount: 3,
      baseBehindCommitCount: 1,
    },
    review: { status: "none", open: 0, rounds: 0 },
    workflowId: "pr-early",
    workflowName: "PR Early",
    prMode: "early",
    plan: [localCommitStep, localOpenPrStep],
    disposition: {
      lane: "needs_you",
      reasonRank: 1,
      pill: "Open PR",
      pillKind: "decision",
      reasonLine: "Open PR · Ready",
      auto: false,
      nextStep: localOpenPrStep,
    },
    badges: [],
  },
];

if (params.has("late-failure")) {
  const item = localItems[0]!;
  const baseOid = HEAD_OID(40);
  const policyKey = "d".repeat(64);
  const headOid = item.headOid!;
  const workflowId = "pr-late";
  const workflow = resolveEffectiveProjectWorkflow(item.projectKey, {
    assignments: { [item.projectKey]: { workflowId } }, snippets: [], workflows: [],
  });
  Object.assign(item, {
    workflowId, workflowName: "PR Late", policyKey, prMode: "late", detached: false,
    worktreePath: "/sample/aster", branch: "fix/checksum", agentRunning: true,
    harnessLabel: "Antigravity", backend: "acp:antigravity",
  });
  item.git.baseTipCommit = baseOid;
  item.run = { backend: item.backend, threadId: item.threadId, workflowId, done: [], resumedGates: [], updatedAt: NOW,
    failed: { stepId: "investigate", headOid, baseOid, policyKey, reason: "Implementing session is pinned to its provider.", at: NOW } };
  item.plan = deriveLocalPrePrPlan({ ...item, headOid }, workflow.steps, item.run).plan;
  item.disposition = disposeLocalThread({ ...item, autopilotMode: "semi_auto", now: NOW });
}

if (uxFixture) {
  const local = localItems[0]!;
  const baseOid = HEAD_OID(70);
  const childThreadRef = "pwragent://thread/ux-design?backend=claude";
  const binding = { policy: "auto" as const, headOid: local.headOid!, baseOid, policyKey: "fixture-policy" };
  const uxAction: FactoryLaunchUxActionState = uxFixture === "design"
    ? {
        ...binding, kind: "start_design",
        preservedRef: "refs/pwragent/ux-preserved/feat-snapshot-upload-checksum-validation-0123456789ab-89abcdef",
        preservedHeadOid: HEAD_OID(76),
        explanation: "This branch is back at its clean baseline. Approve a UX design before implementation starts again.",
      }
    : uxFixture === "review"
      ? {
          ...binding, kind: "review_implementation", childThreadId: "ux-design", childThreadRef,
          designHeadOid: baseOid, designTurnId: "design",
          refusal: "The last UX turn did not clear this branch. Read its findings in the UX thread and commit any fixes before you approve another review.",
          explanation: `${binding.headOid.slice(0, 10)} needs a UX review. The Claude thread that wrote the design checks the implementation against it.`,
        }
      : uxFixture === "stalled"
        ? {
            ...binding, kind: "pending", stalled: true, childThreadId: "ux-design", childThreadRef,
            explanation: "The UX design turn stopped without a result. Open the UX thread and send a message to finish it.",
          }
        : {
            ...binding, kind: "restart_design", restartBaselineOid: baseOid, preservedCommitCount: 3,
            explanation: "This branch changed UI or workflow files before it had a UX design (3 commits). A clean restart is necessary because the design must come first, and Factory never backdates one.",
          };
  localItems[0] = {
    ...local,
    detached: false,
    branch: "feat/snapshot-upload-checksum-validation-for-resumable-transfers",
    worktreePath: "/fixture/worktree",
    policyKey: binding.policyKey,
    git: { ...local.git, baseTipCommit: baseOid, dirtyFiles: uxFixture === "blocked" ? 2 : 0 },
    workflowId: "pr-late",
    workflowName: "PR Late",
    prMode: "late",
    uxAction,
    disposition: { ...local.disposition, pill: "UX design", reasonLine: uxAction.explanation },
  };
}

const api: Partial<DesktopApi> = {
  readFactoryWorkflowLibrary: budgetOnly ? async () => ({
    workflows: [], snippets: [],
    assignments: {
      [pwrAgnt.key]: {
        workflowId: "pr-late",
        automation: { ...resolveFactoryProjectAutomation(), mode: "live", spendUsd: 100 },
      },
    },
  }) : undefined,
  getNavigationLaunchpadConfig: async () => ({
    protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
    revision: "fixture",
    defaults: { backend: "codex", executionMode: "default", workMode: "local", model: "gpt-5.5", reasoningEffort: "high" },
  }),
  materializeDirectoryLaunchpad: (async () => ({ backend: "codex", threadId: "fixture-brief" })) as unknown as DesktopApi["materializeDirectoryLaunchpad"],
  submitThreadReply: (async () => ({ backend: "codex", threadId: "fixture-brief", queueStatus: "started" })) as unknown as DesktopApi["submitThreadReply"],
  listBackends: async () => ({ fetchedAt: NOW, backends: fixtureBackends }),
  factoryPublicationHandback: params.has("late-failure") ? async (request) => {
    const item = localItems[0]!;
    const headOid = item.headOid!;
    const baseOid = item.git.baseTipCommit!;
    const policyKey = item.policyKey!;
    const blocking = {
      source: "failed" as const,
      stepId: "investigate",
      stepLabel: "Investigate",
      reason: "Implementing session is pinned to its provider. Choose a compatible Antigravity model in PR Late setup or hand back publication for this exact commit.",
      headOid,
      recoverable: false,
    };
    const steps = [
      { stepId: "commit", label: "Commit", state: "done" as const },
      { stepId: "investigate", label: "Investigate", state: "failed" as const },
      { stepId: "review", label: "/review", state: "not_done" as const },
      { stepId: "verify", label: "Verify", state: "not_done" as const },
    ];
    if (request.action === "preview") {
      return {
        ok: true,
        action: "preview",
        digest: "fixture-handback-digest",
        preview: {
          projectKey: item.projectKey,
          backend: item.backend,
          threadId: item.threadId,
          threadRef: item.threadRef,
          title: item.title,
          repository: "pwrdrvr/PwrAgnt",
          branch: item.branch!,
          headOid,
          baseBranch: item.baseBranch,
          baseOid,
          policyKey,
          enrollment: "fixture-enrollment",
          blocking,
          steps,
          forgeAccess: "ask",
          digest: "fixture-handback-digest",
        },
      };
    }
    if (request.action === "confirm") {
      const handback = {
        id: "hb-fixture-0001",
        state: "active" as const,
        projectKey: item.projectKey,
        backend: item.backend,
        threadId: item.threadId,
        threadRef: item.threadRef,
        worktreePath: item.worktreePath!,
        branch: item.branch!,
        headOid,
        baseBranch: item.baseBranch,
        baseOid,
        policyKey,
        enrollment: "fixture-enrollment",
        blocking,
        steps,
        confirmedAt: NOW,
      };
      item.run = { ...item.run!, handback };
      item.disposition = disposeLocalThread({ ...item, autopilotMode: "semi_auto", now: NOW });
      return { ok: true, action: "confirm", handback };
    }
    const ended = {
      ...item.run!.handback!,
      state: "ended" as const,
      endedAt: NOW + 1000,
      endReason: "the operator returned it",
    };
    item.run = { ...item.run!, handback: ended };
    item.disposition = disposeLocalThread({ ...item, autopilotMode: "semi_auto", now: NOW });
    return { ok: true, action: "return", handback: ended };
  } : undefined,
  factoryProjectSetup: params.has("pr-late") ? async (request) => {
    const { projectKey } = request;
    const assignment = "assignment" in request ? request.assignment : { workflowId: "pr-late" };
    const workflow = resolveEffectiveProjectWorkflow(projectKey, { assignments: { [projectKey]: assignment }, workflows: [], snippets: [] });
    return {
      projectKey, assignment, workflow, profileWorkflow: workflow, tracked: true, revision: "a".repeat(64),
      owner: { instanceId: "isolated", label: "Aster" }, effectiveMode: "observe",
      codingChoices: [
        { backend: "codex", model: "gpt-6.3-astra", roles: ["investigation", "review", "repair"],
          reasoningEfforts: ["low", "medium", "high"], accountRef: "a".repeat(64) },
        { backend: "claude", model: "opus[1m]", roles: ["investigation", "repair"],
          reasoningEfforts: ["high"], accountRef: "b".repeat(64) },
      ],
      plan: { digest: "fixture", summaries: [], holds: ["Select a decision model."] },
      ownership: { complete: false, warnings: ["Peer inventory exceeded the limit."] },
      eligibleThreadRefs: ["pwragent://thread/local?backend=codex"], openPrAuthority: "ask",
      automation: resolveFactoryProjectAutomation(assignment),
      preview: workflow.steps.map((step) => ({ stepId: step.id, automatic: false, reason: "Observation only" })),
    };
  } : undefined,
  listFactoryProjects: async () => {
    if (params.get("dreamingProjects") === "first") return [];
    if (params.get("dreamingProjects") === "remote") return [{
      key: "repo:github.com/example/harbor", label: "Harbor", remoteOnly: true, tracked: true, path: "",
    }];
    return params.has("outside") ? [pwrAgnt] : projectsList;
  },
  readFactoryProjectsBatch: async (req) => {
    if (errorBanner) {
      throw new Error("Local Git is temporarily busy while loading Factory projects. Retry in a moment.");
    }
    return req.projects.map((p) => ({
      projectKey: p.projectKey,
      ok: true as const,
      projection: makeProjection(p.projectKey),
    }));
  },
  readFactoryProject: async (req) => {
    if (errorBanner) {
      throw new Error("Local Git is temporarily busy while loading Factory projects. Retry in a moment.");
    }
    return makeProjection(req.projectKey);
  },
  openFactoryThread: async () => undefined,
  ...(voiceConnecting
    ? {
      nativeVoiceCapability: async () => ({ available: true }),
      // The call never answers, so the panel stays on "Connecting".
      startNativeVoice: () => new Promise<never>(() => undefined),
      stopNativeVoice: async () => undefined,
      sendNativeVoiceText: async () => undefined,
      respondToNativeVoice: async () => undefined,
      onNativeVoiceEvent: () => () => undefined,
    } as unknown as Partial<DesktopApi>
    : {}),
  ...(withLocalItem
    ? {
      readFactoryLocalItems: async (req) => localItems.filter((item) => req.projectKeys.includes(item.projectKey)),
      runFactoryLaunchUxAction: uxFixture ? () => new Promise<never>(() => undefined) : undefined,
    } satisfies Partial<DesktopApi>
    : {}),
  mergeFactoryPullRequest: async (req) => ({
    ok: true as const,
    prNumber: req.prNumber,
    headOid: req.expectedHeadOid,
    mergeCommitSha: req.expectedHeadOid,
  }),
  factoryAutopilot: (async (req) => {
    if (!("projectKey" in req)) return { held: true };
    if (req.action === "set_project_tracking") {
      projectsList = projectsList.map((p) => (p.key === req.projectKey ? { ...p, tracked: req.tracked } : p));
      return { ok: true, projectKey: req.projectKey, tracked: req.tracked };
    }
    const existing = snapshots[req.projectKey] ?? snapshots[pwrAgnt.key]!;
    if (req.action === "update_local_policy") {
      const nextMode = req.patch.autopilotMode ?? existing.policy.autopilot.mode;
      const updated: FactoryAutopilotProjectSnapshot = {
        ...existing,
        localMode: req.patch.autopilotMode ?? existing.localMode,
        policy: {
          ...existing.policy,
          autopilot: {
            ...existing.policy.autopilot,
            mode: nextMode,
          },
          riskRouting: {
            allowLowRiskFastPath: req.patch.riskRouting?.allowLowRiskFastPath ?? existing.policy.riskRouting?.allowLowRiskFastPath ?? true,
            allowGithubApprovedReady: req.patch.riskRouting?.allowGithubApprovedReady ?? existing.policy.riskRouting?.allowGithubApprovedReady ?? true,
          },
          preferredBackend: req.patch.preferredBackend ?? existing.policy.preferredBackend,
        },
      };
      snapshots[req.projectKey] = updated;
      return updated;
    }
    return existing;
  }) as DesktopApi["factoryAutopilot"],
  readFactoryLinearScopeOptions: linearScopeFixture ? (teamKey) => readScopeOptions(teamKey
    ? {
      projects: manyLinearProjects
        ? [
          ...(longScopeNames ? [LONG_LINEAR_PROJECT] : []),
          { id: "aster-project", name: "Aster Web", identifier: "AST-WEB" },
          ...LINEAR_PROJECT_NAMES.map((name, index) => ({
            id: index === 0 ? "archive-project" : `project-${index}`,
            name,
            identifier: `AST-${index}`,
          })),
        ]
        : [{ id: "aster-project", name: "Aster Web" }, { id: "archive-project", name: "Archive Tools" }],
    }
    : { teams: [{ key: "AST", name: "Aster Engineering" }] })
    : undefined,
  readFactoryAtlassianScopeOptions: atlassianFixture ? (site) => readScopeOptions(site
    ? {
      projects: site === "acme-ops.atlassian.net"
        ? [{ key: "OPS", name: "Operations" }]
        : [{ key: "ACME", name: "Acme Web" }, { key: "MOB", name: "Acme Mobile" }],
    }
    : {
      sites: [
        { id: "c-acme", site: "acme.atlassian.net", name: "Acme" },
        { id: "c-ops", site: "acme-ops.atlassian.net", name: "Acme Operations" },
        ...(longScopeNames ? [LONG_ATLASSIAN_SITE] : []),
      ],
    })
    : undefined,
  factoryDeliveryLoop: async (req) => {
    if (atlassianFixture) {
      const scope = selectedAtlassianScope.get(req.projectKey) ?? {
        site: longScopeNames ? LONG_ATLASSIAN_SITE.site : "acme.atlassian.net",
        project: "ACME",
      };
      if (req.action === "set_atlassian_scope") {
        if (req.atlassianSite !== undefined) scope.site = req.atlassianSite;
        if (req.atlassianProjectKey !== undefined) scope.project = req.atlassianProjectKey;
      }
      selectedAtlassianScope.set(req.projectKey, scope);
      return {
        projectKey: req.projectKey,
        linearConnected: false,
        githubConnected: true,
        atlassianConnected: true,
        availableTrackers: { local: true, github: true, linear: false, atlassian: true },
        liveExecutionAvailable: true,
        config: {
          ...defaultFactoryDeliveryLoopConfig(req.projectKey),
          atlassianSite: scope.site,
          atlassianProjectKey: scope.project,
          enrolled: true,
          mode: "live",
          enabledTrackers: ["local", "atlassian"],
        },
        atlassianIssueCounts: {
          todo: 0,
          otherStatuses: [{ name: "Backlog", count: 4 }, { name: "In Progress", count: 2 }],
          truncated: false,
        },
        atlassianPrdScope: { confluenceSpace: "PRD", prdPages: ["327681", "327702"] },
        issues: [],
      };
    }
    if (linearScopeFixture) {
      if (req.action === "set_linear_scope" && req.linearProjectId !== undefined) {
        selectedLinearProject.set(req.projectKey, req.linearProjectId);
      }
      return {
        projectKey: req.projectKey,
        linearConnected: true,
        liveExecutionAvailable: true,
        config: {
          ...defaultFactoryDeliveryLoopConfig(req.projectKey, { linearTeamKey: "AST" }),
          linearProjectId: selectedLinearProject.get(req.projectKey) ?? (longScopeNames ? LONG_LINEAR_PROJECT.id : undefined),
          enrolled: true,
          mode: "live",
          enabledTrackers: ["local", "linear"],
        },
        linearIssueCounts: {
          todo: 0,
          otherStatuses: [{ name: "Backlog", count: 3 }, { name: "In Progress", count: 7 }],
          truncated: false,
        },
        issues: [],
      };
    }
    if (params.has("outside") && req.projectKey === pwrAgnt.key) {
      if (req.action === "adopt_thread" && params.get("outside") === "busy") {
        return new Promise<FactoryDeliveryLoopSnapshot>(() => undefined);
      }
      return externalThreadSnapshot(req.projectKey, params.get("outside") !== "before");
    }
    const baseCfg = defaultFactoryDeliveryLoopConfig(req.projectKey, { linearTeamKey: "PWR" });
    return {
      projectKey: req.projectKey,
      linearConnected: true,
      liveExecutionAvailable: true,
      config: {
        ...baseCfg,
        enrolled: true,
        mode: "live",
        caps: { ...baseCfg.caps, perTick: { ...baseCfg.caps.perTick, implement: 2 } },
        ownerLogins: ["rivera-ops"],
      },
      issues: [
        {
          id: "iss-1",
          key: "PWR-418",
          title: "Unify Rollback & risk tile with Overview landing verdict",
          state: "in_progress",
          externalUrl: "https://linear.app/pwrdrvr/issue/PWR-418",
          labels: ["factory"],
          updatedAt: NOW - 15 * MIN,
          preflightStatus: "none",
          attempts: {
            implement: 1, ciFix: 2, reviewFix: 0, mergeQueueFix: 0, noCiTicks: 0, reviewerBootRetries: 0, total: 3,
            infra: 1, refundedTotal: 1, refundedBy: { ci_fix: 1 }, resetCount: 0,
            failureLog: [
              {
                at: NOW - 40 * MIN,
                category: "ci_fix",
                classification: "infra",
                reason: "Provider rate limit (HTTP 429) after 52s",
                refundedCategory: "ci_fix",
              },
              {
                at: NOW - 20 * MIN,
                category: "ci_fix",
                classification: "functional",
                reason: "desktop-renderer suite failed after 12m",
              },
            ],
          },
          blockedBy: [],
          pr: {
            number: 5083,
            url: "https://github.com/pwrdrvr/PwrAgnt/pull/5083",
            title: "feat(factory): widen queue rail to two-line titles and unify rollback risk assessment",
            state: "open",
            headBranch: "feat/pr-5083",
            headOid: HEAD_OID(5083),
            mergeableState: "clean",
            autoMergeArmed: false,
            checks: [],
            reviews: [],
            reviewThreads: [],
          },
        },
        {
          id: "iss-2",
          key: "PWR-419",
          title: "Add 1-click project tracking checkboxes to Factory scope picker",
          state: "in_progress",
          externalUrl: "https://linear.app/pwrdrvr/issue/PWR-419",
          labels: ["factory"],
          updatedAt: NOW - 30 * MIN,
          preflightStatus: "none",
          attempts: { implement: 1, ciFix: 0, reviewFix: 0, mergeQueueFix: 0, noCiTicks: 0, reviewerBootRetries: 0, total: 1, infra: 0, refundedTotal: 0, refundedBy: {}, failureLog: [], resetCount: 0 },
          blockedBy: [],
          pr: {
            number: 5080,
            url: "https://github.com/pwrdrvr/PwrAgnt/pull/5080",
            title: "feat(factory): persist tracked sidebar projects in local profile configuration",
            state: "open",
            headBranch: "feat/pr-5080",
            headOid: HEAD_OID(5080),
            mergeableState: "clean",
            autoMergeArmed: false,
            checks: [],
            reviews: [],
            reviewThreads: [],
          },
        },
        {
          id: "iss-3",
          key: "PWR-422",
          title: "Expose local-first Semi-auto spend budget alert threshold",
          state: "todo",
          externalUrl: "https://linear.app/pwrdrvr/issue/PWR-422",
          labels: ["factory"],
          updatedAt: NOW - 2 * DAY,
          preflightStatus: "none",
          attempts: { implement: 0, ciFix: 0, reviewFix: 0, mergeQueueFix: 0, noCiTicks: 0, reviewerBootRetries: 0, total: 0, infra: 0, refundedTotal: 0, refundedBy: {}, failureLog: [], resetCount: 0 },
          blockedBy: [],
        },
        {
          id: "iss-4",
          key: "#123",
          source: "github",
          title: "Persist Hide bots preference per tracked workspace scope",
          state: "todo",
          externalUrl: "https://github.com/pwrdrvr/PwrAgnt/issues/123",
          labels: ["factory"],
          updatedAt: NOW - 3 * DAY,
          preflightStatus: "none",
          attempts: { implement: 0, ciFix: 0, reviewFix: 0, mergeQueueFix: 0, noCiTicks: 0, reviewerBootRetries: 0, total: 0, infra: 0, refundedTotal: 0, refundedBy: {}, failureLog: [], resetCount: 0 },
          blockedBy: [],
        },
      ],
    };
  },
  listThreadTodos: async () => ({
    todos: params.has("outside") ? [] : sampleTodos,
    mergeMethods: { defaultMethod: "squash", byProject: {} },
  }),
  copyText: async () => undefined,
  platform,
  runWindowControl: async () => undefined,
};

const host = window as unknown as {
  pwragent?: Partial<DesktopApi>;
  factoryInvariants?: FactoryInvariantsHandle;
};
host.pwragent = api;

export type FactoryFaultInjectionKind =
  | "none"
  | "viewbar-overflow"
  | "scope-popover-clips-right"
  | "merge-method-occluded"
  | "detail-pane-unpadded"
  | "detail-pane-double-padding"
  | "rail-mark-gap-collapsed";

export interface FactoryInvariantsHandle {
  waitSettled: () => Promise<void>;
  /** End the reads held by `scopeOptions=held`. */
  settleScopeOptions: (outcome: "loaded" | "failed") => void;
  setTheme: (nextTheme: "dark" | "light") => Promise<void>;
  reset: (nextTheme?: "dark" | "light") => Promise<void>;
  injectFault: (fault: FactoryFaultInjectionKind) => Promise<void>;
  checkSurface: (options?: {
    surface?: string;
    /** Check only this subtree, such as a modal slideover that covers the window. */
    rootSelector?: string;
    allowHorizontalScrollSelector?: string;
    ignoreControlSelector?: string;
    ignoreHitTestSelector?: string;
    probeCorners?: boolean;
  }) => {
    violations: InvariantViolation[];
    stats: {
      checkedLanes: number;
      checkedControls: number;
      hitTestedControls: number;
    };
  };
  checkPopover: (selector: string, options?: {
    surface?: string;
    expectedBox?: RectSnapshot;
  }) => {
    box: RectSnapshot | null;
    violations: InvariantViolation[];
    hitTestedControls: number;
  };
  checkViewbarFocusRings: () => {
    checked: number;
    violations: InvariantViolation[];
  };
  checkBodyLayoutPreserved: () => InvariantViolation[];
  checkDecisionSheet: (options: {
    surface: string;
    root: string;
    primary: string;
    scroller?: string;
    ignoreTextSelector?: string;
  }) => {
    violations: InvariantViolation[];
    stats: { textRuns: number; scrolled: boolean };
  };
  checkDetailPanes: () => {
    panes: Array<{
      label: string;
      checkedBoxes: number;
      checkedPairs: number;
      minLeftInset: number;
      minRightInset: number;
      minTopInset: number;
    }>;
    railMarks: number;
    violations: InvariantViolation[];
  };
}

/** Pane edges may only be touched by the bands that own the pane's padding. */
// The pinned action bar is a band of the pane like its head; its controls are still measured.
const DETAIL_PANE_FULL_BLEED = ".factory-drawer-v3__head, .factory-drawer-v3__scroll, .factory-drawer__actionbar";
const DETAIL_PANE_MIN_INSET = 16;
const DETAIL_PANE_MAX_INSET = 32;
const DETAIL_PANE_MIN_TOP_INSET = 10;
const DETAIL_SECTION_MIN_GAP = 8;
const RAIL_ICON_MIN_GAP = 4;

async function waitSettled(): Promise<void> {
  if (document.fonts) {
    await document.fonts.ready;
  }
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

const FAULT_STYLE_ID = "factory-invariants-fault-style";

const FAULT_CSS: Record<Exclude<FactoryFaultInjectionKind, "none">, string> = {
  "viewbar-overflow": ".factory-viewbar { min-width: 1800px !important; }",
  "scope-popover-clips-right": ".factory-scope-menu { left: calc(100vw - 80px) !important; width: 320px !important; }",
  "merge-method-occluded": ".factory-decision-v3__row::after { content: ''; position: fixed; inset: 0; z-index: 9999; pointer-events: auto; }",
  "detail-pane-unpadded": ".factory-drawer-v3__head, .factory-drawer-v3__scroll { padding: 0 !important; gap: 0 !important; }",
  "detail-pane-double-padding": ".factory-drawer { padding-inline: 24px !important; }",
  "rail-mark-gap-collapsed": ".factory-rail-row__branch-mark, .factory-rail-row__num, .factory-rail-row__title-wrap .factory-spec-chip { margin-right: 0 !important; }",
};

if (failedReceipt) {
  const at = Date.now() - 4 * MIN;
  window.sessionStorage.setItem("pwragent.factory.actionReceipts.v1", JSON.stringify([{
    id: "receipt-fixture-2",
    actionKey: "start:thr-local-checksum",
    attempt: 2,
    verb: "Start next step",
    itemTitle: "Stream checksum validation for snapshot uploads",
    itemId: "thread:codex:thr-local-checksum",
    state: "failed",
    failedAt: 1,
    failure: {
      code: "timeout",
      reason: "The owner did not acknowledge the request within 30 seconds.",
      createdNothing: true,
    },
    diagnostics: {
      code: "timeout",
      lines: [
        "09:41:02 request sent to this Mac",
        "09:41:32 no acknowledgement after 30 s",
      ],
    },
    replaces: { attempt: 1, summary: "timed out before the owner answered" },
    requestedAt: at,
    updatedAt: at + 30_000,
  }]));
} else {
  window.sessionStorage.removeItem("pwragent.factory.actionReceipts.v1");
}

const reactRoot = createRoot(document.getElementById("root")!);
let mountGeneration = 0;
function renderFactory() {
  window.localStorage.clear();
  mountGeneration += 1;
  reactRoot.render(<FactoryWindow key={mountGeneration} />);
}

host.factoryInvariants = {
  waitSettled,
  settleScopeOptions: (outcome) => settleScopeOptions(outcome),
  async setTheme(nextTheme) {
    document.documentElement.setAttribute("data-theme", nextTheme);
    await waitSettled();
  },
  async reset(nextTheme) {
    if (nextTheme) {
      document.documentElement.setAttribute("data-theme", nextTheme);
    }
    renderFactory();
    await waitSettled();
  },
  async injectFault(fault) {
    document.getElementById(FAULT_STYLE_ID)?.remove();
    if (fault !== "none") {
      const style = document.createElement("style");
      style.id = FAULT_STYLE_ID;
      style.textContent = FAULT_CSS[fault];
      document.head.appendChild(style);
    }
    await waitSettled();
  },
  checkSurface(options = {}) {
    const surface = options.surface ?? "factory-window";
    const root = (options.rootSelector ? document.querySelector<HTMLElement>(options.rootSelector) : null)
      ?? document.querySelector<HTMLElement>("[data-testid='factory-window']")
      ?? document.body;
    const overflow = checkNoHorizontalOverflow(root, {
      surface,
      allowHorizontalScrollSelector: options.allowHorizontalScrollSelector,
      ignoreControlSelector: options.ignoreControlSelector,
    });
    const hit = checkInteractiveHitTests(root, {
      surface,
      probeCorners: options.probeCorners ?? true,
      ignoreSelector: options.ignoreHitTestSelector,
    });
    return {
      violations: [...overflow.violations, ...hit.violations],
      stats: {
        checkedLanes: overflow.checkedLanes,
        checkedControls: overflow.checkedControls,
        hitTestedControls: hit.checked,
      },
    };
  },
  checkPopover(selector, options = {}) {
    const surface = options.surface ?? selector;
    const popover = document.querySelector<HTMLElement>(selector);
    if (!popover) {
      return {
        box: null,
        violations: [{
          invariant: "popover-viewport-bounds",
          surface,
          target: selector,
          detail: `Expected popover ${selector} to be mounted`,
        }],
        hitTestedControls: 0,
      };
    }
    const boundsViolations = checkPopoverViewportBounds(popover, {
      surface,
      expectedBox: options.expectedBox,
    });
    const overflow = checkNoHorizontalOverflow(popover, { surface });
    const hit = checkInteractiveHitTests(popover, {
      surface,
      clipElement: popover,
      probeCorners: true,
    });
    return {
      box: rectSnapshot(popover.getBoundingClientRect()),
      violations: [...boundsViolations, ...overflow.violations, ...hit.violations],
      hitTestedControls: hit.checked,
    };
  },
  checkViewbarFocusRings() {
    const viewbar = document.querySelector<HTMLElement>(".factory-viewbar");
    if (!viewbar) {
      return {
        checked: 0,
        violations: [{
          invariant: "focus-ring-containment",
          surface: "factory-viewbar",
          target: ".factory-viewbar",
          detail: "Factory viewbar is not mounted",
        }],
      };
    }
    const controls = [...viewbar.querySelectorAll<HTMLElement>("button:not(:disabled)")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const violations: InvariantViolation[] = [];
    for (const control of controls) {
      violations.push(
        ...checkFocusRingContainment(control, viewbar, {
          surface: "factory-viewbar",
          tolerancePx: 1.5,
        }),
      );
    }
    return { checked: controls.length, violations };
  },
  checkBodyLayoutPreserved() {
    return checkLayoutBoxPreserved([
      { surface: "factory-window", selector: ".factory-viewbar", minWidth: 280, minHeight: 32 },
      { surface: "factory-window", selector: ".factory-v3-body", minWidth: 280, minHeight: 160 },
    ]);
  },
  checkDecisionSheet(options) {
    const { surface } = options;
    const root = document.querySelector<HTMLElement>(options.root);
    if (!root) {
      return {
        violations: [{
          invariant: "layout-box-preserved",
          surface,
          target: options.root,
          detail: `Expected ${options.root} to be mounted`,
        }],
        stats: { textRuns: 0, scrolled: false },
      };
    }
    const overflow = checkNoHorizontalOverflow(root, { surface });
    const overlap = checkNoTextOverlap(root, { surface, ignoreSelector: options.ignoreTextSelector });
    const clipping = checkNoUnmarkedTextClipping(root, { surface, ignoreSelector: options.ignoreTextSelector });
    const violations = [
      ...overflow.violations,
      ...overlap.violations,
      ...clipping.violations,
      ...checkPrimaryActionInViewport(root.ownerDocument.querySelector(options.primary), {
        surface: `${surface} (top)`,
        target: options.primary,
      }),
    ];
    // The decision stays in reach after reading the details below it.
    const scroller = options.scroller ? root.ownerDocument.querySelector<HTMLElement>(options.scroller) : null;
    let scrolled = false;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) {
      const before = scroller.scrollTop;
      scroller.scrollTop = scroller.scrollHeight;
      scrolled = true;
      violations.push(...checkPrimaryActionInViewport(root.ownerDocument.querySelector(options.primary), {
        surface: `${surface} (scrolled to end)`,
        target: options.primary,
      }));
      scroller.scrollTop = before;
    }
    return { violations, stats: { textRuns: overlap.checkedRuns, scrolled } };
  },
  checkDetailPanes() {
    const violations: InvariantViolation[] = [];
    const panes = [...document.querySelectorAll<HTMLElement>("[data-testid='factory-window'] .factory-drawer")]
      .filter((pane) => pane.getBoundingClientRect().width > 0)
      .map((pane) => {
        const label = pane.getAttribute("data-testid") ?? pane.getAttribute("aria-label") ?? describeElement(pane);
        const insets = checkPaneContentInsets(pane, {
          surface: label,
          minInset: DETAIL_PANE_MIN_INSET,
          maxInset: DETAIL_PANE_MAX_INSET,
          minTopInset: DETAIL_PANE_MIN_TOP_INSET,
          fullBleedSelector: DETAIL_PANE_FULL_BLEED,
        });
        violations.push(...insets.violations);
        let checkedPairs = 0;
        for (const column of pane.querySelectorAll(".factory-drawer-v3__scroll")) {
          const gaps = checkStackedSectionGaps(column, { surface: label, minGap: DETAIL_SECTION_MIN_GAP });
          violations.push(...gaps.violations);
          checkedPairs += gaps.checkedPairs;
        }
        return {
          label,
          checkedBoxes: insets.checkedBoxes,
          checkedPairs,
          minLeftInset: Number(insets.minLeftInset.toFixed(1)),
          minRightInset: Number(insets.minRightInset.toFixed(1)),
          minTopInset: Number(insets.minTopInset.toFixed(1)),
        };
      });
    let railMarks = 0;
    for (const row of document.querySelectorAll(".factory-rail-row")) {
      const mark = row.querySelector(".factory-rail-row__branch-mark, .factory-rail-row__num, .factory-spec-chip");
      const title = row.querySelector(".factory-rail-row__title");
      if (!mark || !title || mark.getBoundingClientRect().width === 0) continue;
      railMarks += 1;
      violations.push(...checkInlineIconGap(mark, title, {
        surface: "factory-queue-rail",
        minGap: RAIL_ICON_MIN_GAP,
      }).violations);
    }
    return { panes, railMarks, violations };
  },
};

declare global {
  interface Window {
    factoryInvariants?: FactoryInvariantsHandle;
  }
}

renderFactory();
