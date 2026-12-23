import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryBacklogView } from "../FactoryBacklogView";
import { FactoryLocalAutopilotPanel } from "../FactoryPolicyPanel";

afterEach(() => {
  cleanup();
});

const PROJECT: FactoryProjectOption = {
  key: "directory:/repos/pwragent",
  label: "PwrAgnt",
  path: "/repos/pwragent",
  origin: { owner: "pwrdrvr", repository: "PwrAgent" },
};

function makeAutopilotSnapshot(
  overrides: Partial<FactoryAutopilotProjectSnapshot> = {},
): FactoryAutopilotProjectSnapshot {
  return {
    projectKey: PROJECT.key,
    policySource: "local",
    repoPolicyFound: false,
    policyWarnings: [],
    activeRunCount: 0,
    maxConcurrentRuns: 4,
    prImport: "linked",
    dailySpendCapUsd: 60,
    todaySpendUsd: 4.5,
    policy: {
      source: { path: ".pwragent/FACTORY.md", ref: "origin/main", commitOid: "a".repeat(40), found: false },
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
        executionTarget: "any",
        requireOutpostForExternalPrs: true,
      },
      triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
      intake: { label: "factory", redMain: false },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 2, laterRounds: "new_diff", coverage: "exact_head" },
      seats: { byBand: { low: 1, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
    },
    runs: [],
    observeSummary: {
      windowDays: 7,
      rows: [],
      mergedCount: 0,
      revertedCount: 0,
      spendUsd: 0,
      capUsd: 60,
    },
    observeEntries: [],
    observedAt: 1_790_000_000_000,
    ...overrides,
  };
}

