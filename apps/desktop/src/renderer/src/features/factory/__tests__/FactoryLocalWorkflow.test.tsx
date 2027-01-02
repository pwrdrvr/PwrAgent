import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  type FactoryLocalItem,
  type FactoryProjectSkill,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";
import type { FactoryBudgetHoldContext } from "@pwragent/shared/factory-budget-hold";
import { localItemToFactoryRow, type FactoryRow } from "../factory-board";
import { FactoryDecisionDrawer } from "../FactoryDecisionDrawer";
import { FactoryKanbanView } from "../FactoryKanbanView";
import { FactoryLocalDrawer } from "../FactoryLocalDrawer";
import { launchUxActionState } from "../factory-launch-policy";
import {
  buildFactoryQueueItem,
  partitionFactoryQueue,
  groupFactoryRailNeeds,
} from "../factory-queue-model";
import { FactoryQueueRail } from "../FactoryQueueView";
import { FactorySkillPromptComposer } from "../FactorySkillPromptComposer";
import { FactoryTimelineView } from "../FactoryTimelineView";
import { FactoryWorkflowSection } from "../FactoryWorkflowEditor";

const NOW = 1_790_000_000_000;
const HEAD = "a".repeat(40);

function makeLocalItem(overrides: {
  threadId?: string;
  title?: string;
  branch?: string;
  detached?: boolean;
  steps?: FactoryWorkflowStep[];
  dirtyFiles?: number;
  dirtyAdditions?: number;
  dirtyDeletions?: number;
  ahead?: number;
  behind?: number;
  agentRunning?: boolean;
  reviewStatus?: "none" | "running" | "open" | "clean";
  reviewOpen?: number;
  autopilotMode?: "off" | "observe" | "semi_auto" | "enforce";
  doneSteps?: Array<{ stepId: string; headOid: string; at: number; badge?: string }>;
} = {}): FactoryLocalItem {
  const threadId = overrides.threadId ?? "t-local-1";
  const steps = overrides.steps ?? BUILTIN_FACTORY_WORKFLOWS[1]!.steps;
  const git = {
    dirtyFiles: overrides.dirtyFiles ?? 0,
    dirtyAdditions: overrides.dirtyAdditions ?? 281,
    dirtyDeletions: overrides.dirtyDeletions ?? 43,
    untrackedFiles: 0,
    unpushedCommits: overrides.ahead ?? 1,
    baseAheadCommitCount: overrides.ahead ?? 1,
    baseBehindCommitCount: overrides.behind ?? 0,
    isBehindBase: (overrides.behind ?? 0) > 0,
  };
  const review = {
    status: overrides.reviewStatus ?? "none",
    open: overrides.reviewOpen ?? 0,
    rounds: overrides.reviewStatus && overrides.reviewStatus !== "none" ? 1 : 0,
    headOid: overrides.reviewStatus === "clean" ? HEAD : undefined,
  };
  const run = overrides.doneSteps
    ? {
      backend: "codex" as const,
      threadId,
      projectKey: "directory:/Users/dev/PwrAgnt",
      workflowId: "builtin:pr-late",
      done: overrides.doneSteps,
      resumedGates: [],
      updatedAt: NOW - 60_000,
    }
    : undefined;
  const agentRunning = overrides.agentRunning ?? false;
  const { plan, badges } = deriveLocalPrePrPlan(
    { headOid: HEAD, agentRunning, git, review },
    steps,
    run,
  );
  const disposition = disposeLocalThread({
    plan,
    autopilotMode: overrides.autopilotMode ?? "semi_auto",
    headOid: HEAD,
    agentRunning,
    idleSinceAt: NOW - 120_000,
    now: NOW,
    run,
  });
  return {
    key: `thread:codex:${threadId}`,
    projectKey: "directory:/Users/dev/PwrAgnt",
    projectLabel: "PwrAgnt",
    backend: "codex",
    threadId,
    threadRef: `pwragent://thread/${threadId}?backend=codex`,
    title: overrides.title ?? "Fix Codex thread/closed unknown notification",
    harnessLabel: "Codex · gpt-5.5",
    worktreePath: "/fixture/worktree",
    branch: overrides.detached ? undefined : (overrides.branch ?? "fix/codex-thread-closed"),
    detached: overrides.detached ?? false,
    baseBranch: "main",
    headOid: HEAD,
    agentRunning,
    lastActivityAt: NOW - 120_000,
    git,
    review,
    workflowId: "builtin:pr-late",
    workflowName: "PR Late (Standard)",
    prMode: "late",
    plan,
    disposition,
    badges,
    run,
  };
}

function makeReadyPrRow(number: number): FactoryRow {
  return {
    key: `github:R_1:${number}`,
    title: `Ready PR #${number}`,
    context: `#${number} · Pull request`,
    lane: "Waiting",
    reason: "Checks passed · Approved on GitHub",
    pr: {
      number,
      title: `Ready PR #${number}`,
      url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD, baseOid: "b".repeat(40) },
      activity: {
        author: "dev",
        updatedAt: NOW - 300_000,
        checks: "passed",
        review: "approved",
        changedFiles: ["packages/shared/src/foo.ts"],
      },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        managedReview: "settled",
        mergeable: "mergeable",
      },
    },
  };
}

const SAMPLE_SKILLS: FactoryProjectSkill[] = [
  {
    name: "model-based-bug-hunt",
    description: "Hunt PwrAgent bugs with model-based testing (MBT).",
    path: ".agents/skills/model-based-bug-hunt/SKILL.md",
    origin: "repo",
    harnesses: ["codex", "claude", "acp:antigravity"],
    allHarnesses: ["codex", "claude", "acp:antigravity"],
    missingHarnesses: [],
    sources: 2,
  },
  {
    name: "pwragent-scaling-audit",
    description: "Find quadratic or multiplicative work with scaling probes.",
    path: ".agents/skills/pwragent-scaling-audit/SKILL.md",
    origin: "repo",
    harnesses: ["codex", "claude"],
    allHarnesses: ["codex", "claude", "acp:antigravity"],
    missingHarnesses: ["acp:antigravity"],
    sources: 1,
  },
];

