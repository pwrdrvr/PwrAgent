import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { FactoryBacklogView } from "../FactoryBacklogView";
import { FactoryFirstWork } from "../FactoryFirstWork";

const project = { key: "directory:/dormer", label: "Dormer", path: "/dormer", tracked: true, isGitRepository: true };

function snapshot(mode: "live" | "dry_run" = "dry_run"): FactoryDeliveryLoopSnapshot {
  return {
    projectKey: project.key,
    config: { ...defaultFactoryDeliveryLoopConfig(project.key, { now: 1 }), enrolled: true, mode },
    linearConnected: false,
    liveExecutionAvailable: true,
    issues: [{
      id: "local-first", key: "LOCAL-FIRST", title: "Document startup", state: "todo",
      source: "local_brief", labels: [], updatedAt: 1, blockedBy: [],
      preflightStatus: "skipped", attempts: createEmptyDeliveryLoopAttempts(),
    }],
    readyFrontIds: ["local-first"],
  };
}

it("opens the project preview before going Live for a forge project", () => {
  const runCommand = vi.fn();
  const onReviewDispatch = vi.fn();
  render(<FactoryFirstWork snapshot={snapshot()} projectKey={project.key} projectLabel={project.label}
    localOnly={false} runCommand={runCommand} onOpenThread={vi.fn()} onReviewDispatch={onReviewDispatch} />);
  fireEvent.click(screen.getByRole("button", { name: "Review dispatch plan" }));
  expect(onReviewDispatch).toHaveBeenCalledOnce();
  expect(runCommand).not.toHaveBeenCalled();
});

it("shows the runtime blocker and a recovery action in First work", () => {
  const runCommand = vi.fn();
  const live = snapshot("live");
  live.lastTick = {
    dryRun: false, evaluatedAt: 2, actions: [], cycleGroups: [],
    controls: { ok: false, issuesRead: 1, errors: ["Tracker read timed out"] },
    tickBudgetUsed: live.config.caps.perTick,
    blockedBy: { check: "sync", detail: "Tracker read timed out", fix: "retry_sync" },
  };
  render(<FactoryFirstWork snapshot={live} projectKey={project.key} projectLabel={project.label}
    localOnly showBlocker runCommand={runCommand} onOpenThread={vi.fn()} onReviewDispatch={vi.fn()} />);
  const pane = screen.getByTestId("factory-first-work");
  expect(within(pane).getByTestId("factory-dispatch-blocker")).toHaveTextContent("Tracker read timed out");
  fireEvent.click(within(pane).getByRole("button", { name: "Retry sync" }));
  expect(runCommand).toHaveBeenCalledWith({ action: "evaluate_tick", projectKey: project.key });
});

it("shows the local verification commands and base branch in Backlog dry run", () => {
  const paused = snapshot();
  paused.lastTick = {
    dryRun: true, evaluatedAt: 2, actions: [], cycleGroups: [],
    controls: { ok: true, issuesRead: 1, errors: [] },
    tickBudgetUsed: paused.config.caps.perTick,
  };
  const autopilotSnapshot: FactoryAutopilotProjectSnapshot = {
    projectKey: project.key,
    policy: {
      source: { ref: "refs/heads/trunk", commitOid: "a".repeat(40), path: ".pwragent/FACTORY.md", found: true },
      autopilot: { mode: "off", dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: false },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: ["pnpm test"], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" },
      seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
      riskRouting: { allowLowRiskFastPath: true, allowGithubApprovedReady: true },
    },
    policyWarnings: [], todaySpendUsd: 0, dailySpendCapUsd: 60, activeRunCount: 0, maxConcurrentRuns: 3,
    runs: [], observeEntries: [], observedAt: 2,
    observeSummary: { windowDays: 1, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 60 },
  };
  render(<FactoryBacklogView scope={project.key} projects={[project]} todos={[]} startHostOptions={[]}
    deliveryLoopSnapshot={paused} deliveryLoopProject={project} autopilotSnapshot={autopilotSnapshot} onOpenThread={vi.fn()} />);
  const plan = screen.getByTestId("factory-dry-run-plan");
  expect(within(plan).getByText("pnpm test")).toBeVisible();
  expect(within(plan).getByText("You rebase onto trunk and land")).toBeVisible();
});