function makeLoopSnapshot(
  overrides: Partial<FactoryDeliveryLoopSnapshot> = {},
): FactoryDeliveryLoopSnapshot {
  const baseConfig = defaultFactoryDeliveryLoopConfig(PROJECT.key, { linearTeamKey: "PWR", now: 1_790_000_000_000 });
  return {
    projectKey: PROJECT.key,
    linearConnected: true,
    githubConnected: true,
    liveExecutionAvailable: true,
    config: {
      ...baseConfig,
      enrolled: true,
      mode: "dry_run",
      placement: {
        executionTarget: "any",
        requireOutpostForExternalPrs: true,
      },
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
    placementHosts: [
      {
        instanceId: "mac-local",
        instanceLabel: "Dev Mac",
        isLocal: true,
        status: "connected",
        hasCheckout: true,
        canDispatchThreads: true,
        isOutpost: false,
        effectiveRole: "full",
        isContainedOutpost: false,
        isAlwaysOn: false,
        isInteractive: true,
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
        isOutpost: true,
        effectiveRole: "contained",
        isContainedOutpost: true,
        isAlwaysOn: true,
        isInteractive: false,
        cpuAvailable: true,
        activeLeaseCount: 1,
      },
    ],
    issues: [],
    ...overrides,
  };
}

describe("PWR-301 Factory placement, isolation, leases, and stage WIP caps UI", () => {
  it("renders fail-closed Outpost warning when 0 Contained Outposts are online and locks repo-enforced isolation", () => {
    const onUpdateLocalPolicy = vi.fn();
    const onDeliveryLoopCommand = vi.fn();

    const loopWithoutOutposts = makeLoopSnapshot({
      placementHosts: [
        {
          instanceId: "mac-local",
          instanceLabel: "Dev Mac",
          isLocal: true,
          status: "connected",
          hasCheckout: true,
          canDispatchThreads: true,
          isOutpost: false,
          effectiveRole: "full",
          isContainedOutpost: false,
          isAlwaysOn: false,
          isInteractive: true,
          cpuAvailable: true,
          activeLeaseCount: 0,
        },
      ],
      issues: [
        {
          id: "iss-ext",
          key: "#99",
          title: "External fork PR",
          source: "github",
          state: "todo",
          labels: [],
          updatedAt: Date.now(),
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
          isExternalContributor: true,
          placementBlockedReason: "external_pr_requires_contained_outpost",
        },
      ],
    });

    render(
      <FactoryLocalAutopilotPanel
        projects={[PROJECT]}
        selectedProject={PROJECT}
        snapshot={makeAutopilotSnapshot({
          repoPolicyFound: true,
          policySource: "repo",
          policy: {
            ...makeAutopilotSnapshot().policy,
            repoPlacement: {
              executionTarget: "outpost_contained",
              requireOutpostForExternalPrs: true,
            },
          },
        })}
        deliveryLoopSnapshot={loopWithoutOutposts}
        onSelectProject={vi.fn()}
        onUpdateLocalPolicy={onUpdateLocalPolicy}
        onDeliveryLoopCommand={onDeliveryLoopCommand}
        onOpenBacklog={vi.fn()}
      />,
    );

    expect(screen.getByTestId("factory-placement-isolation-section")).toBeVisible();
    expect(screen.getByTestId("factory-outpost-fail-closed-alert")).toHaveTextContent(/No Contained Outpost online/i);
    expect(screen.getByTestId("factory-outpost-fail-closed-alert")).toHaveTextContent(/1 item is waiting, 1 of them external PRs/i);
    expect(screen.getByTestId("factory-placement-repo-lock")).toHaveTextContent(/can tighten isolation but never loosen it/i);
    expect(screen.getByTestId("factory-require-outpost-external-toggle")).toBeDisabled();
    // StageCapsTable does not double-count reservedReviewSlots into total (2+2+2+1 = 7, not 8).
    expect(screen.getByTestId("factory-stage-caps-section")).toHaveTextContent("7 of 16 slots");

    // Stepping Builders cap updates both profile policy and delivery loop command.
    fireEvent.click(screen.getByRole("button", { name: "Raise Builders cap" }));
    expect(onUpdateLocalPolicy).toHaveBeenCalledWith(
      PROJECT.key,
      expect.objectContaining({
        stageWipCaps: expect.objectContaining({ implement: 3 }),
      }),
    );
    expect(onDeliveryLoopCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "update_caps",
        projectKey: PROJECT.key,
        caps: { stageWip: expect.objectContaining({ implement: 3 }) },
      }),
    );
  });

  it("renders per-stage capacity strip, Contained Outpost host pill, lease indicator, dry-run reclaim disclosure, and per-item Outpost placement select", () => {
    const onDeliveryLoopCommand = vi.fn();
    const now = Date.now();
    const snapshot = makeLoopSnapshot({
      issues: [
        {
          id: "iss-active",
          key: "PWR-301",
          title: "Bounded multi-host placement",
          source: "linear",
          state: "in_progress",
          labels: [],
          updatedAt: now,
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
          liveTask: {
            taskId: "pwragent://thread/t-1?backend=codex&instanceId=outpost-arm-01",
            role: "builder",
            category: "implement",
            startedAt: now - 60_000,
            lastUpdatedAt: now - 5_000,
            status: "running",
            hostLabel: "outpost-arm-01",
            hostInstanceId: "outpost-arm-01",
            isContainedOutpost: true,
            leaseGeneration: 2,
            leaseExpiresAt: now + 4 * 60_000,
          },
          executionLease: {
            generation: 2,
            hostInstanceId: "outpost-arm-01",
            hostLabel: "outpost-arm-01",
            isContainedOutpost: true,
            threadRef: "pwragent://thread/t-1?backend=codex&instanceId=outpost-arm-01",
            role: "builder",
            category: "implement",
            refineryEpoch: 1,
            acquiredAt: now - 60_000,
            lastHeartbeatAt: now - 5_000,
            leaseExpiresAt: now + 4 * 60_000,
          },
        },
        {
          id: "iss-backlog",
          key: "PWR-302",
          title: "Implement feature in backlog",
          source: "linear",
          state: "todo",
          labels: [],
          updatedAt: now,
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
        {
          id: "iss-ext-locked",
          key: "#108",
          title: "3rd-party external fork PR",
          source: "github",
          state: "todo",
          labels: [],
          updatedAt: now,
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
          isExternalContributor: true,
          placementBlockedReason: "external_pr_requires_contained_outpost",
        },
      ],
      lastReclaim: {
        dryRun: true,
        evaluatedAt: now,
        inspected: 1,
        reclaimedCount: 1,
        extendedCount: 0,
        settledPrCount: 0,
        uncertainCount: 0,
        entries: [
          {
            issueId: "iss-stale",
            issueKey: "PWR-288",
            leaseGeneration: 1,
            hostInstanceId: "travel-laptop",
            hostLabel: "travel-laptop",
            threadRef: "pwragent://thread/old?backend=codex&instanceId=travel-laptop",
            disposition: "would_reclaim",
            reason: "Peer disconnected",
            expiredMs: 6 * 60_000,
          },
        ],
      },
    });

    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        localInstanceId="mac-local"
        localMachineLabel="Dev Mac"
        startHostOptions={[]}
        deliveryLoopSnapshot={snapshot}
        deliveryLoopProject={PROJECT}
        onDeliveryLoopCommand={onDeliveryLoopCommand}
        onOpenThread={vi.fn()}
      />,
    );

    const loopCard = screen.getByTestId("factory-delivery-loop");
    expect(within(loopCard).getByText(/1 of 6 running/)).toBeVisible();
    expect(within(loopCard).getByTestId("factory-loop-capacity-strip")).toHaveTextContent(/Builders/);
    expect(within(loopCard).getByTestId("factory-loop-capacity-strip")).toHaveTextContent(/\(1 reserved\)/);
    expect(within(loopCard).getByTestId("factory-loop-capacity-strip")).toHaveTextContent(/2 hosts · 1 Contained/);
    // Reviewers meter renders exactly `cap` (2) slot boxes, never `cap + reserved` (3).
    const reviewerMeter = within(loopCard).getByLabelText(/Reviewers: 0 of 2 busy \(1 reserved, 1 free\)/);
    expect(reviewerMeter.querySelectorAll(".factory-stage-slot")).toHaveLength(2);
    expect(within(loopCard).getByText("Contained")).toBeVisible();
    expect(within(loopCard).getByText(/Lease 4m/)).toBeVisible();

    // Dry-run reclaim disclosure expands cleanly.
    const reclaim = within(loopCard).getByTestId("factory-reclaim-disclosure");
    expect(reclaim).toHaveTextContent(/Would reclaim 1 lease/);
    fireEvent.click(within(reclaim).getByRole("button", { name: "Details" }));
    expect(reclaim).toHaveTextContent(/PWR-288/);

    // Locked external contributor row shows External + Waiting for Contained Outpost + disabled select + Waiting button.
    const lockedSelect = screen.getByRole("combobox", { name: "Run 3rd-party external fork PR on" });
    expect(lockedSelect).toBeDisabled();
    expect(screen.getByText("Waiting for Contained Outpost")).toBeVisible();

    // Per-item placement select for PWR-302 allows choosing "Outpost" and fires `set_item_placement`.
    const itemSelect = screen.getByRole("combobox", { name: "Run Implement feature in backlog on" });
    fireEvent.click(itemSelect);
    fireEvent.click(screen.getByRole("option", { name: /^Outpost$/ }));
    expect(onDeliveryLoopCommand).toHaveBeenCalledWith({
      action: "set_item_placement",
      projectKey: PROJECT.key,
      issueId: "iss-backlog",
      override: { executionTarget: "outpost_contained" },
    });
  });

  it("keeps external-PR toggle editable when FACTORY.md exists without repo placement, and serializes async policy writes before delivery-loop updates", async () => {
    const callOrder: string[] = [];
    let resolvePolicyWrite!: () => void;
    const onUpdateLocalPolicy = vi.fn(() => new Promise<void>((resolve) => {
      callOrder.push("settings:start");
      resolvePolicyWrite = () => {
        callOrder.push("settings:done");
        resolve();
      };
    }));
    const onDeliveryLoopCommand = vi.fn(async () => {
      callOrder.push("deliveryLoop");
    });

    render(
      <FactoryLocalAutopilotPanel
        projects={[PROJECT]}
        selectedProject={PROJECT}
        snapshot={makeAutopilotSnapshot({
          repoPolicyFound: true,
          policySource: "repo",
          // repoPolicyFound is true, but FACTORY.md did NOT declare repoPlacement.
          policy: {
            ...makeAutopilotSnapshot().policy,
            placement: { executionTarget: "any", requireOutpostForExternalPrs: true },
          },
        })}
        deliveryLoopSnapshot={makeLoopSnapshot()}
        onSelectProject={vi.fn()}
        onUpdateLocalPolicy={onUpdateLocalPolicy}
        onDeliveryLoopCommand={onDeliveryLoopCommand}
        onOpenBacklog={vi.fn()}
      />,
    );

    // Must remain enabled (Profile provenance) so operator can turn it off!
    const toggle = screen.getByTestId("factory-require-outpost-external-toggle");
    expect(toggle).not.toBeDisabled();
    expect(screen.queryByTestId("factory-placement-repo-lock")).toBeNull();

    fireEvent.click(toggle);
    // Delivery loop update must wait until config.toml write finishes.
    expect(callOrder).toEqual(["settings:start"]);
    expect(onDeliveryLoopCommand).not.toHaveBeenCalled();

    resolvePolicyWrite();
    await vi.waitFor(() => {
      expect(onDeliveryLoopCommand).toHaveBeenCalledWith({
        action: "set_placement_policy",
        projectKey: PROJECT.key,
        placement: expect.objectContaining({ requireOutpostForExternalPrs: false }),
      });
    });
    expect(callOrder).toEqual(["settings:start", "settings:done", "deliveryLoop"]);
  });

  it("keeps the external-work rule on while several machines share the project", () => {
    const onUpdateLocalPolicy = vi.fn();
    const base = makeAutopilotSnapshot().policy;
    render(
      <FactoryLocalAutopilotPanel
        projects={[PROJECT]}
        selectedProject={PROJECT}
        snapshot={makeAutopilotSnapshot({
          policy: {
            ...base,
            sharedProjectIsolation: true,
            placement: { executionTarget: "any", requireOutpostForExternalPrs: true },
            repoPlacement: { requireOutpostForExternalPrs: true },
          },
        })}
        deliveryLoopSnapshot={makeLoopSnapshot()}
        onSelectProject={vi.fn()}
        onUpdateLocalPolicy={onUpdateLocalPolicy}
        onOpenBacklog={vi.fn()}
      />,
    );

    const toggle = screen.getByTestId("factory-require-outpost-external-toggle");
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    expect(onUpdateLocalPolicy).not.toHaveBeenCalled();
    // The reason is the shared project, not a repository file that may not exist.
    const note = screen.getByTestId("factory-placement-repo-lock");
    expect(note).toHaveTextContent("Always on while several machines share this project.");
    expect(note).not.toHaveTextContent("FACTORY.md");
  });

  it("scopes per-row placement lock, override target, and card capacity to each row's own project under All tracked", () => {
    const onDeliveryLoopCommand = vi.fn();
    const secondProject: FactoryProjectOption = {
      key: "directory:/repos/docs",
      label: "Docs",
      path: "/repos/docs",
      origin: { owner: "pwrdrvr", repository: "docs.pwragent.ai" },
    };
    const primaryBase = makeLoopSnapshot();
    const primarySnap = makeLoopSnapshot({
      config: {
        ...primaryBase.config,
        placement: {
          executionTarget: "any",
          requireOutpostForExternalPrs: false,
        },
      },
      issues: [
        {
          id: "iss-primary",
          key: "PWR-401",
          title: "Primary repo task",
          state: "todo",
          source: "linear",
          labels: [],
          updatedAt: 1_790_000_000_000,
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ],
    });
    const secondConfig = defaultFactoryDeliveryLoopConfig(secondProject.key, { now: 1_790_000_000_000 });
    const secondSnap = makeLoopSnapshot({
      projectKey: secondProject.key,
      config: {
        ...secondConfig,
        enrolled: true,
        mode: "dry_run",
        placement: {
          executionTarget: "local",
          requireOutpostForExternalPrs: true,
        },
        caps: {
          ...secondConfig.caps,
          stageWip: {
            implement: 1,
            fix: 1,
            review: 1,
            preflight: 1,
            reservedReviewSlots: 0,
            maxTotalConcurrent: 4,
          },
        },
      },
      placementHosts: [primaryBase.placementHosts![0]!],
      issues: [
        {
          id: "iss-docs-ext",
          key: "#88",
          title: "External docs contribution",
          state: "todo",
          source: "github",
          labels: [],
          updatedAt: 1_790_000_000_000,
          blockedBy: [],
          preflightStatus: "posted",
          isExternalContributor: true,
          attempts: createEmptyDeliveryLoopAttempts(),
        },
        {
          id: "iss-docs-normal",
          key: "#89",
          title: "Update docs landing page",
          state: "todo",
          source: "github",
          authorAssociation: "MEMBER",
          labels: [],
          updatedAt: 1_790_000_000_000,
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ],
    });

    render(
      <FactoryBacklogView
        scope="all"
        projects={[PROJECT, secondProject]}
        todos={[]}
        localInstanceId="mac-local"
        localMachineLabel="Dev Mac"
        startHostOptions={[]}
        deliveryLoopSnapshot={primarySnap}
        deliveryLoopSnapshots={[primarySnap, secondSnap]}
        deliveryLoopProject={PROJECT}
        onDeliveryLoopCommand={onDeliveryLoopCommand}
        onOpenThread={vi.fn()}
      />,
    );

    // External docs issue must be locked using Docs's own policy & hosts (0 Contained Outposts),
    // not PwrAgnt's policy (requireOutpostForExternalPrs: false + 1 Contained Outpost).
    const extSelect = screen.getByRole("combobox", { name: "Run External docs contribution on" });
    expect(extSelect).toBeDisabled();
    expect(screen.getByText("Waiting for Contained Outpost")).toBeVisible();

    // Changing placement on a Docs backlog item must send projectKey = Docs, not PwrAgnt.
    const docsSelect = screen.getByRole("combobox", { name: "Run Update docs landing page on" });
    fireEvent.click(docsSelect);
    fireEvent.click(screen.getByRole("option", { name: /^Outpost$/ }));
    expect(onDeliveryLoopCommand).toHaveBeenCalledWith({
      action: "set_item_placement",
      projectKey: secondProject.key,
      issueId: "iss-docs-normal",
      override: { executionTarget: "outpost_contained" },
    });

    // Switching the Delivery loop card selector to Docs updates the card-level capacity strip.
    const loopCard = screen.getByTestId("factory-delivery-loop");
    expect(within(loopCard).getByTestId("factory-loop-capacity-strip")).toHaveTextContent(/2 hosts · 1 Contained/);
    const projectSelect = within(loopCard).getByRole("combobox", { name: "Delivery loop project" });
    fireEvent.click(projectSelect);
    fireEvent.click(screen.getByRole("option", { name: "Docs" }));
    expect(within(loopCard).getByTestId("factory-loop-capacity-strip")).toHaveTextContent(/1 host/);
    expect(within(loopCard).getByText(/0 of 4 running/)).toBeVisible();
  });
});

describe("Autopilot drawer repository policy warnings", () => {
  const PARSE_FAILURE = "Could not parse .pwragent/FACTORY.md (bad indentation); falling back to observe defaults.";
  const BAD_SPEND = "autopilot.daily_spend_usd must be a non-negative number; using default.";

  // The drawer is the only Autopilot surface, so it must show every warning the
  // policy read produced. A rejected repo file otherwise reads as an override
  // in force while Factory quietly runs on observe defaults.
  it.each([
    { name: "no warnings", repoPolicyFound: false, warnings: [] as string[] },
    { name: "an unparseable repo file", repoPolicyFound: true, warnings: [PARSE_FAILURE] },
    { name: "two field warnings", repoPolicyFound: true, warnings: [BAD_SPEND, "placement.execution_target must be \"any\", \"local\", \"peer\", or \"outpost_contained\"."] },
    { name: "a workflow document warning", repoPolicyFound: false, warnings: [".pwragent/workflows/release.md exceeds 128 KiB; skipping workflow document."] },
  ])("shows exactly the policy read's warnings ($name)", ({ repoPolicyFound, warnings }) => {
    render(
      <FactoryLocalAutopilotPanel
        projects={[PROJECT]}
        selectedProject={PROJECT}
        snapshot={makeAutopilotSnapshot({
          repoPolicyFound,
          policySource: repoPolicyFound ? "repo" : "local",
          policyWarnings: warnings,
        })}
        onSelectProject={() => {}}
        onUpdateLocalPolicy={() => {}}
        onOpenBacklog={() => {}}
      />,
    );

    const group = screen.queryByRole("group", { name: "Repository policy warnings" });
    if (warnings.length === 0) {
      expect(group).toBeNull();
      return;
    }
    expect(group).not.toBeNull();
    const items = within(group!).getAllByRole("listitem").map((item) => item.textContent);
    expect(items).toEqual(warnings);
  });

  describe("held items", () => {
    type Issue = FactoryDeliveryLoopSnapshot["issues"][number];
    const OWNER = "pwr_00000000-0000-4000-8000-000000000005";
    const held = (more: Partial<Issue>): Issue => ({
      id: "iss-1", key: "#7", title: "Fix the queue", source: "github", state: "todo", labels: [],
      updatedAt: Date.now(), blockedBy: [], preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(), ...more,
    });
    const renderHeld = (issue: Issue, more: Partial<FactoryDeliveryLoopSnapshot> = {}) => {
      const onDeliveryLoopCommand = vi.fn();
      const snapshot = makeLoopSnapshot({ issues: [issue], ...more });
      render(
        <FactoryBacklogView
          scope={PROJECT.key}
          projects={[PROJECT]}
          todos={[]}
          localInstanceId="mac-local"
          localMachineLabel="Dev Mac"
          startHostOptions={[]}
          deliveryLoopSnapshot={snapshot}
          deliveryLoopProject={PROJECT}
          onDeliveryLoopCommand={onDeliveryLoopCommand}
          onOpenThread={vi.fn()}
        />,
      );
      return onDeliveryLoopCommand;
    };

    it("takes an item over only after a confirmation, and keeps the item's own target", () => {
      const onCommand = renderHeld(held({
        placementBlockedReason: "owning_host_unavailable",
        owningThreadId: `pwragent://thread/t-1?backend=codex&instanceId=${OWNER}`,
        placementOverride: { executionTarget: "local" },
      }));
      fireEvent.click(screen.getByRole("button", { name: `Take over from ${OWNER}: Fix the queue` }));
      expect(onCommand).not.toHaveBeenCalled();
      expect(screen.getByRole("group", { name: "Take Fix the queue over" })).toHaveTextContent("both could push");
      fireEvent.click(screen.getByRole("button", { name: "Take over" }));
      expect(onCommand).toHaveBeenCalledWith({
        action: "set_item_placement", projectKey: PROJECT.key, issueId: "iss-1",
        override: { executionTarget: "local", takeoverFromInstanceId: OWNER },
      });
    });

    it("offers to run anyway only when a machine's own preference holds the item", () => {
      const host = makeLoopSnapshot().placementHosts![0]!;
      const declining = (overridable: boolean) => ({
        placementHosts: [{
          ...host,
          availability: {
            state: "draining" as const, reason: "on_battery" as const, detail: "Running on battery.",
            avoid: false, overridable,
          },
        }],
      });
      const issue = held({ placementBlockedReason: "hosts_not_accepting_work" });
      renderHeld(issue, declining(false));
      expect(screen.queryByRole("button", { name: "Run anyway: Fix the queue" })).toBeNull();
      cleanup();
      const onCommand = renderHeld(issue, declining(true));
      fireEvent.click(screen.getByRole("button", { name: "Run anyway: Fix the queue" }));
      expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({
        override: { executionTarget: "any", ignoreSoftAvailability: true },
      }));
    });

    it("offers no way around an isolation hold", () => {
      renderHeld(held({
        isExternalContributor: true, placementBlockedReason: "external_pr_requires_contained_outpost",
      }));
      expect(screen.queryByRole("button", { name: /^Take over|anyway/ })).toBeNull();
    });
  });
});