describe("Factory v3.2 Local Threads, Workflows & Skill Composer", () => {
  afterEach(() => {
    cleanup();
  });

  it("places local threads in Needs you or Pre-PR · local and NEVER in Ready to land or Merge all ready", () => {
    const stepsWithBh: FactoryWorkflowStep[] = [
      ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(0, 2),
      {
        id: "bh",
        kind: "prompt",
        label: "Bug Hunt",
        badge: "Bug-hunted",
        gate: "auto",
        enabled: true,
        when: "always",
        text: "Hunt bugs.",
      },
      ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(2),
    ];
    const needsLocal = makeLocalItem({
      threadId: "t-needs",
      title: "Needs review findings fix",
      steps: stepsWithBh,
      reviewStatus: "open",
      reviewOpen: 2,
      autopilotMode: "off",
      doneSteps: [{ stepId: "bh", headOid: HEAD, at: NOW - 60_000, badge: "Bug-hunted" }],
    });
    const prePrLocal = makeLocalItem({
      threadId: "t-running",
      title: "Running local audit",
      agentRunning: true,
      dirtyFiles: 0,
      ahead: 2,
    });
    const pr1 = makeReadyPrRow(501);
    const pr2 = makeReadyPrRow(502);

    const queueItems = [
      buildFactoryQueueItem({ projectKey: "directory:/Users/dev/PwrAgnt", projectLabel: "PwrAgnt", row: pr1 }),
      buildFactoryQueueItem({ projectKey: "directory:/Users/dev/PwrAgnt", projectLabel: "PwrAgnt", row: pr2 }),
      buildFactoryQueueItem({
        projectKey: "directory:/Users/dev/PwrAgnt",
        projectLabel: "PwrAgnt",
        row: localItemToFactoryRow(needsLocal),
      }),
      buildFactoryQueueItem({
        projectKey: "directory:/Users/dev/PwrAgnt",
        projectLabel: "PwrAgnt",
        row: localItemToFactoryRow(prePrLocal),
      }),
    ];

    const partition = partitionFactoryQueue(queueItems, {}, undefined, NOW);
    expect(partition.ready.map((i) => i.row.pr?.number)).toEqual([501, 502]);
    expect(partition.ready.some((i) => Boolean(i.localItem))).toBe(false);
    expect(partition.batchPlan.eligible.map((i) => i.prNumber)).toEqual([501, 502]);
    expect(partition.needs.some((i) => i.localItem?.threadId === "t-needs")).toBe(true);
    expect(partition.prePr.map((i) => i.localItem?.threadId)).toEqual(["t-running"]);

    render(
      <FactoryQueueRail
        partition={partition}
        showRepo={false}
        runtime={{}}
        needsGroups={groupFactoryRailNeeds(partition.needs, {}, false, NOW, NOW)}
        showQuiet={false}
        onToggleQuiet={vi.fn()}
        onSelect={vi.fn()}
        onMergeAll={vi.fn()}
        onJumpBoard={vi.fn()}
        rowRefs={{ current: {} }}
      />,
    );

    expect(screen.getByTestId("factory-merge-all")).toHaveTextContent("Merge all ready (2)");
    const prePrSection = screen.getByTestId("factory-prepr-section");
    expect(within(prePrSection).getByText("Running local audit")).toBeInTheDocument();
    expect(screen.getByText("✓ Bug-hunted")).toBeInTheDocument();
    expect(screen.getByTestId("factory-pacing")).toHaveTextContent("1 local");
  });

  it("renders dashed local cards in Kanban's Local · pre-PR column", () => {
    const local = makeLocalItem({
      threadId: "t-kanban",
      title: "Local branch in Kanban",
      branch: "feat/local-kanban",
      agentRunning: true,
    });
    const rows = [localItemToFactoryRow(local)];
    const onSelect = vi.fn();

    render(
      <FactoryKanbanView
        rows={rows}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByText("Local · pre-PR")).toBeInTheDocument();
    expect(screen.getByText("Local branch in Kanban")).toBeInTheDocument();
    expect(screen.getByText("feat/local-kanban")).toBeInTheDocument();
  });

  it("fixes the Timeline legend overlap by moving the bucket legend out of axis-left into the footer and groups local threads under Local · pre-PR", () => {
    const local = makeLocalItem({
      threadId: "t-timeline",
      title: "Local thread in Timeline",
      branch: "fix/timeline-local",
      dirtyFiles: 2,
      ahead: 1,
    });
    const pr = makeReadyPrRow(601);

    const { container } = render(
      <FactoryTimelineView
        rows={[pr, localItemToFactoryRow(local)]}
        observedAt={NOW}
        onSelect={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    // Axis-left MUST hold only the single-line summary, NEVER the multi-swatch inline legend.
    const axisLeft = screen.getByTestId("factory-timeline-axis-left");
    expect(axisLeft).toHaveTextContent("1 PR · 1 local");
    expect(axisLeft.querySelector(".factory-timeline__legend-inline")).toBeNull();
    expect(axisLeft.querySelector(".factory-timeline__swatch-bar")).toBeNull();

    // Bucket legend now lives in the footer toolbar alongside the task legend.
    const footer = container.querySelector(".factory-timeline__footer");
    expect(footer).not.toBeNull();
    expect(within(footer as HTMLElement).getByTestId("factory-timeline-bucket-legend")).toBeInTheDocument();

    // Local group renders with `no PR · no CI` aside and zero CI bars.
    const localHeader = container.querySelector('[data-group-key="local"]');
    expect(localHeader).not.toBeNull();
    expect(localHeader).toHaveTextContent("Local · pre-PR");
    expect(localHeader).toHaveTextContent("no PR · no CI");
    expect(screen.getByText(/1 PR and 1 local thread/)).toBeInTheDocument();
  });

  it("binds one publication decision to the reviewed and verified head, base and policy", () => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    const approval = { headOid: HEAD, baseOid: "b".repeat(40), policyKey: "f".repeat(64) };
    item.workflowId = "pr-late";
    item.git.baseTipCommit = approval.baseOid;
    item.policyKey = approval.policyKey;
    item.disposition.nextStep = {
      status: "current", phase: "pre_pr", step: { kind: "open_pr", id: "open_pr", label: "Open PR", gate: "ask" },
    };
    item.run = {
      backend: item.backend, threadId: item.threadId, workflowId: item.workflowId, resumedGates: [], updatedAt: NOW,
      done: [
        { ...approval, stepId: "review", reviewedHeadOid: HEAD, at: NOW, turnId: "review-turn", model: "coder", spendUsd: 0.21 },
        { ...approval, stepId: "verify", at: NOW, verification: {
          commands: [{ command: "pnpm lint", exitCode: 0, outputDigest: "digest" }], signature: "sig", claimId: "claim",
        } },
      ],
      log: [{
        at: NOW, stepId: "investigate", stepLabel: "Investigate", event: "note", headOid: "a".repeat(40),
        attempt: { role: "investigation", turnId: "original", model: "coder", reasoningEffort: "medium", reservedUsd: 0.3 },
      }],
    };
    const advance = vi.fn();
    const drawer = () => (
      <FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
        drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
        onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={advance} />
    );
    const view = render(drawer());
    expect(screen.getByText("pnpm lint")).toBeInTheDocument();
    expect(screen.getByText("Open turn review-turn")).toBeInTheDocument();
    expect(screen.getByText("Open turn original")).toBeInTheDocument();
    expect(screen.getByText(/coder.*medium.*Reserved.*0\.3/)).toBeInTheDocument();
    expect(screen.getByText(/coder .*Spend .*0.21/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Approve ready PR/ }));
    expect(advance.mock.calls).toEqual([[{ stepId: "open_pr", approval }]]);
    item.run.done.push({ ...approval, stepId: "open_pr", at: NOW });
    view.rerender(drawer());
    expect(screen.queryByText(/Approve ready PR/)).toBeNull();
    item.run.done.pop();
    item.snoozedUntil = Date.now() + 60_000;
    view.rerender(drawer());
    expect(screen.queryByText(/Approve ready PR/)).toBeNull();
    item.snoozedUntil = undefined;
    item.git.baseTipCommit = "c".repeat(40);
    view.rerender(drawer());
    expect(screen.queryByText(/Approve ready PR/)).toBeNull();
    expect(screen.getAllByText(/Base changed/)).toHaveLength(2);
  });

  it.each([false, true])("allows the current clean Commit pause on its idle owner with stale next step=%s", (stale) => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    item.git.baseTipCommit = "b".repeat(40);
    item.policyKey = "f".repeat(64);
    item.disposition.pausedAfter = {
      phase: "pre_pr", status: "done", step: { id: "commit", kind: "commit", label: "Commit", gate: "pause" },
    };
    item.disposition.nextStep = {
      phase: "pre_pr", status: "current", stale, step: { id: "investigate", kind: "prompt", label: "Investigate", gate: "auto" },
    };
    const advance = vi.fn();
    const drawer = () => <FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
      drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
      onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={advance} />;
    const view = render(drawer());
    fireEvent.click(screen.getByRole("button", { name: /Continue to Investigate/ }));
    expect(advance.mock.calls).toEqual([[{ stepId: "commit", override: "continue_gate",
      approval: { headOid: HEAD, baseOid: item.git.baseTipCommit, policyKey: item.policyKey } }]]);
    item.disposition.pausedAfter.stale = true;
    view.rerender(drawer());
    expect(screen.queryByText(/Continue to Investigate/)).toBeNull();
    item.disposition.pausedAfter.stale = false;
    item.peer = { instanceId: "other", instanceLabel: "Other" };
    view.rerender(drawer());
    expect(screen.queryByText(/Continue to Investigate/)).toBeNull();
    item.peer = undefined;
    item.git.dirtyFiles = 1;
    view.rerender(drawer());
    expect(screen.queryByText(/Continue to Investigate/)).toBeNull();
  });

  it("does not infer a stall from an older peer that cannot report holds", () => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    item.agentRunning = false;
    item.run = {
      backend: item.backend, threadId: item.threadId, workflowId: item.workflowId,
      done: [], resumedGates: [], updatedAt: 1, running: { stepId: "investigate", startedAt: 1 },
    };
    const drawer = () => <FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
      drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
      onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={vi.fn()} />;
    const view = render(drawer());
    expect(screen.getByText(/has no active turn/)).toBeVisible();
    item.peer = { instanceId: "other", instanceLabel: "Other", status: "connected" };
    view.rerender(drawer());
    expect(screen.queryByText(/has no active turn/)).toBeNull();
    item.peerReportsHolds = true;
    view.rerender(drawer());
    expect(screen.getByText(/has no active turn/)).toBeVisible();
    for (const hold of [{ uxHold: "Awaiting UX" }, { quotaHold: "Awaiting quota" }]) {
      item.run.running = { stepId: "investigate", startedAt: 1, ...hold };
      view.rerender(drawer());
      expect(screen.queryByText(/has no active turn/)).toBeNull();
    }
  });

  it("keeps recovery visible without offering a retry during the implementing turn", () => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    item.agentRunning = true;
    item.plan.push({ step: { id: "investigate", label: "Investigate", kind: "prompt", gate: "auto" },
      status: "pending", phase: "pre_pr", currentFailure: "Provider requires human dispatch." });
    const edit = vi.fn();
    render(<FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
      drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
      onOpenThread={vi.fn()} onEditWorkflow={edit} onAdvanceStep={vi.fn()} />);
    expect(screen.getByText("Provider requires human dispatch.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Choose models/ }));
    expect(edit).toHaveBeenCalledOnce();
  });

  it.each([
    ["prompt", "Investigate"], ["review", "Review"], ["rebase", "Refresh base"], ["verify", "Verify"],
  ] as const)("offers a failed %s step again and drops consent on a stale head, base, policy or missing failure pin", (kind, label) => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    item.git.baseTipCommit = "b".repeat(40);
    item.policyKey = "f".repeat(64);
    const failure = { stepId: kind, reason: "Failed", at: NOW, headOid: HEAD,
      baseOid: item.git.baseTipCommit, policyKey: item.policyKey };
    item.run = { backend: item.backend, threadId: item.threadId, workflowId: item.workflowId,
      resumedGates: [], updatedAt: NOW, failed: failure, done: [] };
    item.disposition.nextStep = {
      phase: "pre_pr", status: "blocked", step: { id: kind, kind, label, gate: "auto" },
    };
    item.plan = [item.disposition.nextStep];
    const advance = vi.fn();
    const drawer = () => <FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
      drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
      onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={advance} />;
    const view = render(drawer());
    const name = new RegExp("Retry " + label);
    fireEvent.click(screen.getByRole("button", { name }));
    const approval = { headOid: HEAD, baseOid: item.git.baseTipCommit, policyKey: item.policyKey };
    expect(advance.mock.calls).toEqual([[{ stepId: kind, approval,
      ...(kind === "verify" ? { verifyRetry: { ...approval, failedAt: NOW } } : {}) }]]);
    for (const key of ["headOid", "baseOid", "policyKey"] as const) {
      for (const value of [undefined, "stale"]) {
        item.run.failed = { ...failure, [key]: value };
        view.rerender(drawer());
        expect(screen.queryByRole("button", { name })).toBeNull();
      }
    }
  });

  it.each([
    ["Factory", "/review", "Daily limit reached. Continues after 00:00 UTC.", "Daily limit reached. Continues after 00:00 UTC.", true],
    // The plan moved to another step after review was refused. Its reason must not read as that step's.
    ["Factory, at an earlier step,", "/review", "Daily limit reached. Continues after 00:00 UTC.",
      "/review was held: Daily limit reached. Continues after 00:00 UTC.", false],
    ["the operator", "Autopilot", "Paused Autopilot for this thread", "This thread is paused.", true],
  ])("says why %s paused a branch beside its Resume button", (_by, stepLabel, detail, shown, atNextStep) => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    const stepId = atNextStep ? item.disposition.nextStep!.step.id : "another-step";
    item.run = { backend: item.backend, threadId: item.threadId, workflowId: item.workflowId, done: [], resumedGates: [],
      updatedAt: NOW, heldUntil: Date.now() + 60_000, log: [{ stepId, stepLabel, event: "note", detail, at: NOW }] };
    const advance = vi.fn();
    render(<FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
      drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
      onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={advance} />);
    const resume = screen.getByRole("button", { name: "Resume for this thread" });
    expect(resume.previousSibling?.textContent).toBe(shown);
    fireEvent.click(resume);
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ override: "release_hold" }));
  });

  it("shows a budget hold against the live budget, with the refusal as dated history, and still resumes on the owner only", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 26, 12) });
    try {
      const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
      item.workflowId = "pr-late";
      const at = Date.UTC(2026, 11, 26, 0, 5);
      item.run = { backend: item.backend, threadId: item.threadId, workflowId: item.workflowId, done: [], resumedGates: [], updatedAt: at,
        heldUntil: Date.UTC(2026, 11, 27), log: [{ stepId: item.disposition.nextStep!.step.id, stepLabel: "Investigate", event: "note", at,
          detail: "Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). Held until 00:00 UTC, "
            + "or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume." }] };
      const budget = { day: "2026-12-26", spentUsd: 0, heldUsd: 35, usedUsd: 35, limitUsd: 500, remainingUsd: 465,
        limits: [{ source: "setup" as const, usd: 500 }, { source: "repository" as const, usd: 500 }] };
      const advance = vi.fn();
      const drawer = (budgetReadAt = Date.now(), assignment?: FactoryBudgetHoldContext["assignment"]) => <FactoryLocalDrawer item={item}
        budgetContext={{ budget, budgetReadAt, assignment }} showRepo={false}
        snippets={[]} skills={[]} drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
        onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={advance} />;
      const view = render(drawer());
      const history = "Refused 2026-12-26 00:05 UTC: needed $35.00 with $25.00 left of $60.00 (PwrAgent’s default).";
      expect(screen.getByTestId("factory-budget-hold").textContent).toBe("Held until 00:00 UTC. The budget now has $465.00 left of $500.00 "
        + "(repository policy), enough for the $35.00 this step needs. Resume for this thread to have Factory check it again now." + history);
      fireEvent.click(screen.getByRole("button", { name: "Resume for this thread" }));
      expect(advance).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ override: "release_hold" }));
      // A budget read before the refusal proves nothing about now.
      view.rerender(drawer(at - 1));
      expect(screen.getByTestId("factory-budget-hold").textContent).toBe("Held until 00:00 UTC. The current budget is not known here." + history);
      // Resuming does nothing for an excluded thread, so the button goes away with the advice.
      const assignment = { attestedPlanDigest: "plan", automation: { mode: "live" as const, paused: false, spendUsd: 500,
        excludedThreadRefs: [item.threadRef] } };
      view.rerender(drawer(Date.now(), assignment));
      expect(screen.getByTestId("factory-budget-hold").textContent).toBe(
        "Held until 00:00 UTC. This thread is excluded in Project setup, so resuming would not start it." + history);
      expect(screen.queryByRole("button", { name: "Resume for this thread" })).toBeNull();
      // This machine's budget says nothing about a peer's branch, and only its owner can resume it.
      item.peer = { instanceId: "peer", instanceLabel: "Studio" };
      view.rerender(drawer());
      expect(screen.getByTestId("factory-budget-hold").textContent).toBe("Held until 00:00 UTC. The current budget is not known here."
        + " Check the budget and resume on Studio." + history);
      expect(screen.queryByRole("button", { name: "Resume for this thread" })).toBeNull();
      // A peer's branch with nothing to merge gets no advice to resume either.
      item.git = { ...item.git, baseAheadCommitCount: 0 };
      view.rerender(drawer());
      expect(screen.getByTestId("factory-budget-hold")).not.toHaveTextContent("resume on Studio");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["interrupted", "failed"] as const)("says that Factory waits after an %s turn, and offers the step", (status) => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    const oid = "a".repeat(40);
    const step = { id: "investigate", kind: "prompt", label: "Investigate", gate: "auto" } as const;
    const nextStep = { step, phase: "pre_pr", status: "current" } as const;
    Object.assign(item, { workflowId: "pr-late", prMode: "late", headOid: oid, policyKey: "policy", plan: [nextStep] });
    item.git.baseTipCommit = "b".repeat(40);
    item.disposition = disposeLocalThread({ plan: [nextStep], autopilotMode: "semi_auto", agentRunning: false, stoppedTurn: { turnId: "mine", status } });
    const advance = vi.fn();
    render(<FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
      drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
      onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={advance} />);
    expect(screen.getByText(`The last turn in this thread ${status === "failed" ? "failed" : "was stopped"}, so Factory is waiting. `
      + "It continues after another turn completes, or start Investigate now.")).toBeVisible();
    // The click accepts the stopped turn. The steps after it keep their own grants.
    expect(screen.queryByText(/Approve once/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start Investigate at aaaaaaaaaa" }));
    expect(advance).toHaveBeenCalledExactlyOnceWith({ stepId: "investigate",
      approval: { headOid: oid, baseOid: "b".repeat(40), policyKey: "policy" } });
  });

  it("directs the operator to the owning peer when project keys overlap", () => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    item.peer = { instanceId: "peer", instanceLabel: "Studio" };
    render(
      <FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
        drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
        onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: "PR Late setup" })).toBeNull();
    expect(screen.getByText("Configure PR Late on Studio")).toBeVisible();
  });

  it("offers no skip or parallel publisher on the protected PR Late path", () => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    item.workflowId = "pr-late";
    render(
      <FactoryLocalDrawer item={item} showRepo={false} snippets={[]} skills={[]}
        drawerRef={createRef()} titleRef={createRef()} onClose={vi.fn()}
        onOpenThread={vi.fn()} onEditWorkflow={vi.fn()} onAdvanceStep={vi.fn()} />,
    );
    expect(screen.queryAllByRole("button", { name: /Open PR now|Skip step|Continue without fixing/ })).toHaveLength(0);
  });

  it("requires confirmation before Open PR now skips a pause-gated step and supports local commit-only", () => {
    const customSteps: FactoryWorkflowStep[] = [
      ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(0, 2),
      {
        id: "bh",
        kind: "prompt",
        label: "Bug Hunt",
        badge: "Bug-hunted",
        gate: "pause",
        enabled: true,
        when: "always",
        text: "Hunt bugs.",
      },
      ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(2),
    ];
    const local = makeLocalItem({
      threadId: "t-drawer",
      title: "Committed branch before pause gate",
      steps: customSteps,
      dirtyFiles: 0,
      ahead: 2,
      autopilotMode: "off",
    });
    const onAdvanceStep = vi.fn();

    render(
      <FactoryLocalDrawer
        item={local}
        showRepo={false}
        snippets={[]}
        skills={SAMPLE_SKILLS}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onOpenThread={vi.fn()}
        onEditWorkflow={vi.fn()}
        onAdvanceStep={onAdvanceStep}
      />,
    );

    expect(screen.getByText("LOCAL · NO PR")).toBeInTheDocument();
    // Clicking Open PR now should open confirmation because `bh` has a pause gate.
    fireEvent.click(screen.getByRole("button", { name: "Open PR now" }));
    expect(onAdvanceStep).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Confirm Open PR" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Open PR" }));
    expect(onAdvanceStep).toHaveBeenCalledWith(expect.objectContaining({ override: "open_pr_now" }));
  });

  it("opens $skill autocomplete popover, inserts repo-relative skill links, and warns about missing harnesses", () => {
    let currentValue = "";
    const handleChange = vi.fn((next: string) => {
      currentValue = next;
    });

    const { rerender } = render(
      <FactorySkillPromptComposer
        value={currentValue}
        onChange={handleChange}
        skills={SAMPLE_SKILLS}
        configuredHarnesses={["codex", "claude", "acp:antigravity"]}
      />,
    );

    const textarea = screen.getByRole("combobox");
    fireEvent.change(textarea, { target: { value: "Use $scaling", selectionStart: 12 } });
    rerender(
      <FactorySkillPromptComposer
        value="Use $scaling"
        onChange={handleChange}
        skills={SAMPLE_SKILLS}
        configuredHarnesses={["codex", "claude", "acp:antigravity"]}
      />,
    );
    fireEvent.select(textarea, { target: { selectionStart: 12 } });

    const listbox = screen.getByRole("listbox", { name: "Project skills" });
    expect(listbox).toHaveTextContent("$pwragent-scaling-audit");
    expect(within(listbox).getByText("REPO")).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(handleChange).toHaveBeenLastCalledWith(
      "Use [$pwragent-scaling-audit](.agents/skills/pwragent-scaling-audit/SKILL.md) ",
    );

    // Re-render with inserted text to verify missing-harness warning (Antigravity lacks pwragent-scaling-audit).
    rerender(
      <FactorySkillPromptComposer
        value="Use [$pwragent-scaling-audit](.agents/skills/pwragent-scaling-audit/SKILL.md)"
        onChange={handleChange}
        skills={SAMPLE_SKILLS}
        configuredHarnesses={["codex", "claude", "acp:antigravity"]}
      />,
    );
    expect(screen.getByText(/Antigravity lacks \$pwragent-scaling-audit/i)).toBeInTheDocument();
  });

  it("supports arbitrary step ordering in FactoryWorkflowSection (Cat -> Dog -> Frog after Open PR) and shared workflow scope confirmation", () => {
    const sharedWorkflowId = "custom:cat-dog";
    const projects = [
      { key: "directory:/Users/dev/PwrAgnt", label: "PwrAgnt", path: "/Users/dev/PwrAgnt", tracked: true },
      { key: "directory:/Users/dev/OtherRepo", label: "OtherRepo", path: "/Users/dev/OtherRepo", tracked: true },
    ];
    const library: FactoryWorkflowLibrarySnapshot = {
      workflows: [
        {
          id: sharedWorkflowId,
          name: "Cat Dog Frog",
          builtin: false,
          revision: 1,
          steps: [
            { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true, when: "always" },
            { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "pause", enabled: true, when: "always" },
            { id: "cat", kind: "prompt", label: "Cat", badge: "Cat", gate: "auto", enabled: true, when: "always", text: "Run Cat" },
            { id: "dog", kind: "prompt", label: "Dog", badge: "Dog", gate: "auto", enabled: true, when: "always", text: "Run Dog" },
          ],
        },
      ],
      snippets: [],
      assignments: {
        "directory:/Users/dev/PwrAgnt": { workflowId: sharedWorkflowId },
        "directory:/Users/dev/OtherRepo": { workflowId: sharedWorkflowId },
      },
    };
    const onSaveLibrary = vi.fn();

    render(
      <FactoryWorkflowSection
        project={projects[0]!}
        projects={projects}
        library={library}
        skills={SAMPLE_SKILLS}
        configuredHarnesses={["codex", "claude"]}
        onSaveLibrary={onSaveLibrary}
        onOpenLibrary={vi.fn()}
      />,
    );

    // Since open_pr is before Cat & Dog, derived mode is PR early (post-PR prompts).
    expect(screen.getByText(/PR early/i)).toBeInTheDocument();

    // Entering edit mode on a workflow shared across 2 projects prompts for scope choice.
    fireEvent.click(screen.getByRole("button", { name: "Edit steps" }));
    expect(screen.getByText(/shared by 2 projects/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Edit for all 2 projects/i }));
    fireEvent.click(screen.getByRole("button", { name: "+ Prompt step" }));
    expect(onSaveLibrary).toHaveBeenCalledTimes(1);
    const saved = onSaveLibrary.mock.calls[0]![0] as FactoryWorkflowLibrarySnapshot;
    const updated = saved.workflows.find((w) => w.id === sharedWorkflowId)!;
    expect(updated.steps).toHaveLength(5);
  });

  it("renders and dispatches post-PR workflow steps (Cat -> Dog) on FactoryDecisionDrawer when PR Early defines steps after open_pr", async () => {
    const prRow = makeReadyPrRow(777);
    prRow.pr!.localState!.threads = [{
      threadRef: "pwragent://thread/t-pr-777?backend=codex",
      running: false,
      snoozed: false,
      settled: false,
      title: "PR 777 owner",
    }];
    const onRunStep = vi.fn().mockResolvedValue(undefined);
    const postPrSteps: FactoryWorkflowStep[] = [
      { id: "cat", kind: "prompt", label: "Cat", gate: "auto", enabled: true, when: "always", text: "Run Cat" },
      { id: "dog", kind: "prompt", label: "Dog", gate: "auto", enabled: true, when: "always", text: "Run Dog" },
    ];

    render(
      <FactoryDecisionDrawer
        row={prRow}
        busy={false}
        online={true}
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={vi.fn().mockResolvedValue(undefined)}
        postPrWorkflow={{
          workflowName: "PR Early · Cat Dog",
          steps: postPrSteps,
          onRunStep,
        }}
      />,
    );

    const postPrSection = screen.getByTestId("factory-postpr-workflow");
    expect(postPrSection).toHaveTextContent("PR Early · Cat Dog");
    fireEvent.click(screen.getByTestId("factory-postpr-step-cat"));
    expect(onRunStep).toHaveBeenCalledWith(postPrSteps[0]);
    expect(await screen.findByText("✓ Cat")).toBeInTheDocument();
  });

  it("keeps local draft text without trimming spaces or saving on every keystroke, and preserves shared scope in Save as snippet", () => {
    const sharedWorkflowId = "custom:shared-audit";
    const projects = [
      { key: "directory:/Users/dev/PwrAgnt", label: "PwrAgnt", path: "/Users/dev/PwrAgnt", tracked: true },
      { key: "directory:/Users/dev/OtherRepo", label: "OtherRepo", path: "/Users/dev/OtherRepo", tracked: true },
    ];
    const library: FactoryWorkflowLibrarySnapshot = {
      workflows: [
        {
          id: sharedWorkflowId,
          name: "Shared Audit",
          builtin: false,
          revision: 1,
          steps: [
            { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true, when: "always" },
            { id: "audit", kind: "prompt", label: "Bug", badge: "Bug", gate: "auto", enabled: true, when: "always", text: "Check edge cases" },
            { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true, when: "always" },
          ],
        },
      ],
      snippets: [],
      assignments: {
        "directory:/Users/dev/PwrAgnt": { workflowId: sharedWorkflowId },
        "directory:/Users/dev/OtherRepo": { workflowId: sharedWorkflowId },
      },
    };
    const onSaveLibrary = vi.fn();

    render(
      <FactoryWorkflowSection
        project={projects[0]!}
        projects={projects}
        library={library}
        skills={SAMPLE_SKILLS}
        configuredHarnesses={["codex", "claude"]}
        onSaveLibrary={onSaveLibrary}
        onOpenLibrary={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit steps" }));
    fireEvent.click(screen.getByRole("button", { name: /Edit for all 2 projects/i }));
    // Expand the `audit` step card to edit its label (second "Edit" button is for step index 1).
    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    fireEvent.click(editButtons[1]!);

    const labelInput = screen.getByLabelText("Label") as HTMLInputElement;
    // Typing a trailing space must NOT strip the space or fire onSaveLibrary synchronously!
    fireEvent.change(labelInput, { target: { value: "Bug " } });
    expect(labelInput.value).toBe("Bug ");
    expect(onSaveLibrary).not.toHaveBeenCalled();

    // Clearing the field must NOT snap back to "Custom prompt" mid-typing!
    fireEvent.change(labelInput, { target: { value: "" } });
    expect(labelInput.value).toBe("");
    expect(onSaveLibrary).not.toHaveBeenCalled();

    // Typing a multi-word name and blurring commits cleanly once!
    fireEvent.change(labelInput, { target: { value: "Bug Hunt" } });
    expect(labelInput.value).toBe("Bug Hunt");
    expect(onSaveLibrary).not.toHaveBeenCalled();
    fireEvent.blur(labelInput);
    expect(onSaveLibrary).toHaveBeenCalledTimes(1);
    const savedAfterBlur = onSaveLibrary.mock.calls[0]![0] as FactoryWorkflowLibrarySnapshot;
    expect(savedAfterBlur.workflows[0]!.steps[1]!.label).toBe("Bug Hunt");
    expect(savedAfterBlur.assignments["directory:/Users/dev/PwrAgnt"]?.override).toBeUndefined();

    // Clicking "Save as snippet" while editScopeChoice === "shared" must update library.workflows (NOT fork an override!).
    fireEvent.click(screen.getByRole("button", { name: "Save as snippet" }));
    expect(onSaveLibrary).toHaveBeenCalledTimes(2);
    const savedSnippetLib = onSaveLibrary.mock.calls[1]![0] as FactoryWorkflowLibrarySnapshot;
    expect(savedSnippetLib.snippets).toHaveLength(1);
    expect(savedSnippetLib.workflows[0]!.steps[1]!.snippetId).toBe(savedSnippetLib.snippets[0]!.id);
    expect(savedSnippetLib.assignments["directory:/Users/dev/PwrAgnt"]?.override).toBeUndefined();
  });

  it("shows blocking reason once during status turns, gates handback with aria-disabled, previews/confirms/returns with focus & hides PR Late actions while handed back", async () => {
    const item = makeLocalItem({ ahead: 2, dirtyFiles: 0 });
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const policyKey = "f".repeat(64);
    const reason = "Implementing session is pinned to its provider.";
    Object.assign(item, {
      workflowId: "pr-late",
      prMode: "late",
      backend: "acp:antigravity",
      harnessLabel: "Antigravity",
      headOid: head,
      policyKey,
      agentRunning: true,
      dispatchHold: { stepId: "investigate", stepLabel: "Investigate", reason, at: NOW },
    });
    item.git.baseTipCommit = base;
    item.plan = [
      { phase: "pre_pr", status: "done", step: { id: "commit", kind: "commit", label: "Commit", gate: "auto" } },
      { phase: "pre_pr", status: "current", step: { id: "investigate", kind: "prompt", label: "Investigate", gate: "auto" } },
      { phase: "pre_pr", status: "pending", step: { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "auto_ready" } },
    ];
    item.disposition = disposeLocalThread({
      plan: item.plan,
      agentRunning: true,
      autopilotMode: "semi_auto",
      workflowId: "pr-late",
      worktreePath: item.worktreePath,
      branch: item.branch,
      headOid: head,
      baseBranch: item.baseBranch,
      policyKey,
      dispatchHold: item.dispatchHold,
      now: NOW,
    });

    const onHandback = vi.fn(async (req: import("@pwragent/shared/factory-workflow").FactoryPublicationHandbackRequest): Promise<import("@pwragent/shared/factory-workflow").FactoryPublicationHandbackResponse> => {
      if (req.action === "preview") {
        return {
          ok: true as const,
          action: "preview" as const,
          digest: "digest-1",
          preview: {
            projectKey: item.projectKey,
            backend: item.backend,
            threadId: item.threadId,
            threadRef: item.threadRef,
            title: item.title,
            repository: "sample/project",
            branch: item.branch!,
            headOid: head,
            baseBranch: item.baseBranch,
            baseOid: base,
            policyKey,
            enrollment: "enr-1",
            blocking: { source: "denied" as const, stepId: "investigate", stepLabel: "Investigate", reason, headOid: head, recoverable: false },
            steps: [
              { stepId: "commit", label: "Commit", state: "done" as const },
              { stepId: "investigate", label: "Investigate", state: "not_done" as const },
            ],
            forgeAccess: "ask" as const,
            digest: "digest-1",
          },
        };
      }
      if (req.action === "confirm") {
        return {
          ok: true as const,
          action: "confirm" as const,
          handback: {
            id: "hb-ui-1",
            state: "active" as const,
            projectKey: item.projectKey,
            backend: item.backend,
            threadId: item.threadId,
            threadRef: item.threadRef,
            worktreePath: item.worktreePath!,
            branch: item.branch!,
            headOid: head,
            baseBranch: item.baseBranch,
            baseOid: base,
            policyKey,
            enrollment: "enr-1",
            blocking: { source: "denied" as const, stepId: "investigate", stepLabel: "Investigate", reason, headOid: head, recoverable: false },
            steps: [{ stepId: "commit", label: "Commit", state: "done" as const }],
            confirmedAt: NOW,
          },
        };
      }
      return {
        ok: true as const,
        action: "return" as const,
        handback: {
          id: "hb-ui-1",
          state: "ended" as const,
          projectKey: item.projectKey,
          backend: item.backend,
          threadId: item.threadId,
          threadRef: item.threadRef,
          worktreePath: item.worktreePath!,
          branch: item.branch!,
          headOid: head,
          baseBranch: item.baseBranch,
          baseOid: base,
          policyKey,
          enrollment: "enr-1",
          blocking: { source: "denied" as const, stepId: "investigate", stepLabel: "Investigate", reason, headOid: head, recoverable: false },
          steps: [],
          confirmedAt: NOW,
          endedAt: NOW + 10,
          endReason: "the operator returned it",
        },
      };
    });
    const onRefresh = vi.fn();

    const renderDrawer = (current: typeof item) => (
      <FactoryLocalDrawer
        item={current}
        showRepo={false}
        snippets={[]}
        skills={[]}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onOpenThread={vi.fn()}
        onEditWorkflow={vi.fn()}
        onAdvanceStep={vi.fn()}
        onHandback={onHandback}
        onRefreshAfterHandback={onRefresh}
      />
    );

    const view = render(renderDrawer(item));

    // Blocking reason appears ONCE, inside role="status", even while status turn is running.
    // Denied hold uses distinct "not started" heading and tailored running-turn copy (not Retry).
    expect(screen.getAllByText(reason)).toHaveLength(1);
    expect(screen.getByText(reason)).toHaveAttribute("role", "status");
    expect(screen.getByText(`Investigate not started · ${head.slice(0, 10)}`)).toBeVisible();
    expect(screen.getByText("A turn is running. PR Late stays held until this is resolved or handed back.")).toBeVisible();
    // Ordinary running turn does NOT disable handback.
    const openBtn = screen.getByTestId("factory-handback-open");
    expect(openBtn).not.toHaveAttribute("aria-disabled");

    // Open preview dialog: focusable dialog surface (tabIndex=-1), initial focus on Cancel, full 40-char SHA shown.
    await act(async () => {
      fireEvent.click(openBtn);
    });
    const dialog = await screen.findByTestId("factory-handback-dialog");
    expect(dialog).toHaveAttribute("tabindex", "-1");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(await within(dialog).findByText(head)).toBeVisible();
    expect(within(dialog).getByText("Done")).toBeVisible();
    expect(within(dialog).getByText("Not done")).toBeVisible();

    // If a stale confirm triggers refresh and refresh fails, old preview is cleared so Confirm stays disabled!
    onHandback.mockRejectedValueOnce(new Error("The branch or its evidence changed. Review it again."));
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("factory-handback-confirm"));
    });
    expect(within(dialog).getByTestId("factory-handback-confirm")).toBeDisabled();
    onHandback.mockResolvedValueOnce({ ok: false as const, action: "preview" as const, refusal: "Couldn't check GitHub for an existing PR." });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh preview" }));
    });
    expect(within(dialog).getByTestId("factory-handback-confirm")).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeVisible();

    // Retry preview succeeds and Confirm closes dialog & requests refresh.
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    });
    expect(await within(dialog).findByText(head)).toBeVisible();
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("factory-handback-confirm"));
    });
    await waitFor(() => expect(onRefresh).toHaveBeenCalledOnce());

    // Async refresh renders active receipt card -> focus moves to receipt heading, shows receipt ID & preserved reason,
    // hides PR Late actions, and tailors running-turn copy for active handback!
    const handedItem = {
      ...item,
      agentRunning: true,
      run: {
        backend: item.backend,
        threadId: item.threadId,
        workflowId: "pr-late",
        done: [],
        resumedGates: [],
        updatedAt: NOW,
        running: { stepId: "investigate", startedAt: NOW, uxHold: "UX check needed at " + head.slice(0, 10) },
        handback: {
          id: "hb-ui-1",
          state: "active" as const,
          projectKey: item.projectKey,
          backend: item.backend,
          threadId: item.threadId,
          threadRef: item.threadRef,
          worktreePath: item.worktreePath!,
          branch: item.branch!,
          headOid: head,
          baseBranch: item.baseBranch,
          baseOid: base,
          policyKey,
          enrollment: "enr-1",
          blocking: { source: "denied" as const, stepId: "investigate", stepLabel: "Investigate", reason, headOid: head, recoverable: false },
          steps: [],
          confirmedAt: NOW,
        },
      },
    };
    view.rerender(renderDrawer(handedItem));
    const receipt = screen.getByTestId("factory-handback-receipt");
    expect(receipt).toHaveTextContent(`Publication handed to this thread · ${head.slice(0, 10)}`);
    expect(receipt).toHaveTextContent("hb-ui-1");
    expect(receipt).toHaveTextContent(`Handed back from Investigate: ${reason}`);
    expect(within(receipt).getByRole("heading", { level: 3 })).toHaveFocus();
    expect(screen.getByText(`Investigate waiting for UX review · ${head.slice(0, 10)}`)).toBeVisible();
    expect(screen.getByText("A turn is running. PR Late stays paused while publication is handed to this thread.")).toBeVisible();
    expect(screen.getByText(/Waiting · investigate/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Retry|Approve ready PR/ })).toBeNull();

    // Active handback fences PR Late UX actions in the renderer (launchUxActionState returns undefined).
    const handedWithUx: FactoryLocalItem = {
      ...handedItem,
      uxAction: {
        kind: "start_design",
        policy: "auto",
        headOid: head,
        baseOid: base,
        policyKey,
        explanation: "Missing upfront UX design.",
      },
    };
    expect(launchUxActionState(handedWithUx)).toBeUndefined();
    view.rerender(renderDrawer(handedWithUx));
    expect(screen.queryByRole("button", { name: /UX design/i })).toBeNull();

    // Return to PR Late -> inline confirmation -> async refresh renders ended receipt -> focus moves to ended heading!
    fireEvent.click(screen.getByTestId("factory-handback-return"));
    expect(screen.getByTestId("factory-handback-return-confirm")).toHaveFocus();
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-handback-return-confirm"));
    });
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2));
    const endedItem = {
      ...handedItem,
      agentRunning: false,
      run: {
        ...handedItem.run,
        handback: {
          ...handedItem.run.handback,
          state: "ended" as const,
          endedAt: NOW + 10,
          endReason: "the operator returned it",
        },
      },
    };
    view.rerender(renderDrawer(endedItem));
    const endedReceipt = screen.getByTestId("factory-handback-receipt");
    expect(endedReceipt).toHaveTextContent("hb-ui-1");
    expect(endedReceipt).toHaveTextContent(`Handed back from Investigate: ${reason}`);
    expect(within(endedReceipt).getByRole("heading", { level: 3 })).toHaveFocus();

    // Dirty tree keeps button mounted with aria-disabled="true" + aria-describedby.
    const dirtyItem = { ...item, git: { ...item.git, dirtyFiles: 1 } };
    view.rerender(renderDrawer(dirtyItem));
    const disabledBtn = screen.getByTestId("factory-handback-open");
    expect(disabledBtn).toHaveAttribute("aria-disabled", "true");
    const descId = disabledBtn.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)?.textContent).toContain("Hand back unavailable.");

    // Peer row omits Hand back publication… and directs operator to owning computer.
    const peerItem = { ...item, peer: { instanceId: "studio", instanceLabel: "Studio" } };
    view.rerender(renderDrawer(peerItem));
    expect(screen.queryByTestId("factory-handback-open")).toBeNull();
    expect(screen.getByText("Act on Studio. Only that computer can hand back publication.")).toBeVisible();
  });
});
