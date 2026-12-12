import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import {
  deriveFactoryAuthoritySummary,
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
import { FactoryActionReceipt, FactoryReceiptStack } from "../FactoryActionReceipt";
import { FactoryAttemptHistory, FactoryAuthoritySummary, FactoryGateSummary } from "../FactoryAuthoritySummary";
import { FactoryDryRunPlan, FactoryGoLiveConfirm } from "../FactoryDryRunPlan";
import { FactoryFleetHealthStrip } from "../FactoryFleetHealthStrip";
import {
  FactorySetupChecklist,
  FactorySetupCollapsed,
  FactorySetupPill,
  FactorySetupStepPane,
  FactoryWatchingSummary,
} from "../FactorySetupGuide";
import {
  FactoryProblemDetail,
  FactoryReadHealthStatus,
  FactoryStaleNotice,
} from "../FactoryStallRecovery";
import {
  readFactoryItemAttempts,
  readFactorySetupLocalState,
  readSessionActionReceipts,
  writeFactoryItemAttempts,
  writeFactorySetupLocalState,
  writeSessionActionReceipts,
} from "../factory-guided-setup-storage";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
  checkPopoverDismissalContract,
} from "../../../test/ui-interaction-invariants";
import { tabEscapes } from "../../../test/tab-walk";

const NOW = 1_790_000_000_000;

const LOCAL_HOST: FactoryHostRef = {
  hostId: "local",
  label: "This Mac",
  local: true,
  online: true,
};

const REMOTE_HOST: FactoryHostRef = {
  hostId: "peer-lab",
  label: "Lab Outpost",
  local: false,
  online: true,
};

