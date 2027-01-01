import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryPlacementHostSummary } from "@pwragent/shared/factory-placement";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryBacklogView } from "../src/renderer/src/features/factory/FactoryBacklogView";
import { FactoryLocalAutopilotPanel } from "../src/renderer/src/features/factory/FactoryPolicyPanel";
import {
  checkFocusRingContainment,
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  checkPopoverViewportBounds,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";
import "../src/renderer/src/features/factory/factory.css";
// FactoryWindow loads this sheet in the app; the Backlog's Who acts summary needs it.
import "../src/renderer/src/features/factory/factory-guided-setup.css";

declare global {
  interface Window {
    __factoryPlacementAudit?: {
      checkSurface: (surfaceName: string) => {
        violations: InvariantViolation[];
        checkedLanes: number;
        checkedControls: number;
        hitTestedControls: number;
      };
      checkFocusRings: (surfaceName: string, selectors: string[]) => InvariantViolation[];
      checkPopover: (selector: string, surfaceName: string) => InvariantViolation[];
    };
  }
}

window.__factoryPlacementAudit = {
  checkSurface(surfaceName: string) {
    const root = document.querySelector<HTMLElement>("main") ?? document.body;
    const overflow = checkNoHorizontalOverflow(root, { surface: surfaceName });
    const hits = checkInteractiveHitTests(root, { surface: surfaceName, probeCorners: true });
    return {
      violations: [...overflow.violations, ...hits.violations],
      checkedLanes: overflow.checkedLanes,
      checkedControls: overflow.checkedControls,
      hitTestedControls: hits.checked,
    };
  },
  checkFocusRings(surfaceName: string, selectors: string[]) {
    const root = document.querySelector<HTMLElement>("main") ?? document.body;
    const violations: InvariantViolation[] = [];
    for (const selector of selectors) {
      const target = document.querySelector<HTMLElement>(selector);
      if (!target) continue;
      violations.push(...checkFocusRingContainment(target, root, { surface: surfaceName }));
    }
    return violations;
  },
  checkPopover(selector: string, surfaceName: string) {
    const popover = document.querySelector<HTMLElement>(selector);
    if (!popover) {
      return [{
        invariant: "popover-viewport-bounds",
        surface: surfaceName,
        target: selector,
        detail: `Expected popover ${selector} to be mounted`,
      }];
    }
    return [
      ...checkPopoverViewportBounds(popover, { surface: surfaceName }),
      ...checkNoHorizontalOverflow(popover, { surface: surfaceName }).violations,
      ...checkInteractiveHitTests(popover, { surface: surfaceName, clipElement: popover, probeCorners: true }).violations,
    ];
  },
};

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const surface = params.get("surface") === "policy" ? "policy" : "backlog";
const variant = params.get("variant") === "fail-closed" ? "fail-closed" : "healthy";
// The busiest Backlog the aside can hold: Linear, GitHub and Jira watched with a
// PRD scope, plus threads managed outside Factory.
const crowded = params.get("crowded") === "1";

document.documentElement.dataset.theme = theme;
document.documentElement.dataset.themePreset = "tangerine";
document.body.style.margin = "0";
document.body.style.background = "var(--bg-app)";
document.body.style.color = "var(--text-primary)";

const NOW = Date.now();

const PROJECT: FactoryProjectOption = {
  key: "directory:/repos/acme-api",
  label: "acme-api",
  path: "/repos/acme-api",
  origin: { owner: "acme-labs", repository: "acme-api" },
  repositoryKey: "github.com/acme-labs/acme-api",
};

function buildSnapshots() {
  const baseConfig = defaultFactoryDeliveryLoopConfig(PROJECT.key, {
    linearTeamKey: "ACM",
    now: NOW,
  });

  const hosts: FactoryPlacementHostSummary[] = variant === "fail-closed"
    ? [
      {
        instanceId: "mac-studio-local",
        instanceLabel: "Studio Mac",
        isLocal: true,
        status: "connected",
        hasCheckout: true,
        canDispatchThreads: true,
        isAlwaysOn: false,
        isOutpost: false,
        effectiveRole: "full",
        isContainedOutpost: false,
        cpuAvailable: true,
        activeLeaseCount: 0,
      },
      {
        instanceId: "outpost-arm-01",
        instanceLabel: "outpost-arm-01",
        isLocal: false,
        status: "disconnected",
        hasCheckout: true,
        canDispatchThreads: true,
        isAlwaysOn: true,
        isOutpost: true,
        effectiveRole: "contained",
        isContainedOutpost: true,
        cpuAvailable: false,
        activeLeaseCount: 0,
      },
    ]
    : [
      {
        instanceId: "mac-studio-local",
        instanceLabel: "Studio Mac",
        isLocal: true,
        status: "connected",
        hasCheckout: true,
        canDispatchThreads: true,
        isAlwaysOn: false,
        isOutpost: false,
        effectiveRole: "full",
        isContainedOutpost: false,
        cpuAvailable: true,
        activeLeaseCount: 0,
      },
      {
        instanceId: "outpost-arm-01",
        instanceLabel: "outpost-arm-01",
        isLocal: false,
        status: "connected",
        hasCheckout: true,
        canDispatchThreads: true,
        isAlwaysOn: true,
        isOutpost: true,
        effectiveRole: "contained",
        isContainedOutpost: true,
        cpuAvailable: true,
        activeLeaseCount: 1,
      },
      {
        instanceId: "outpost-x86-02",
        instanceLabel: "outpost-x86-02",
        isLocal: false,
        status: "connected",
        hasCheckout: true,
        canDispatchThreads: true,
        isAlwaysOn: true,
        isOutpost: true,
        effectiveRole: "contained",
        isContainedOutpost: true,
        cpuAvailable: true,
        activeLeaseCount: 1,
      },
    ];

  const autopilotSnapshot: FactoryAutopilotProjectSnapshot = {
    projectKey: PROJECT.key,
    repository: "acme-labs/acme-api",
    policySource: variant === "fail-closed" ? "repo" : "local",
    repoPolicyFound: variant === "fail-closed",
    policyWarnings: variant === "fail-closed"
      ? ["FACTORY.md requested 6 Builders; clamped to profile ceiling 4."]
      : [],
    activeRunCount: 2,
    maxConcurrentRuns: 4,
    prImport: "linked",
    dailySpendCapUsd: 60,
    todaySpendUsd: 11.4,
    policy: {
      source: {
        path: ".pwragent/FACTORY.md",
        ref: params.has("verify") ? "refs/remotes/origin/trunk" : "origin/main",
        commitOid: "a".repeat(40),
        found: variant === "fail-closed",
      },
      autopilot: {
        mode: "semi_auto",
        dailySpendUsd: 60,
        maxConcurrentRuns: 4,
        maxConcurrentByState: {
          implement: 2,
          fix: 2,
          review: 2,
          preflight: 1,
          reservedReviewSlots: 1,
          maxTotalConcurrent: 6,
        },
      },
      placement: {
        executionTarget: variant === "fail-closed" ? "outpost_contained" : "any",
        requireOutpostForExternalPrs: true,
      },
      ...(variant === "fail-closed"
        ? {
          repoPlacement: {
            executionTarget: "outpost_contained" as const,
            requireOutpostForExternalPrs: true,
          },
        }
        : {}),
      triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
      intake: { label: "factory", redMain: false },
      verify: {
        commands: ["pnpm test"], uiPaths: [], availableEnvironments: ["ci", "linux"],
        ...(params.get("verify") === "ready" ? { hasVerifyBlock: true, environment: "ci", environmentName: "PwrAgent" } : {}),
        ...(params.get("verify") === "missing" ? {
          hasVerifyBlock: true, environment: "stale-" + "x".repeat(120), environmentError: "missing" as const,
        } : {}),
      },
      review: { maxRounds: 2, laterRounds: "new_diff", coverage: "exact_head" },
      seats: { byBand: { low: 1, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
    },
    runs: [],
    observeSummary: {
      windowDays: 7,
      rows: [],
      mergedCount: 5,
      revertedCount: 0,
      spendUsd: 11.4,
      capUsd: 60,
    },
    observeEntries: [],
    observedAt: NOW,
  };

  const loopSnapshot: FactoryDeliveryLoopSnapshot = {
    projectKey: PROJECT.key,
    linearConnected: true,
    githubConnected: true,
    liveExecutionAvailable: true,
    config: {
      ...baseConfig,
      enrolled: true,
      mode: "live",
      ...(crowded ? {
        enabledTrackers: ["local", "github", "linear", "atlassian"] satisfies FactoryTrackerKind[],
        atlassianSite: "acme.atlassian.net",
        atlassianProjectKey: "ACME",
      } : {}),
      placement: {
        executionTarget: variant === "fail-closed" ? "outpost_contained" : "any",
        requireOutpostForExternalPrs: true,
      },
      ...(variant === "fail-closed"
        ? {
          repoPlacement: {
            executionTarget: "outpost_contained" as const,
            requireOutpostForExternalPrs: true,
          },
        }
        : {}),
      caps: {
        ...baseConfig.caps,
        stageWip: {
          implement: 2,
          fix: 2,
          review: 2,
          preflight: 1,
          reservedReviewSlots: 1,
          maxTotalConcurrent: 6,
        },
      },
    },
    issues: [
      {
        id: "iss-1",
        key: "ACM-401",
        title: "Add streaming rate-limit telemetry to gateway middleware",
        source: "linear",
        state: "in_progress",
        labels: ["factory"],
        updatedAt: NOW - 30_000,
        blockedBy: [],
        preflightStatus: "posted",
        attempts: createEmptyDeliveryLoopAttempts(),
        liveTask: {
          taskId: "pwragent://thread/t-1?backend=codex&instanceId=outpost-arm-01",
          role: "builder",
          category: "implement",
          startedAt: NOW - 120_000,
          lastUpdatedAt: NOW - 5_000,
          status: "running",
          hostLabel: "outpost-arm-01",
          hostInstanceId: "outpost-arm-01",
          isContainedOutpost: true,
          leaseGeneration: 3,
          leaseExpiresAt: NOW + 4 * 60_000,
        },
        executionLease: {
          generation: 3,
          hostInstanceId: "outpost-arm-01",
          hostLabel: "outpost-arm-01",
          isContainedOutpost: true,
          threadRef: "pwragent://thread/t-1?backend=codex&instanceId=outpost-arm-01",
          role: "builder",
          category: "implement",
          refineryEpoch: 2,
          acquiredAt: NOW - 120_000,
          lastHeartbeatAt: NOW - 5_000,
          leaseExpiresAt: NOW + 4 * 60_000,
        },
      },
      {
        id: "iss-2",
        key: "ACM-402",
        title: "Verify retry backoff headers on HTTP 429 responses",
        source: "linear",
        state: "ready_for_owner_review",
        labels: ["factory"],
        updatedAt: NOW - 45_000,
        blockedBy: [],
        preflightStatus: "posted",
        attempts: createEmptyDeliveryLoopAttempts(),
        liveTask: {
          taskId: "pwragent://thread/t-2?backend=claude&instanceId=outpost-x86-02",
          role: "reviewer",
          category: "reviewer_boot",
          startedAt: NOW - 90_000,
          lastUpdatedAt: NOW - 8_000,
          status: "running",
          hostLabel: "outpost-x86-02",
          hostInstanceId: "outpost-x86-02",
          isContainedOutpost: true,
          leaseGeneration: 1,
          leaseExpiresAt: NOW + 3 * 60_000,
        },
        executionLease: {
          generation: 1,
          hostInstanceId: "outpost-x86-02",
          hostLabel: "outpost-x86-02",
          isContainedOutpost: true,
          threadRef: "pwragent://thread/t-2?backend=claude&instanceId=outpost-x86-02",
          role: "reviewer",
          category: "reviewer_boot",
          refineryEpoch: 2,
          acquiredAt: NOW - 90_000,
          lastHeartbeatAt: NOW - 8_000,
          leaseExpiresAt: NOW + 3 * 60_000,
        },
      },
      {
        id: "iss-3",
        key: "#214",
        title: "External contributor PR: support custom TLS root bundle",
        source: "github",
        state: "todo",
        labels: ["community"],
        updatedAt: NOW - 10_000,
        blockedBy: [],
        preflightStatus: "posted",
        attempts: createEmptyDeliveryLoopAttempts(),
        isExternalContributor: true,
        placementBlockedReason: "external_pr_requires_contained_outpost",
      },
      {
        id: "iss-4",
        key: "ACM-405",
        title: "Migrate session cleanup job to bounded batch delete",
        source: "linear",
        state: "todo",
        labels: ["factory"],
        updatedAt: NOW - 20_000,
        blockedBy: [],
        preflightStatus: "posted",
        attempts: createEmptyDeliveryLoopAttempts(),
        placementOverride: { executionTarget: "outpost_contained" },
      },
      ...(crowded ? [{
        id: "iss-9",
        key: "ACM-409",
        title: "Rotate the gateway TLS root bundle",
        source: "linear" as const,
        state: "todo" as const,
        labels: ["factory"],
        updatedAt: NOW - 25_000,
        blockedBy: [],
        preflightStatus: "posted" as const,
        attempts: createEmptyDeliveryLoopAttempts(),
      }] : []),
    ],
    ...(crowded ? {
      atlassianConnected: true,
      availableTrackers: { local: true, github: true, linear: true, atlassian: true },
      linearIssueCounts: { todo: 2, otherStatuses: [{ name: "Backlog", count: 6 }], truncated: false },
      atlassianIssueCounts: { todo: 0, otherStatuses: [{ name: "Backlog", count: 4 }], truncated: false },
      atlassianPrdScope: { confluenceSpace: "PRD", prdPages: ["327681", "327702"] },
      externalThreads: [{
        title: "Coordinate the gateway TLS rollout",
        threadRef: "pwragent://thread/tls-rollout?backend=codex",
        hostLabel: "Build Mac",
        status: "active" as const,
        issueKeys: ["ACM-409"],
        adoptableIssueKeys: ["ACM-409"],
      }, {
        title: "Audit release notes",
        threadRef: "pwragent://thread/release-notes?backend=claude",
        hostLabel: "Build Mac",
        status: "idle" as const,
        issueKeys: [],
        adoptableIssueKeys: [],
      }],
      dispatchHoldsByIssueId: {
        "iss-9": {
          kind: "external_thread" as const,
          reason: "Active in thread Coordinate the gateway TLS rollout (managed outside Factory)",
          threadRef: "pwragent://thread/tls-rollout?backend=codex",
        },
      },
    } : {}),
    placementHosts: hosts,
    lastReclaim: {
      dryRun: true,
      evaluatedAt: NOW - 5_000,
      inspected: 2,
      reclaimedCount: 1,
      extendedCount: 1,
      settledPrCount: 0,
      uncertainCount: 0,
      entries: [
        {
          issueId: "iss-stale",
          issueKey: "ACM-392",
          leaseGeneration: 2,
          hostInstanceId: "travel-macbook",
          hostLabel: "travel-macbook",
          threadRef: "pwragent://thread/t-old?backend=codex&instanceId=travel-macbook",
          disposition: "would_reclaim",
          reason: "Peer disconnected and active turn not found",
          expiredMs: 7 * 60_000,
        },
      ],
    },
  };

  return { autopilotSnapshot, loopSnapshot };
}

function FixtureApp() {
  const { autopilotSnapshot, loopSnapshot } = buildSnapshots();
  const [snapshot, setSnapshot] = useState(loopSnapshot);

  if (surface === "policy") {
    return (
      <main
        style={{
          maxWidth: 520,
          width: "100%",
          boxSizing: "border-box",
          margin: "0 auto",
          padding: 20,
          background: "var(--bg-panel-elevated)",
          minHeight: "100vh",
        }}
      >
        <FactoryLocalAutopilotPanel
          projects={[PROJECT]}
          selectedProject={PROJECT}
          snapshot={autopilotSnapshot}
          deliveryLoopSnapshot={snapshot}
          onSelectProject={() => undefined}
          onUpdateLocalPolicy={() => undefined}
          onDeliveryLoopCommand={() => undefined}
          onOpenBacklog={() => undefined}
        />
      </main>
    );
  }

  return (
    <main style={{ maxWidth: 1120, width: "100%", boxSizing: "border-box", margin: "0 auto", padding: 20 }}>
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        localInstanceId="mac-studio-local"
        localMachineLabel="Studio Mac"
        startHostOptions={[]}
        deliveryLoopSnapshot={snapshot}
        deliveryLoopProject={PROJECT}
        onDeliveryLoopCommand={async (cmd) => {
          if (cmd.action === "set_item_placement" && cmd.issueId) {
            setSnapshot((prev) => ({
              ...prev,
              issues: prev.issues.map((item) => (
                item.id === cmd.issueId
                  ? { ...item, placementOverride: cmd.override ?? undefined }
                  : item
              )),
            }));
          }
        }}
        onOpenThread={() => undefined}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<FixtureApp />);
