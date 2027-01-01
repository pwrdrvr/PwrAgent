import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryAutopilotCommand } from "@pwragent/shared/factory-autopilot";
import { BUILTIN_PR_EARLY_WORKFLOW_ID, deriveLocalPrePrPlan, disposeLocalThread, resolveEffectiveProjectWorkflow, type FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import {
  deriveFactoryDryRunPlan,
  deriveFactoryFleetHealthAndProblems,
  deriveFactoryLandingGates,
  deriveFactorySetupProgress,
  deriveFactorySetupReceipt,
  type FactoryActionReceipt as FactoryActionReceiptModel,
  type FactoryHostRef,
  type FactoryItemAttempt,
  type FactoryReadHealth,
} from "@pwragent/shared/factory-guided-setup";
import { BrandLockup } from "../src/renderer/src/features/chrome/BrandLockup";
import { FactoryActionReceipt, FactoryReceiptStack } from "../src/renderer/src/features/factory/FactoryActionReceipt";
import { FactoryAttemptHistory } from "../src/renderer/src/features/factory/FactoryAuthoritySummary";
import { FactoryBacklogView } from "../src/renderer/src/features/factory/FactoryBacklogView";
import { FactoryFleetHealthStrip } from "../src/renderer/src/features/factory/FactoryFleetHealthStrip";
import { FactoryLocalAutopilotPanel } from "../src/renderer/src/features/factory/FactoryPolicyPanel";
import { FactoryLocalDrawer } from "../src/renderer/src/features/factory/FactoryLocalDrawer";
import { failedVerifyFixture } from "../src/renderer/src/test/factory-verify-fixture";
import { ThreadVerifyRecovery } from "../src/renderer/src/features/factory/FactoryVerifyRecovery";
import { FactoryWindow } from "../src/renderer/src/features/factory/FactoryWindow";
import { useModalDialog } from "../src/renderer/src/lib/useModalDialog";
import {
  FactorySetupChecklist,
  FactorySetupCollapsed,
  FactorySetupPill,
  FactorySetupStepPane,
} from "../src/renderer/src/features/factory/FactorySetupGuide";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import {
  FactoryProblemDetail,
  FactoryProblemRow,
  FactoryReadHealthStatus,
  FactoryStaleNotice,
} from "../src/renderer/src/features/factory/FactoryStallRecovery";
import {
  checkFocusRingContainment,
  checkInteractiveHitTests,
  checkNoControlOverlap,
  checkNoHorizontalOverflow,
  checkPopoverViewportBounds,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";
import "../src/renderer/src/features/factory/factory.css";
import "../src/renderer/src/features/factory/factory-guided-setup.css";

const NOW = 1_790_000_000_000;
const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const scene = params.get("scene") ?? "setup-track";
const atlassianFixture = params.get("atlassian") === "1";
if (atlassianFixture) {
  (window as Window & { pwragent?: Partial<DesktopApi> }).pwragent = {
    readFactoryAtlassianScopeOptions: async (site?: string) => site
      ? { projects: [{ key: "ATL", name: "Atlas" }, { key: "OPS", name: "Operations" }] }
      : { sites: [{ id: "c-acme", site: "acme.atlassian.net", name: "Acme" }] },
  };
}
/** The ref Local delivery lands into; a long one checks the delivery strip wraps. */
const localBaseRef = params.get("localBase") ?? "refs/remotes/origin/main";
document.documentElement.setAttribute("data-theme", theme);
document.documentElement.setAttribute("data-platform", "darwin");

const LOCAL_HOST: FactoryHostRef = {
  hostId: "local",
  label: "This Mac",
  local: true,
  online: true,
};

const REMOTE_HOST: FactoryHostRef = {
  hostId: "outpost-lab",
  label: "Lab Outpost",
  local: false,
  online: true,
};

const OFFLINE_REFINERY: FactoryHostRef = {
  hostId: "outpost-mini",
  label: "Mac Mini",
  local: false,
  online: false,
  offlineSince: NOW - 18 * 60_000,
};

const sampleProject: FactoryProjectOption = {
  key: "directory:/Users/alex/acme/atlas",
  label: "atlas",
  path: "/Users/alex/acme/atlas",
  origin: { owner: "acme", repository: "atlas" },
  tracked: true,
};

const remoteProject: FactoryProjectOption = {
  key: "remote:outpost-lab:github.com/acme/atlas-core",
  label: "atlas-core",
  path: "",
  origin: { owner: "acme", repository: "atlas-core" },
  tracked: true,
  remoteOnly: true,
  peers: [{ instanceId: "outpost-lab", instanceLabel: "Lab Outpost", ownerProjectKey: "directory:/srv/atlas-core" }],
};

const federationSummary: FactoryFederationRepositoryPolicySummary = {
  repositoryKey: "github.com/acme/atlas-core",
  hosts: [
    {
      instanceId: "local",
      instanceLabel: "This Mac",
      isLocal: true,
      status: "connected",
      supportsRemotePolicy: true,
      canTogglePolicy: false,
      refineryEligible: false,
      hasCheckout: false,
      effectiveMode: "off",
      localMode: "off",
    },
    {
      instanceId: "outpost-lab",
      instanceLabel: "Lab Outpost",
      isLocal: false,
      status: "connected",
      supportsRemotePolicy: true,
      canTogglePolicy: true,
      refineryEligible: true,
      hasCheckout: true,
      ownerProjectKey: "directory:/srv/atlas-core",
      effectiveMode: "semi_auto",
      localMode: "semi_auto",
      refineryRole: "primary",
      refineryAuthorized: true,
    },
  ],
  assignment: {
    repositoryKey: "github.com/acme/atlas-core",
    mode: "pinned",
    hostInstanceId: "outpost-lab",
    hostLabel: "Lab Outpost",
    epoch: 3,
    updatedAt: NOW - 600_000,
  },
  authority: {
    repositoryKey: "github.com/acme/atlas-core",
    role: "standby",
    authorized: false,
    mode: "pinned",
    activeHostInstanceId: "outpost-lab",
    activeHostLabel: "Lab Outpost",
    epoch: 3,
    reason: "pinned_remote",
    detail: "Pinned to Lab Outpost",
  },
};

function makeDryRunSnapshot(): FactoryDeliveryLoopSnapshot {
  const config = defaultFactoryDeliveryLoopConfig(sampleProject.key, { linearTeamKey: "ATL", now: NOW });
  config.enrolled = true;
  config.mode = "dry_run";
  config.caps.perTick.implement = 2;
  const issues: FactoryDeliveryLoopSnapshot["issues"] = [
    {
      id: "iss-1",
      key: "ATL-412",
      title: "Add streaming checksum validation to archive uploads",
      source: "linear",
      state: "todo",
      externalUrl: "https://linear.example.test/atlas/issue/ATL-412",
      labels: [],
      updatedAt: NOW - 35 * 60_000,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
    {
      id: "iss-2",
      key: "GH-204",
      title: "Fix retry jitter ceiling under slow webhook responses",
      source: "github",
      state: "todo",
      externalUrl: "https://github.com/acme/cargo-atlas/issues/204",
      labels: [],
      updatedAt: NOW - 85 * 60_000,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
    {
      id: "iss-3",
      key: "ATL-419",
      title: "Migrate batch worker metrics to histogram buckets",
      source: "linear",
      state: "todo",
      labels: [],
      updatedAt: NOW - 120 * 60_000,
      blockedBy: [{ id: "iss-1", key: "ATL-412", state: "todo" }],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
  ];
  return {
    projectKey: sampleProject.key,
    linearConnected: true,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: true, atlassian: atlassianFixture },
    liveExecutionAvailable: true,
    config,
    issues,
    lastTick: {
      dryRun: true,
      evaluatedAt: NOW - 90_000,
      controls: { ok: true, issuesRead: issues.length, errors: [] },
      actions: [
        {
          issueId: "iss-1",
          issueKey: "ATL-412",
          state: "todo",
          nextState: "in_progress",
          action: "dispatch_implement",
          label: "Implement",
          dryRunLabel: "Would implement",
          reason: "Oldest ready item",
          deferredByTickCap: false,
          disarmAutoMerge: false,
          nextAttempts: createEmptyDeliveryLoopAttempts(),
          quotedUntrustedComments: [],
          blockedByKeys: [],
        },
        {
          issueId: "iss-2",
          issueKey: "GH-204",
          state: "todo",
          nextState: "in_progress",
          action: "dispatch_implement",
          label: "Implement",
          dryRunLabel: "Would implement",
          reason: "Next ready slot",
          deferredByTickCap: false,
          disarmAutoMerge: false,
          nextAttempts: createEmptyDeliveryLoopAttempts(),
          quotedUntrustedComments: [],
          blockedByKeys: [],
        },
        {
          issueId: "iss-3",
          issueKey: "ATL-419",
          state: "todo",
          nextState: "todo",
          action: "hold",
          label: "Hold",
          dryRunLabel: "Would hold",
          reason: "Blocked by ATL-412",
          deferredByTickCap: false,
          disarmAutoMerge: false,
          nextAttempts: createEmptyDeliveryLoopAttempts(),
          quotedUntrustedComments: [],
          blockedByKeys: ["ATL-412"],
        },
      ],
      tickBudgetUsed: { implement: 2, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
      cycleGroups: [],
    },
  };
}

const intakeOptions = [
  { id: "local", kind: "todo" as const, label: "To-dos", detail: "Deferred to-dos from threads", connected: true, enabled: true },
  { id: "github", kind: "github" as const, label: "GitHub Issues", detail: "acme/atlas", connected: true, enabled: true },
  { id: "github-ci", kind: "github-ci" as const, label: "Red main CI", detail: "Failed runs on main", connected: true, enabled: true },
  { id: "linear", kind: "linear" as const, label: "Linear", detail: "Team ATL", connected: true, enabled: true },
  // Offered only on a machine with an Atlassian Rovo MCP connection.
  ...(atlassianFixture
    ? [{ id: "atlassian", kind: "atlassian" as const, label: "Jira", detail: "ATL", connected: true, enabled: true }]
    : []),
];

// The operator's local-only checkout: no GitHub remote and Linear not connected.
const localIntakeOptions = [
  { id: "local", kind: "todo" as const, label: "To-dos", detail: "Deferred to-dos from threads", connected: true, enabled: true },
  { id: "linear", kind: "linear" as const, label: "Linear", detail: "Not connected", connected: false, enabled: false },
];

const gates = deriveFactoryLandingGates({
  requiredCheckCount: 3,
  managedReviewEnabled: true,
  requiredHumanApprovals: 1,
  policySource: "defaults",
});

const fleetDerived = deriveFactoryFleetHealthAndProblems({
  workers: [
    {
      id: "w-1",
      itemTitle: "Implement streaming checksum validation",
      itemRef: "PR #518",
      step: "Running integration tests",
      host: LOCAL_HOST,
      lastProgressAt: NOW - 90_000,
      subjectItemId: "pr-518",
    },
    {
      id: "w-2",
      itemTitle: "Refactor batch retry jitter policy",
      itemRef: "PR #519",
      step: "Waiting on managed review",
      host: LOCAL_HOST,
      lastProgressAt: NOW - 8 * 60_000,
      subjectItemId: "pr-519",
    },
    {
      id: "w-3",
      itemTitle: "Backfill archive manifest indexes",
      itemRef: "PR #514",
      step: "Rebasing onto main",
      host: REMOTE_HOST,
      lastProgressAt: NOW - 24 * 60_000,
      subjectItemId: "pr-514",
    },
  ],
  refinery: {
    state: "offline",
    host: OFFLINE_REFINERY,
    repoLabel: "acme/atlas",
    epoch: 4,
    note: "Pinned · epoch 4 · merges paused",
  },
  blockedItems: [],
  now: NOW,
});

const failedReceipt: FactoryActionReceiptModel = {
  id: "rcpt-fail-1",
  actionKey: "review:pr-514",
  itemId: "pr-514",
  itemTitle: "PR #514 · Backfill archive manifest indexes",
  verb: "Start managed review",
  ownerLabel: "Lab Outpost",
  state: "failed",
  requestedAt: NOW - 48_000,
  updatedAt: NOW - 12_000,
  attempt: 1,
  failure: {
    code: "timeout",
    reason: "Lab Outpost did not reply within 30s.",
    createdNothing: true,
  },
  diagnostics: {
    code: "timeout",
    lines: [
      "rpc=factory.advance project=acme/atlas pr=514",
      "host=outpost-lab elapsed=30012ms status=ETIMEDOUT",
    ],
  },
};

const retriedReceipt: FactoryActionReceiptModel = {
  ...failedReceipt,
  id: "rcpt-retry-2",
  state: "accepted",
  attempt: 2,
  replaces: { attempt: 1, summary: "timed out after 30s" },
  failure: undefined,
  requestedAt: NOW - 5_000,
  updatedAt: NOW - 2_000,
};

const attemptsFixture: FactoryItemAttempt[] = [
  {
    actionKey: "review:pr-514",
    attempt: 1,
    at: NOW - 48_000,
    state: "failed",
    summary: "Lab Outpost did not reply within 30s.",
    diagnostics: failedReceipt.diagnostics,
  },
  {
    actionKey: "review:pr-514",
    attempt: 2,
    at: NOW - 5_000,
    state: "done",
    summary: "Managed review thread started on Lab Outpost.",
  },
];

function localLandingFixture(): FactoryLocalItem {
  const projectKey = "directory:/Projects/Dormer";
  const headOid = "a41f9e2".padEnd(40, "0");
  const baseOid = "4e9a0c1".padEnd(40, "0");
  const workflow = resolveEffectiveProjectWorkflow(projectKey, { assignments: {}, workflows: [], snippets: [] }, undefined, true);
  const git = { baseTipCommit: baseOid, baseAheadCommitCount: 3, baseBehindCommitCount: 0,
    dirtyFiles: 0, untrackedFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, unpushedCommits: 3, branchAdditions: 94, branchDeletions: 16 };
  const review = { status: "clean" as const, open: 0, rounds: 1, headOid, baseOid, reviewedHeadOid: headOid };
  const run = { threadId: "fixture", backend: "codex" as const, workflowId: workflow.workflowId,
    done: [{ stepId: "verify", headOid, baseOid, at: NOW }], resumedGates: [], updatedAt: NOW };
  const { plan, badges } = deriveLocalPrePrPlan({ headOid, agentRunning: false, git, review }, workflow.steps, run);
  return {
    projectKey, key: "thread:codex:fixture", backend: "codex", threadId: "fixture",
    threadRef: "pwragent://thread/fixture", projectLabel: "Dormer", title: "Snap gutters to the 4 px grid",
    worktreePath: "/Projects/Dormer/.worktrees/grid", branch: "layout-grid", baseBranch: "main", detached: false,
    headOid, agentRunning: false, lastActivityAt: NOW - 240_000, git, review, plan, run, badges,
    workflowId: workflow.workflowId, workflowName: workflow.workflowName, prMode: "local",
    disposition: disposeLocalThread({ plan, headOid, autopilotMode: "semi_auto", agentRunning: false, now: NOW, run }),
  };
}

function GuidedSetupSceneApp() {
  const poolDialog = params.get("poolDialog") === "1";
  const [dialogClosed, setDialogClosed] = useState(false);
  const dialogRef = useModalDialog<HTMLElement>({ open: poolDialog && !dialogClosed, onClose: () => setDialogClosed(true) });
  const [profilePoolSize, setProfilePoolSize] = useState<number>();
  const repoPoolSize = params.get("repoPool") === "1" && profilePoolSize === undefined;
  const [readFailed, setReadFailed] = useState(scene === "read-failure");
  const [retried, setRetried] = useState(scene === "receipt-retried");
  const isRemote = scene === "setup-remote";
  const localDelivery = scene === "setup-local-delivery";
  const authority = scene === "setup-open-pr";
  const localPreview = scene === "setup-local-preview";
  const workflowStep = scene === "setup-workflow";
  const landingDrawer = useRef<HTMLElement>(null);
  const landingTitle = useRef<HTMLHeadingElement>(null);
  const snap = makeDryRunSnapshot();
  const authorityMode = params.get("parity") === "1";
  if (authorityMode && params.get("live") === "1") snap.config.mode = "live";
  if (scene === "backlog-plan" && params.get("blocked") === "1" && snap.lastTick) {
    snap.config.mode = "live";
    snap.lastTick = {
      ...snap.lastTick, dryRun: false, blockedBy: { check: "sync", detail: "Linear read was unauthorized.", fix: "retry_sync" },
    };
  }
  const plan = deriveFactoryDryRunPlan({
    projectKey: sampleProject.key,
    localOnly: localPreview,
    snapshot: snap,
    ownerLabel: isRemote ? REMOTE_HOST.label : LOCAL_HOST.label,
    wipCap: 2,
    attemptsByItemKey: {
      "iss-2": [{
        actionKey: "dispatch:iss-2",
        attempt: 1,
        at: NOW - 3 * 3_600_000,
        state: "failed",
        summary: "Timed out fetching branch",
      }],
    },
    now: NOW,
  });

  const progress = deriveFactorySetupProgress({
    projectKey: sampleProject.key,
    tracked: true,
    firstReadSucceeded: true,
    trackSummary: isRemote ? "acme/atlas-core · Lab Outpost" : "acme/atlas · main",
    workflowConfigured: false,
    enabledIntakeCount: 3,
    autopilotMode: "off",
  });

  const receipt = deriveFactorySetupReceipt({
    projectKey: sampleProject.key,
    repo: isRemote ? "acme/atlas-core" : "acme/atlas",
    status: "ok",
    firstReadAt: NOW - 3_000,
    checkoutPath: isRemote ? "/srv/atlas-core" : "/Users/alex/acme/atlas",
    branch: "main",
    owner: isRemote ? REMOTE_HOST : LOCAL_HOST,
    remote: isRemote,
    policySource: "defaults",
    intake: [
      { id: "github", label: "GitHub Issues", state: "ready", count: 6 },
      { id: "local", label: "To-dos", state: "ready", count: 3 },
      { id: "linear", label: "Linear", state: "missing", reason: "not connected" },
      ...(atlassianFixture ? [{ id: "atlassian", label: "Jira", state: "ready" as const, count: 0 }] : []),
    ],
    openPrs: 0,
    prePrThreads: 0,
    waitingOnYou: 0,
    nextStepId: "workflow",
  });

  const readHealth: FactoryReadHealth = readFailed
    ? {
      sources: [
        {
          id: "inventory:atlas",
          label: "GitHub PRs",
          scopeLabel: "acme/atlas",
          ok: false,
          lastSuccessAt: NOW - 6 * 60_000,
          lastAttemptAt: NOW - 10_000,
          error: "GitHub API returned 502 Bad Gateway",
        },
        {
          id: "local-items",
          label: "Local worktrees",
          scopeLabel: "This Mac",
          ok: true,
          lastSuccessAt: NOW - 10_000,
          lastAttemptAt: NOW - 10_000,
        },
      ],
    }
    : {
      sources: [
        {
          id: "inventory:atlas",
          label: "GitHub PRs",
          scopeLabel: "acme/atlas",
          ok: true,
          lastSuccessAt: NOW - 15_000,
          lastAttemptAt: NOW - 15_000,
        },
      ],
    };

  const activeReceipt = retried ? retriedReceipt : failedReceipt;
  const activeProblem = fleetDerived.problems[0]!;

  if (dialogClosed) return null;
  return (
    <main className="document-window factory-window" aria-label="Factory" data-testid="factory-window"
      ref={dialogRef} role={poolDialog ? "dialog" : undefined} aria-modal={poolDialog || undefined}>
      <header className="activity-titlebar">
        <BrandLockup variant="activity-titlebar" />
        <div className="activity-titlebar__breadcrumb">
          <span className="activity-titlebar__eyebrow">Factory</span>
        </div>
        <div className="activity-titlebar__spacer" />
        <div className="factory-titlebar-status">
          <FactorySetupPill progress={progress} projectName={isRemote ? "atlas-core" : "atlas"} onOpen={() => undefined} />
          <button type="button" className="factory-mode-pill" data-mode="semi_auto">
            <span className="factory-mode-dot" aria-hidden="true" />
            Autopilot · Semi-auto
          </button>
        </div>
      </header>

      <div className="factory-v3-shell">
        <h1 className="factory-sr">Factory guided setup fixture</h1>
        <div className="factory-viewbar" data-testid="factory-viewbar">
          <div className="factory-viewbar__left">
            <button type="button" className="factory-scope-trigger">
              <span className="factory-scope-trigger__label">{isRemote ? "atlas-core" : "atlas"}</span>
            </button>
            {scene === "read-failure" ? (
              <button
                type="button"
                className="button button--ghost factory-btn--sm"
                data-testid="toggle-read-health"
                onClick={() => setReadFailed((v) => !v)}
              >
                Toggle read state
              </button>
            ) : null}
          </div>
          <div className="factory-segmented" role="tablist" aria-label="Factory view">
            <button type="button" role="tab" aria-selected={scene !== "backlog-plan"}>Queue</button>
            <button type="button" role="tab" aria-selected={false}>Board</button>
            <button type="button" role="tab" aria-selected={scene === "backlog-plan"}>Backlog</button>
          </div>
          <div className="factory-viewbar__right">
            <FactoryFleetHealthStrip
              fleet={fleetDerived.fleetHealth}
              defaultOpen={scene === "fleet-popover"}
              onShowInStuck={() => undefined}
            />
            <FactoryReadHealthStatus
              health={readHealth}
              busy={false}
              online
              observedAt={NOW - 15_000}
              onRefreshAll={() => undefined}
            />
          </div>
        </div>

        <div className="factory-v3-body">
          {scene === "backlog-plan" ? (
            <FactoryBacklogView
              scope={sampleProject.key}
              projects={[sampleProject]}
              todos={[]}
              startHostOptions={[]}
              deliveryLoopProject={sampleProject}
              deliveryLoopSnapshot={snap}
              openPrAuthorityForProject={authorityMode ? () => "ask" : undefined}
              attemptsByItem={{
                "iss-2": [{
                  actionKey: "dispatch:iss-2",
                  attempt: 1,
                  at: NOW - 3 * 3_600_000,
                  state: "failed",
                  summary: "Timed out fetching branch",
                }],
              }}
              onOpenThread={() => undefined}
              onDeliveryLoopCommand={async () => ({ ok: true as const, snapshot: snap })}
            />
          ) : scene === "policy-warm-worktrees" || scene === "policy-before-worktrees" || scene === "policy-authority" ? (
            <div style={{ padding: "16px 24px", overflow: "auto", minHeight: 0, maxWidth: 568, width: "100%" }}>
              <FactoryLocalAutopilotPanel
                projects={[sampleProject]}
                selectedProject={sampleProject}
                onSelectProject={() => undefined}
                onUpdateLocalPolicy={() => undefined}
                onOpenBacklog={() => undefined}
                workflowLibrary={authorityMode ? {
                  workflows: [], snippets: [],
                  assignments: { [sampleProject.key]: { workflowId: BUILTIN_PR_EARLY_WORKFLOW_ID, openPrAuthority: "ask" } },
                } : undefined}
                deliveryLoopSnapshot={{
                  ...snap,
                  ...(scene === "policy-warm-worktrees" ? {
                    config: { ...snap.config, worktreePoolSize: profilePoolSize ?? 4 },
                    configSources: { trackers: "profile", redMain: "profile", worktreePoolSize: repoPoolSize ? "repo" : "profile" },
                    worktreePool: {
                      slots: [
                        { path: "/Projects/.worktrees/cargo-atlas/01", state: "idle", bytes: 6_800_000_000 },
                        { path: "/Projects/.worktrees/cargo-atlas/02", state: "leased", bytes: 7_400_000_000 },
                        { path: "/Projects/.worktrees/cargo-atlas/03", state: "resetting", bytes: 3_900_000_000 },
                        { path: "/Projects/.worktrees/cargo-atlas/04", state: "dirty_quarantined", bytes: 940_000_000 },
                      ],
                    },
                  } : {}),
                }}
                onDeliveryLoopCommand={async (command) => {
                  if (command.action === "set_worktree_pool_size") setProfilePoolSize(command.worktreePoolSize);
                  if (params.get("failPool") === "1" && command.action === "purge_worktree_pool") {
                    await new Promise<void>((resolve) => {
                      window.addEventListener("fixture:finish-factory-purge", () => resolve(), { once: true });
                    });
                    return { ok: false as const, error: "Factory owner is unavailable." };
                  }
                  return { ok: true as const };
                }}
              />
            </div>
          ) : scene === "policy-remote" ? (
            <div style={{ padding: "16px 24px", overflow: "auto", minHeight: 0 }}>
              <FactoryLocalAutopilotPanel
                projects={[remoteProject]}
                selectedProject={remoteProject}
                onSelectProject={() => undefined}
                onUpdateLocalPolicy={() => undefined}
                onOpenBacklog={() => undefined}
                federationPolicySummary={federationSummary}
              />
            </div>
          ) : (
            <div className="factory-split">
              <aside className="factory-rail" aria-label="Factory queue">
                <div className="factory-rail__scroll">
                  {scene === "receipt-failed" || scene === "receipt-retried" ? (
                    <FactoryReceiptStack
                      receipts={[activeReceipt]}
                      selectedReceiptId={activeReceipt.id}
                      now={NOW}
                      onSelect={() => undefined}
                      onDismiss={() => undefined}
                      onRetry={() => setRetried(true)}
                    />
                  ) : null}

                  {scene === "local-landing" ? (
                    <FactoryLocalDrawer item={localLandingFixture()} showRepo closable={false} snippets={[]} skills={[]}
                      drawerRef={landingDrawer} titleRef={landingTitle} onClose={() => undefined} onOpenThread={() => undefined}
                      onEditWorkflow={() => undefined} onAdvanceStep={() => undefined} />
                  ) : scene === "fleet-stuck" || scene === "fleet-popover" ? (
                    <>
                      <FactorySetupCollapsed progress={progress} onReview={() => undefined} onDismiss={() => undefined} />
                      <section className="factory-rail-section" aria-label="Stuck">
                        <header className="factory-rail-section__head">
                          <span>Stuck</span>
                          <span className="factory-rail-section__count">{fleetDerived.problems.length}</span>
                        </header>
                        <div className="factory-rail-section__list">
                          {fleetDerived.problems.map((problem, idx) => (
                            <FactoryProblemRow
                              key={problem.key}
                              problem={problem}
                              selected={idx === 0}
                              now={NOW}
                              onSelect={() => undefined}
                            />
                          ))}
                        </div>
                      </section>
                    </>
                  ) : scene === "read-failure" ? (
                    <section className="factory-rail-section" aria-label="Needs you">
                      <header className="factory-rail-section__head">
                        <span>Needs you</span>
                        <span className="factory-rail-section__count">2</span>
                      </header>
                      <FactoryStaleNotice
                        sourceLabel="GitHub PRs"
                        lastSuccessAt={NOW - 6 * 60_000}
                        error="GitHub API returned 502 Bad Gateway"
                        now={NOW}
                        onRetry={() => setReadFailed(false)}
                      />
                      <div className="factory-rail-section__list">
                        <button type="button" className="factory-rail-row" data-stale="true">
                          <span className="factory-rail-row__title">#518 Implement streaming checksum validation</span>
                          <span className="factory-rail-row__stale-age">6m old</span>
                        </button>
                        <button type="button" className="factory-rail-row" data-stale="true">
                          <span className="factory-rail-row__title">#519 Refactor batch retry jitter policy</span>
                          <span className="factory-rail-row__stale-age">6m old</span>
                        </button>
                      </div>
                    </section>
                  ) : (
                    <FactorySetupChecklist
                      progress={progress}
                      projectName={localDelivery ? "Dormer" : isRemote ? "atlas-core" : "atlas"}
                      selectedStep={localDelivery ? "workflow" : "track"}
                      localOnly={localDelivery}
                      remoteOwnerLabel={isRemote ? REMOTE_HOST.label : undefined}
                      onSelectStep={() => undefined}
                    />
                  )}
                </div>
              </aside>

              {/* Same wrapper FactoryWindow renders these panes in. */}
              <section className="factory-drawer" aria-label="Detail pane">
                <div className="factory-drawer-v3__scroll">
                  {scene === "fleet-stuck" || scene === "fleet-popover" ? (
                    <FactoryProblemDetail
                      problem={activeProblem}
                      now={NOW}
                      onAction={() => undefined}
                    />
                  ) : scene === "receipt-failed" || scene === "receipt-retried" ? (
                    <div style={{ display: "grid", gap: "18px" }}>
                      <FactoryActionReceipt
                        receipt={activeReceipt}
                        variant="pane"
                        now={NOW}
                        onRetry={() => setRetried(true)}
                      />
                      <FactoryAttemptHistory attempts={attemptsFixture} />
                    </div>
                  ) : (
                    <FactorySetupStepPane
                      stepId={authority ? "authority" : localPreview ? "dry-run" : localDelivery || workflowStep ? "workflow" : "track"}
                      projectName={localDelivery ? "Dormer" : isRemote ? "atlas-core" : "atlas"}
                      ownerLabel={isRemote ? REMOTE_HOST.label : LOCAL_HOST.label}
                      receipt={receipt}
                      plan={plan}
                      prTiming="early"
                      intakeSources={localDelivery ? localIntakeOptions : intakeOptions}
                      {...(atlassianFixture
                        ? {
                          atlassianScope: { atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ATL" },
                          atlassianScopeFromRepo: true,
                          atlassianPrdScope: { confluenceSpace: "PRD", prdPages: ["327681", "327702"] },
                        }
                        : {})}
                      gates={gates}
                      autopilotMode={authority && !authorityMode ? "semi_auto" : "off"}
                      localOnly={localDelivery}
                      localBaseBranch={localDelivery ? localBaseRef : "main"}
                      worktreePoolSize={localDelivery ? 0 : undefined}
                      verifyPolicy={{ commands: ["pnpm lint", "pnpm test"], uiPaths: [], environment: "ci", environmentName: "PwrAgent" }}
                      verifyCommands={["pnpm lint", "pnpm test"]}
                      openPrAuthority="ask"
                      openPrCeiling="ask"
                      openPrRequest="auto_ready"
                      resolveOpenPrAuthority={(value) => value}
                      loopLive={authority && params.get("live") === "1"}
                      wipCap={2}
                      now={NOW}
                      onAdvanceStep={() => undefined}
                      onSaveWorkflowAndIntake={() => undefined}
                      onEditWorkflow={localDelivery ? () => undefined : undefined}
                      onApprovePlan={() => undefined}
                      onSaveAuthority={() => undefined}
                    />
                  )}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

declare global {
  interface Window {
    returnFromTrackerSettings?: () => void;
    guidedSetupInvariants?: {
      checkGeometry: (surface: string) => InvariantViolation[];
      checkPopover: (selector: string, surface: string) => InvariantViolation[];
      checkFocusRings: (selector: string, surface: string) => InvariantViolation[];
    };
  }
}

window.guidedSetupInvariants = {
  checkGeometry(surface: string) {
    const root = document.querySelector<HTMLElement>('[data-testid="factory-window"]') ?? document.body;
    const overflow = checkNoHorizontalOverflow(root, { surface });
    const hit = checkInteractiveHitTests(root, { surface, clipElement: root });
    const profileOverlap = scene.startsWith("s1-") ? checkNoControlOverlap(root, {
      surface,
      selector: ".factory-rail-track-row > *, .factory-owner-banner > *, .factory-setup-receipt--compact > *",
    }).violations : [];
    return [...overflow.violations, ...hit.violations, ...profileOverlap];
  },
  checkPopover(selector: string, surface: string) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return [];
    const bounds = checkPopoverViewportBounds(el, { surface });
    const overflow = checkNoHorizontalOverflow(el, { surface });
    return [...bounds, ...overflow.violations];
  },
  checkFocusRings(selector: string, surface: string) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return [];
    const controls = [...el.querySelectorAll<HTMLElement>("button:not(:disabled)")].filter((node) => {
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const violations: InvariantViolation[] = [];
    for (const control of controls) {
      violations.push(...checkFocusRingContainment(control, el, { surface, tolerancePx: 1.5 }));
    }
    return violations;
  },
};

function setupProfileOwnerScene() {
  const dormer: FactoryProjectOption = {
    key: "directory:/Projects/Dormer", path: "/Projects/Dormer", label: "Dormer", isGitRepository: true,
  };
  let tracked = scene === "s1-settings-return";
  let held = scene !== "s1-owner-conflict";
  let linearConnected = false;
  window.localStorage.setItem(
    "pwragent.factory.viewPreferences",
    JSON.stringify({ homeView: "queue", scope: "all" }),
  );
  window.returnFromTrackerSettings = () => {
    linearConnected = true;
    window.dispatchEvent(new Event("focus"));
  };
  Reflect.set(window, "pwragent", {
    listFactoryProjects: async () => [{ ...dormer, tracked }],
    openFactoryThread: async () => undefined,
    readFactoryProject: async () => ({
      projectKey: dormer.key,
      authority: { source: "local_owner_git", observedAt: NOW },
      inventory: "observed", truncated: false, pullRequests: [],
    }),
    factoryAutopilot: async (request: FactoryAutopilotCommand) => {
      if (request.action === "take_over_owner" && request.expectedOwnerInstanceId === "studio") held = true;
      if (request.action === "owner_status" || request.action === "take_over_owner") {
        return held ? { held } : { held, holder: { runtimeInstanceId: "studio", deviceName: "Studio Mac" } };
      }
      if (request.action === "set_project_tracking") {
        if (!held) throw new Error("Factory requires the active owner lease.");
        tracked = request.tracked;
        return { tracked };
      }
    },
    factoryDeliveryLoop: async () => ({
      projectKey: dormer.key,
      config: defaultFactoryDeliveryLoopConfig(dormer.key),
      linearConnected,
      availableTrackers: { local: true, linear: linearConnected },
      issues: [], warnings: [],
    }),
  });
}

const profileOwnerScene = scene.startsWith("s1-");
if (profileOwnerScene) setupProfileOwnerScene();
function VerifyScene() {
  const { item, thread } = failedVerifyFixture();
  item.branch = "fix/" + "long-branch-name-".repeat(5);
  let resolved = false;
  const api: DesktopApi = {
    readFactoryLocalItems: async () => resolved ? [] : [item],
    advanceFactoryLocalStep: async () => {
      resolved = true;
      return { ok: true, action: "verifying" };
    },
    listFactoryProjects: async () => [{ key: item.projectKey, label: "Acme", path: "/fixture", tracked: true }],
    readFactoryProject: async () => ({
      repository: { host: "github.com", owner: "acme", name: "app" },
      projectKey: item.projectKey, authority: { source: "local_owner_git", observedAt: NOW },
      inventory: "observed", truncated: false, pullRequests: [],
    }),
    openFactoryThread: async () => {},
  };
  if (scene === "verify-thread") return <main><ThreadVerifyRecovery thread={thread} api={api} active={false} /></main>;
  Reflect.set(window, "pwragent", api);
  return <FactoryWindow />;
}

createRoot(document.getElementById("root")!).render(scene.startsWith("verify-") ? <VerifyScene />
  : profileOwnerScene ? <FactoryWindow /> : <GuidedSetupSceneApp />);