function makeDryRunSnapshot(projectKey = "directory:/repo/pwragent"): FactoryDeliveryLoopSnapshot {
  const config = defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "PWR", now: NOW });
  config.enrolled = true;
  config.mode = "dry_run";
  config.caps.perTick.implement = 2;
  const issues: FactoryDeliveryLoopSnapshot["issues"] = [
    {
      id: "iss-1",
      key: "PWR-301",
      title: "Add guided Factory setup checklist",
      source: "linear",
      state: "todo",
      labels: [],
      updatedAt: NOW - 60_000,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
    {
      id: "iss-2",
      key: "GH-108",
      title: "Surface fleet health strip in toolbar",
      source: "github",
      state: "todo",
      labels: [],
      updatedAt: NOW - 120_000,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
    {
      id: "iss-3",
      key: "PWR-309",
      title: "Wait for prerequisite merge",
      source: "linear",
      state: "todo",
      labels: [],
      updatedAt: NOW - 180_000,
      blockedBy: [{ id: "iss-1", key: "PWR-301", state: "todo" }],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
  ];
  return {
    projectKey,
    linearConnected: true,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: true, atlassian: false },
    liveExecutionAvailable: true,
    config,
    issues,
    lastTick: {
      dryRun: true,
      evaluatedAt: NOW,
      controls: { ok: true, issuesRead: issues.length, errors: [] },
      actions: [
        {
          issueId: "iss-1",
          issueKey: "PWR-301",
          state: "todo",
          nextState: "in_progress",
          action: "dispatch_implement",
          label: "Implement",
          dryRunLabel: "Would implement",
          reason: "Oldest ready",
          deferredByTickCap: false,
          disarmAutoMerge: false,
          nextAttempts: createEmptyDeliveryLoopAttempts(),
          quotedUntrustedComments: [],
          blockedByKeys: [],
        },
        {
          issueId: "iss-2",
          issueKey: "GH-108",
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
          issueKey: "PWR-309",
          state: "todo",
          nextState: "todo",
          action: "hold",
          label: "Hold",
          dryRunLabel: "Would hold",
          reason: "Waiting on PWR-301",
          deferredByTickCap: false,
          disarmAutoMerge: false,
          nextAttempts: createEmptyDeliveryLoopAttempts(),
          quotedUntrustedComments: [],
          blockedByKeys: ["PWR-301"],
        },
      ],
      tickBudgetUsed: { implement: 2, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
      cycleGroups: [],
    },
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("Factory Guided Setup, Authority, Fleet Health & Stall Recovery UI", () => {
  it("renders Setup pill, checklist, local/remote setup receipt, collapsed 40px strip, and completed watching empty state with zero WCAG 2.5.3 violations", () => {
    const progress = deriveFactorySetupProgress({
      projectKey: "directory:/repo/pwragent",
      tracked: true,
      firstReadSucceeded: true,
      trackSummary: "pwrdrvr/PwrAgnt · main",
      workflowConfigured: false,
      enabledIntakeCount: 2,
      autopilotMode: "off",
    });

    const receipt = deriveFactorySetupReceipt({
      projectKey: "directory:/repo/pwragent",
      repo: "pwrdrvr/PwrAgnt",
      status: "ok",
      firstReadAt: NOW,
      checkoutPath: "/srv/repos/PwrAgnt",
      branch: "main",
      owner: REMOTE_HOST,
      remote: true,
      policySource: "defaults",
      intake: [
        { id: "linear", label: "Linear", state: "missing", reason: "not connected" },
        { id: "github", label: "GitHub Issues", state: "ready", count: 4 },
        { id: "local", label: "To-dos", state: "ready", count: 2 },
      ],
      openPrs: 0,
      prePrThreads: 0,
      waitingOnYou: 0,
      nextStepId: "workflow",
    });

    const gates = deriveFactoryLandingGates({
      requiredCheckCount: 2,
      managedReviewEnabled: true,
      requiredHumanApprovals: 1,
      policySource: "defaults",
    });

    const authority = deriveFactoryAuthoritySummary({
      projectKey: "directory:/repo/pwragent",
      localHost: LOCAL_HOST,
      remoteOwner: REMOTE_HOST,
      autopilotMode: "off",
      now: NOW,
    });

    const onSelectStep = vi.fn();
    const onOpenStep = vi.fn();

    const { container, rerender } = render(
      <div>
        <FactorySetupPill progress={progress} projectName="PwrAgnt" onOpen={onOpenStep} />
        <FactorySetupChecklist
          progress={progress}
          projectName="PwrAgnt"
          selectedStep="track"
          onSelectStep={onSelectStep}
        />
        <FactorySetupCollapsed
          progress={progress}
          onReview={() => onOpenStep()}
          onDismiss={() => undefined}
        />
        <FactorySetupStepPane
          stepId="track"
          projectName="PwrAgnt"
          ownerLabel="Lab Outpost"
          receipt={receipt}
          plan={deriveFactoryDryRunPlan({
            projectKey: "directory:/repo/pwragent",
            snapshot: makeDryRunSnapshot(),
            ownerLabel: "Lab Outpost",
            wipCap: 2,
            now: NOW,
          })}
          prTiming="early"
          intakeSources={[
            { id: "local", kind: "todo", label: "To-dos", detail: "Deferred to-dos", connected: true, enabled: true },
            { id: "github", kind: "github", label: "GitHub Issues", detail: "pwrdrvr/PwrAgnt", connected: true, enabled: true },
            { id: "linear", kind: "linear", label: "Linear", detail: "Not connected", connected: false, enabled: false },
          ]}
          gates={gates}
          autopilotMode="off"
          loopLive={false}
          wipCap={2}
          now={NOW}
          onAdvanceStep={onSelectStep}
          onSaveWorkflowAndIntake={() => undefined}
          onApprovePlan={() => undefined}
          onSaveAuthority={() => undefined}
        />
      </div>,
    );

    expect(screen.getByTestId("factory-setup-pill")).toHaveTextContent("Setup 1/5");
    expect(screen.getByTestId("factory-setup-checklist")).toBeVisible();
    expect(screen.getByTestId("factory-setup-collapsed")).toHaveTextContent("Next: Choose workflow and intake");
    expect(screen.getByTestId("factory-setup-receipt")).toHaveTextContent("Tracking pwrdrvr/PwrAgnt");
    expect(screen.getByTestId("factory-setup-receipt")).toHaveTextContent("Lives on Lab Outpost");
    expect(screen.getByTestId("factory-setup-receipt")).toHaveTextContent("saved to Lab Outpost, where the work runs");
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    // First work complete hides the Setup pill and renders FactoryWatchingSummary.
    const completeProgress = deriveFactorySetupProgress({
      projectKey: "directory:/repo/pwragent",
      tracked: true,
      firstReadSucceeded: true,
      workflowConfigured: true,
      enabledIntakeCount: 2,
      workflowSavedAt: NOW - 10_000,
      planComputedAt: NOW - 5_000,
      planReviewedAt: NOW,
      autopilotMode: "semi_auto",
      firstWorkStarted: true,
    });

    const onOpenBacklog = vi.fn();
    rerender(
      <div>
        <FactorySetupPill progress={completeProgress} projectName="PwrAgnt" onOpen={onOpenStep} />
        <FactoryWatchingSummary
          sources={[
            { id: "local", kind: "todo", label: "To-dos", detail: "Deferred to-dos", connected: true, enabled: true },
            { id: "github", kind: "github", label: "GitHub Issues", detail: "pwrdrvr/PwrAgnt", connected: true, enabled: true },
          ]}
          authority={authority}
          lastReadAt={NOW - 30_000}
          now={NOW}
          onOpenBacklog={onOpenBacklog}
        />
      </div>,
    );

    expect(screen.queryByTestId("factory-setup-pill")).toBeNull();
    expect(screen.getByTestId("factory-watching-summary")).toHaveTextContent("Nothing waiting on you");
    expect(screen.getByTestId("factory-watching-summary")).toHaveTextContent("Factory is watching 2 sources");
    fireEvent.click(screen.getByRole("button", { name: "Open Backlog" }));
    expect(onOpenBacklog).toHaveBeenCalledTimes(1);
  });

  it("renders DryRunPlan and traps focus inside FactoryGoLiveConfirm with safe initial focus on Keep dry run and live Plan changed detection", () => {
    const snap = makeDryRunSnapshot();
    const plan = deriveFactoryDryRunPlan({
      projectKey: snap.projectKey,
      snapshot: snap,
      ownerLabel: "This Mac",
      wipCap: 2,
      now: NOW,
    });
    const gates = deriveFactoryLandingGates({
      requiredCheckCount: 2,
      managedReviewEnabled: true,
      requiredHumanApprovals: 1,
      policySource: "factory-md",
    });

    const onConfirm = vi.fn();
    const onClose = vi.fn();

    const { container, rerender } = render(
      <div>
        <FactoryDryRunPlan
          plan={plan}
          gates={gates}
          variant="backlog"
          onRerun={() => undefined}
          onGoLive={() => undefined}
        />
        <FactoryGoLiveConfirm
          plan={plan}
          gates={gates}
          ownerLabel="This Mac"
          onConfirm={onConfirm}
          onClose={onClose}
        />
      </div>,
    );

    expect(screen.getByTestId("factory-dry-run-plan")).toBeVisible();
    const dialog = screen.getByTestId("factory-go-live-dialog");
    expect(dialog).toBeVisible();
    expect(dialog).toHaveTextContent("To land");
    expect(dialog).toHaveTextContent("PWR-301");
    expect(dialog).toHaveTextContent("GH-108");
    expect(dialog).not.toHaveTextContent("PWR-309");

    // Safe initial focus lands on "Keep dry run" (§11.1) and Tab never escapes.
    const keepButton = within(dialog).getByRole("button", { name: "Keep dry run" });
    expect(document.activeElement).toBe(keepButton);
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    // Plan changing while modal is open displays the "Plan changed" notice and reflects updated count.
    const changedPlan = {
      ...plan,
      computedAt: NOW + 15_000,
      rows: plan.rows.slice(0, 1),
    };
    rerender(
      <div>
        <FactoryDryRunPlan plan={changedPlan} gates={gates} variant="backlog" />
        <FactoryGoLiveConfirm
          plan={changedPlan}
          gates={gates}
          ownerLabel="This Mac"
          onConfirm={onConfirm}
          onClose={onClose}
        />
      </div>,
    );

    expect(within(dialog).getByRole("status")).toHaveTextContent("Plan changed");
    const enableBtn = within(dialog).getByTestId("factory-go-live-confirm");
    expect(enableBtn).toHaveTextContent("Go live · start 1");
    fireEvent.click(enableBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Escape closes cleanly.
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("enforces popover dismissal, worst-first worker ordering, and WCAG 2.5.3 on FleetHealthStrip and ReadHealthStatus", () => {
    const derived = deriveFactoryFleetHealthAndProblems({
      workers: [
        {
          id: "w-ok",
          itemTitle: "Normal active build",
          itemRef: "PR #120",
          step: "Running tests",
          host: LOCAL_HOST,
          lastProgressAt: NOW - 60_000,
          subjectItemId: "item-ok",
        },
        {
          id: "w-stale",
          itemTitle: "Slow review run",
          itemRef: "PR #121",
          step: "Reviewing diff",
          host: LOCAL_HOST,
          lastProgressAt: NOW - 8 * 60_000,
          subjectItemId: "item-stale",
        },
        {
          id: "w-stuck",
          itemTitle: "Wedged lint worker",
          itemRef: "PR #122",
          step: "Linting",
          host: REMOTE_HOST,
          lastProgressAt: NOW - 22 * 60_000,
          subjectItemId: "item-stuck",
        },
      ],
      refinery: {
        state: "offline",
        host: { ...REMOTE_HOST, online: false, offlineSince: NOW - 10 * 60_000 },
        repoLabel: "pwrdrvr/PwrAgnt",
        epoch: 4,
      },
      blockedItems: [],
      now: NOW,
    });

    const failedHealth: FactoryReadHealth = {
      sources: [
        {
          id: "inventory:repo",
          label: "GitHub PRs",
          scopeLabel: "pwrdrvr/PwrAgnt",
          ok: false,
          lastSuccessAt: NOW - 4 * 60_000,
          lastAttemptAt: NOW - 5_000,
          error: "HTTP 502",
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
    };

    const onShowInStuck = vi.fn();
    const onRetrySource = vi.fn();
    const onRefresh = vi.fn();

    const { container } = render(
      <div>
        <FactoryFleetHealthStrip
          fleet={derived.fleetHealth}
          onShowInStuck={onShowInStuck}
        />
        <FactoryReadHealthStatus
          health={failedHealth}
          busy={false}
          online
          onRefreshAll={onRefresh}
          onRetrySource={onRetrySource}
        />
        <FactoryStaleNotice
          sourceLabel="GitHub PRs"
          lastSuccessAt={NOW - 4 * 60_000}
          error="GitHub returned 502"
          now={NOW}
          onRetry={onRefresh}
        />
      </div>,
    );

    // Popover contract on FleetHealthStrip.
    // The headline counts only working + needs you; stale workers and the refinery are popover context.
    const fleetTrigger = screen.getByTestId("factory-fleet-health");
    expect(fleetTrigger).toHaveAccessibleName(`1 working ${derived.fleetHealth.needRecovery} needs you`);
    expect(fleetTrigger).not.toHaveTextContent(/stale|stuck|Refinery/);
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    expect(checkPopoverDismissalContract({
      trigger: fleetTrigger,
      queryPanel: () => screen.queryByTestId("factory-fleet-popover"),
    })).toEqual([]);

    // Open popover: needs you first (stuck worker), then working, then the uncounted context.
    fireEvent.click(fleetTrigger);
    const popover = screen.getByTestId("factory-fleet-popover");
    const needsYou = within(popover).getByRole("region", { name: /^Needs you/ });
    expect(within(needsYou).getAllByRole("listitem")[0]).toHaveTextContent("Wedged lint worker");
    const working = within(popover).getByRole("region", { name: /^Working/ });
    expect(within(working).getAllByRole("listitem")).toHaveLength(1);
    expect(within(working).getByRole("listitem")).toHaveTextContent("Normal active build");
    const context = within(popover).getByRole("region", { name: "Not counted above" });
    expect(within(context).getAllByRole("listitem")[0]).toHaveTextContent("Slow review run");
    expect(context).toHaveTextContent("Refinery · offline");
    fireEvent.click(within(popover).getByRole("button", { name: /Show in Stuck/i }));
    expect(onShowInStuck).toHaveBeenCalledTimes(1);

    // ReadHealthStatus never displays "Updated" when a source failed, keeps stable [aria-live] + testid,
    // and keeps the Refresh icon button's accessible name stable ("Refresh pull requests").
    const readStatus = screen.getByTestId("factory-refresh-status");
    expect(readStatus).not.toHaveTextContent(/Updated/);
    expect(readStatus).toHaveTextContent("1 read failed");
    expect(readStatus.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(within(readStatus).getByRole("button", { name: "Refresh pull requests" })).toBeVisible();

    const readTrigger = screen.getByTestId("factory-read-health-trigger");
    expect(checkPopoverDismissalContract({
      trigger: readTrigger,
      queryPanel: () => screen.queryByTestId("factory-read-health-popover"),
    })).toEqual([]);

    // Stale notice shows last good read time and Retry without clearing rows.
    const staleNotice = screen.getByTestId("factory-stale-notice");
    expect(staleNotice).toHaveTextContent("Couldn't refresh");
    expect(staleNotice).toHaveTextContent("showing");
    fireEvent.click(within(staleNotice).getByRole("button", { name: "Retry" }));
    expect(onRefresh).toHaveBeenCalled();
  });

  it("renders failed ActionReceipt with diagnostics copy, Retry creates attempt 2 replacing attempt 1, and AttemptHistory retains failed history after dismissal", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const failedReceipt: FactoryActionReceiptModel = {
      id: "rcpt-1",
      actionKey: "review:item-1",
      itemId: "item-1",
      itemTitle: "PR #412",
      verb: "Start managed review",
      state: "failed",
      requestedAt: NOW - 60_000,
      updatedAt: NOW - 5_000,
      attempt: 1,
      failure: {
        code: "timeout",
        reason: "The host did not respond within 30s.",
        createdNothing: true,
      },
      diagnostics: {
        code: "timeout",
        lines: ["RPC timeout after 30000ms"],
      },
    };

    const retriedReceipt: FactoryActionReceiptModel = {
      ...failedReceipt,
      id: "rcpt-2",
      state: "accepted",
      attempt: 2,
      replaces: { attempt: 1, summary: "timed out" },
      failure: undefined,
      requestedAt: NOW,
      updatedAt: NOW,
    };

    const attempts: FactoryItemAttempt[] = [
      {
        actionKey: "review:item-1",
        attempt: 1,
        at: NOW - 60_000,
        state: "failed",
        summary: "The host did not respond within 30s.",
        diagnostics: failedReceipt.diagnostics,
      },
      {
        actionKey: "review:item-1",
        attempt: 2,
        at: NOW,
        state: "done",
        summary: "Managed review started.",
      },
    ];

    const onRetry = vi.fn();
    const { container, rerender } = render(
      <div>
        <FactoryActionReceipt receipt={failedReceipt} variant="pane" onRetry={onRetry} />
        <FactoryReceiptStack
          receipts={[failedReceipt, { ...failedReceipt, id: "rcpt-b" }, { ...failedReceipt, id: "rcpt-c" }, { ...failedReceipt, id: "rcpt-d" }]}
          onSelect={() => undefined}
          onDismiss={() => undefined}
        />
      </div>,
    );

    expect(screen.getByTestId("factory-receipt-pane")).toHaveTextContent("Nothing was created, so retrying is safe.");
    // Diagnostics opens by default on timeout failure (per §6.4); copy diagnostics directly.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    });
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("RPC timeout after 30000ms"));

    // Receipt stack folds >3 receipts.
    expect(screen.getByRole("button", { name: /1 more receipt/i })).toBeVisible();

    fireEvent.click(within(screen.getByTestId("factory-receipt-pane")).getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith(failedReceipt);

    // After retry & dismissal of receipt, AttemptHistory still displays Attempt 1 alongside Attempt 2.
    rerender(
      <div>
        <FactoryActionReceipt receipt={retriedReceipt} variant="pane" />
        <FactoryAttemptHistory attempts={attempts} />
      </div>,
    );
    expect(screen.getByTestId("factory-receipt-pane")).toHaveTextContent("Replaces attempt 1");
    expect(screen.getByTestId("factory-attempts")).toHaveTextContent("Attempt 1");
    expect(screen.getByTestId("factory-attempts")).toHaveTextContent("Attempt 2");
    expect(checkLabelContentNameMatch(container)).toEqual([]);
  });

  it("transitions ProblemDetail to Resolved when the problem clears while viewing and round-trips zero-SQLite browser storage", () => {
    const problem = {
      id: "worker:w-1",
      key: "worker:w-1",
      kind: "stalled" as const,
      title: "Wedged lint worker",
      reason: "No progress for 22m on Lab Outpost",
      owner: REMOTE_HOST,
      since: NOW - 22 * 60_000,
      subjectItemId: "item-1",
      code: "timeout" as const,
      action: { id: "open-thread", label: "Open thread" },
      events: [{ at: NOW - 22 * 60_000, text: "Worker stopped reporting heartbeats" }],
    };

    const { rerender } = render(
      <FactoryProblemDetail problem={problem} resolved={false} now={NOW} onAction={() => undefined} />,
    );
    expect(screen.getByTestId("factory-problem-detail")).toHaveTextContent("Stalled");
    expect(screen.getByRole("button", { name: "Open thread" })).toBeVisible();

    rerender(<FactoryProblemDetail problem={problem} resolved now={NOW} onAction={() => undefined} />);
    expect(screen.getByTestId("factory-problem-detail")).toHaveTextContent("Resolved");

    // AuthoritySummary + GateSummary render cleanly with remote owner and 3 distinct landing gates.
    const authority = deriveFactoryAuthoritySummary({
      projectKey: "directory:/repo/outpost",
      localHost: LOCAL_HOST,
      remoteOwner: REMOTE_HOST,
      autopilotMode: "semi_auto",
      now: NOW,
    });
    const gates = deriveFactoryLandingGates({
      requiredCheckCount: 3,
      managedReviewEnabled: true,
      requiredHumanApprovals: 1,
      policySource: "factory-md",
    });
    rerender(
      <div>
        <FactoryAuthoritySummary summary={authority} />
        <FactoryGateSummary gates={gates} />
      </div>,
    );
    expect(screen.getByTestId("factory-authority-summary")).toHaveTextContent("Remote-only repository");
    expect(screen.getByTestId("factory-gate-summary")).toHaveTextContent("Checks");
    expect(screen.getByTestId("factory-gate-summary")).toHaveTextContent("Review");
    expect(screen.getByTestId("factory-gate-summary")).toHaveTextContent("Merge");

    // Zero-SQLite browser storage round-trips setup progress, receipts, and attempts cleanly.
    writeFactorySetupLocalState("directory:/repo/outpost", { planReviewedAt: NOW, workflowSavedAt: NOW - 1_000 });
    expect(readFactorySetupLocalState()["directory:/repo/outpost"]?.planReviewedAt).toBe(NOW);

    writeSessionActionReceipts([{
      id: "r-1",
      actionKey: "dispatch:item-1",
      itemId: "item-1",
      itemTitle: "PWR-301",
      verb: "Dispatch",
      state: "failed",
      requestedAt: NOW,
      updatedAt: NOW,
      attempt: 1,
    }]);
    expect(readSessionActionReceipts()).toHaveLength(1);

    writeFactoryItemAttempts({
      "item-1": [{
        actionKey: "dispatch:item-1",
        attempt: 1,
        at: NOW,
        state: "failed",
        summary: "Timed out",
      }],
    });
    expect(readFactoryItemAttempts()["item-1"]).toHaveLength(1);
  });
});
