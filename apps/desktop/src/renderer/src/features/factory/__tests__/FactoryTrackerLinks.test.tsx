// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { deriveFactoryDryRunPlan } from "@pwragent/shared/factory-guided-setup";
import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
} from "../../../test/ui-interaction-invariants";
import { FactoryBacklogView } from "../FactoryBacklogView";
import { FactoryDryRunPlan, FactoryGoLiveConfirm } from "../FactoryDryRunPlan";
import { FactoryAdoptThreadDialog, FactoryExternalRows } from "../FactoryExternalThreads";
import { FactoryDecisionDrawer } from "../FactoryDecisionDrawer";
import { FactoryKanbanView } from "../FactoryKanbanView";
import { describePrdPage } from "../FactoryTrackerRows";
import type { FactoryRow } from "../factory-board";

const PROJECT: FactoryProjectOption = {
  key: "repo:github.com/pwrdrvr/dormer",
  label: "dormer",
  path: "/work/dormer",
  isGitRepository: true,
  tracked: true,
  origin: {
    owner: "pwrdrvr",
    repository: "dormer",
  },
};

function makeIssue(
  overrides: Partial<FactoryDeliveryLoopIssueInput> & Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title">,
): FactoryDeliveryLoopIssueInput {
  return {
    state: "todo",
    labels: ["factory"],
    updatedAt: 1_790_000_000_000,
    blockedBy: [],
    preflightStatus: "none",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  };
}

function makeSnapshot(
  issues: FactoryDeliveryLoopIssueInput[],
  overrides: Partial<FactoryDeliveryLoopSnapshot> = {},
): FactoryDeliveryLoopSnapshot {
  const baseCfg = defaultFactoryDeliveryLoopConfig(PROJECT.key, { linearTeamKey: "PWR" });
  return {
    projectKey: PROJECT.key,
    linearConnected: true,
    githubConnected: true,
    atlassianConnected: true,
    availableTrackers: { local: true, github: true, linear: true, atlassian: true },
    liveExecutionAvailable: true,
    config: {
      ...baseCfg,
      enrolled: true,
      mode: "dry_run",
      atlassianSite: "acme.atlassian.net",
      atlassianProjectKey: "PROJ",
    },
    issues,
    ...overrides,
  };
}

function makeTodo(overrides: Partial<ThreadTodo> = {}): ThreadTodo {
  return {
    id: "todo-1",
    backend: "codex",
    threadId: "thread-1",
    kind: "reminder",
    title: "Follow up on local worktree cleanup",
    status: "open",
    action: { type: "start_thread", prompt: "Clean up worktrees." },
    sourceProject: {
      key: PROJECT.key,
      label: PROJECT.label,
      path: PROJECT.path,
      repositoryKey: "github.com/pwrdrvr/dormer",
    },
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
    ...overrides,
  };
}

const TEST_POLICY: FactoryPolicy = {
  source: { path: ".pwragent/FACTORY.md", ref: "main", commitOid: "a".repeat(40), found: false },
  autopilot: { mode: "off", dailySpendUsd: 25, maxConcurrentRuns: 2 },
  intake: { label: "factory", redMain: true },
  triage: { specNeededThreshold: 0.7, sensitiveForcesHuman: true },
  verify: { commands: [], uiPaths: [] },
  review: { maxRounds: 3, laterRounds: "new_diff" },
  seats: {
    byBand: {
      low: 0,
      medium: 1,
      high: 2,
    },
    alwaysHuman: [],
    agentApprovalCounts: false,
  },
};

function makeIssueRunRow(url?: string): FactoryRow {
  const run: FactoryRun = {
    id: "run-1",
    projectKey: PROJECT.key,
    repository: "pwrdrvr/dormer",
    sourceKey: "issue:linear:PWR-733",
    source: {
      kind: "issue",
      workItem: { provider: "linear", id: "PWR-733" },
      referenceLabel: "PWR-733",
      ...(url ? { url } : {}),
    },
    title: "Relative Mouse / Pointer Lock",
    referenceLabel: "PWR-733",
    policy: TEST_POLICY,
    stage: "build",
    status: "active",
    changedFiles: [],
    spec: { required: false, approved: false },
    review: {
      round: 0,
      maxRounds: 3,
      postedFindingKeys: [],
      settled: false,
      openBlockers: 0,
      roundCapHit: false,
      stewardPushes: 0,
    },
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
  };
  return {
    key: "run:run-1",
    lane: "Agents working",
    title: run.title,
    context: "PWR-733",
    reason: "Implementing",
    run,
  };
}

describe("Factory direct tracker links", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens Linear, GitHub, and Jira external URLs directly with one click and keyboard Enter/Space without a redundant kebab menu", async () => {
    const user = userEvent.setup();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const snapshot = makeSnapshot([
      makeIssue({
        id: "lin-733",
        key: "PWR-733",
        source: "linear",
        title: "Relative Mouse / Pointer Lock",
        externalUrl: "https://linear.app/pwrdrvr/issue/PWR-733",
      }),
      makeIssue({
        id: "gh-123",
        key: "#123",
        source: "github",
        title: "Fix Linux X11 clipboard paste",
        externalUrl: "https://github.com/pwrdrvr/dormer/issues/123",
      }),
      makeIssue({
        id: "jira-45",
        key: "PROJ-45",
        source: "atlassian",
        title: "Audit Atlassian scope persistence",
        externalUrl: "https://acme.atlassian.net/browse/PROJ-45",
      }),
    ]);

    const { container } = render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onOpenThread={vi.fn()}
      />,
    );

    expect(checkNoNestedInteractive(container)).toEqual([]);
    for (const linkEl of container.querySelectorAll("[data-factory-tracker-link]")) {
      expect(checkLabelContentNameMatch(linkEl.parentElement!)).toEqual([]);
    }

    const linearBtn = screen.getByRole("button", { name: /Linear PWR-733/i });
    const githubBtn = screen.getByRole("button", { name: /Issue #123/i });
    const jiraBtn = screen.getByRole("button", { name: /Jira PROJ-45/i });

    await user.click(linearBtn);
    expect(openSpy).toHaveBeenNthCalledWith(1, "https://linear.app/pwrdrvr/issue/PWR-733", "_blank", "noopener,noreferrer");

    githubBtn.focus();
    await user.keyboard("{Enter}");
    expect(openSpy).toHaveBeenNthCalledWith(2, "https://github.com/pwrdrvr/dormer/issues/123", "_blank", "noopener,noreferrer");

    jiraBtn.focus();
    await user.keyboard(" ");
    expect(openSpy).toHaveBeenNthCalledWith(3, "https://acme.atlassian.net/browse/PROJ-45", "_blank", "noopener,noreferrer");

    // Pure tracker rows with no todo/sourceThreadUrl must not render a redundant 1-item kebab menu or unused spacer.
    expect(container.querySelectorAll(".factory-brow-menu-wrap")).toHaveLength(0);
    expect(container.querySelectorAll(".factory-brow__menu-spacer")).toHaveLength(0);
    // Row titles remain plain non-button text so operators can select and copy them.
    expect(screen.getByText("Relative Mouse / Pointer Lock").closest("button, a")).toBeNull();
  });

  it("fails closed on unsafe or non-http(s) externalUrl values and never invokes window.open", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const unsafeUrls = [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "pwragent://thread/abc",
      "ftp://example.com/issue/1",
      "//evil.example/issue/1",
      "linear.app/pwrdrvr/issue/PWR-999",
      "https://user:pass@evil.example/issue/1",
      "https://linear.app/pwrdrvr/issue/PWR-1\n/injected",
      "not a url",
    ];
    const snapshot = makeSnapshot(
      unsafeUrls.map((url, idx) =>
        makeIssue({
          id: `bad-${idx}`,
          key: `PWR-${900 + idx}`,
          source: "linear",
          title: `Unsafe item ${idx}`,
          externalUrl: url,
        }),
      ),
    );

    const { container } = render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onOpenThread={vi.fn()}
      />,
    );

    expect(container.querySelectorAll("[data-factory-tracker-link]")).toHaveLength(0);
    expect(container.querySelectorAll(".factory-brow-menu-wrap")).toHaveLength(0);
    for (let idx = 0; idx < unsafeUrls.length; idx += 1) {
      const origin = screen.getByText(`Linear PWR-${900 + idx}`);
      expect(origin.closest("button, a")).toBeNull();
      fireEvent.click(origin);
    }
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("keeps kebab menus for rows with secondary actions and aligns mixed lists with a menu spacer", () => {
    const onPromote = vi.fn();
    const onOpenThread = vi.fn();
    const snapshot = makeSnapshot([
      makeIssue({
        id: "lin-plain",
        key: "PWR-733",
        source: "linear",
        title: "Plain Linear issue",
        externalUrl: "https://linear.app/pwrdrvr/issue/PWR-733",
      }),
      makeIssue({
        id: "lin-with-thread",
        key: "PWR-734",
        source: "linear",
        title: "Linear issue with source thread",
        externalUrl: "https://linear.app/pwrdrvr/issue/PWR-734",
        sourceThreadUrl: "pwragent://thread/source-1",
      }),
    ]);

    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[makeTodo()]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onPromoteToBrief={onPromote}
        onOpenThread={onOpenThread}
      />,
    );

    const plainRow = screen.getByText("Plain Linear issue").closest("[role='listitem']") as HTMLElement;
    expect(within(plainRow).queryByRole("button", { name: /More actions/i })).toBeNull();
    expect(plainRow.querySelector(".factory-brow__menu-spacer")).not.toBeNull();
    expect(within(plainRow).getByRole("button", { name: /Linear PWR-733/i })).toBeVisible();

    const threadedRow = screen.getByText("Linear issue with source thread").closest("[role='listitem']") as HTMLElement;
    expect(within(threadedRow).getByRole("button", { name: /Linear PWR-734/i })).toBeVisible();
    const threadedMenuBtn = within(threadedRow).getByRole("button", { name: "More actions for Linear issue with source thread" });
    fireEvent.click(threadedMenuBtn);
    expect(screen.getByRole("menuitem", { name: "Open source thread" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open source thread" }));
    expect(onOpenThread).toHaveBeenCalledWith("pwragent://thread/source-1");

    const todoRow = screen.getByText("Follow up on local worktree cleanup").closest("[role='listitem']") as HTMLElement;
    const todoMenuBtn = within(todoRow).getByRole("button", { name: "More actions for Follow up on local worktree cleanup" });
    fireEvent.click(todoMenuBtn);
    expect(screen.getByRole("menuitem", { name: "Promote to Brief" })).toBeVisible();
  });

  it("opens tracker links directly across Delivery loop pipeline, Dry-run plan, Go-live confirm, External threads, Decision drawer, and Kanban cards", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    // 1. Delivery loop pipeline row in FactoryBacklogView
    const pipeSnapshot = makeSnapshot([
      makeIssue({
        id: "pipe-1",
        key: "PWR-418",
        source: "linear",
        state: "in_progress",
        title: "Active Linear pipeline issue",
        externalUrl: "https://linear.app/pwrdrvr/issue/PWR-418",
      }),
    ]);
    const backlogRender = render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={pipeSnapshot}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onOpenThread={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Open PWR-418 in Linear/i }));
    expect(openSpy).toHaveBeenLastCalledWith("https://linear.app/pwrdrvr/issue/PWR-418", "_blank", "noopener,noreferrer");
    backlogRender.unmount();

    // 2. Dry-run plan + Go-live confirm dialog
    const dryRunSnapshot = makeSnapshot(
      [
        makeIssue({
          id: "plan-1",
          key: "PROJ-45",
          source: "atlassian",
          title: "Jira dry-run item",
          externalUrl: "https://acme.atlassian.net/browse/PROJ-45",
        }),
      ],
      {
        lastTick: {
          dryRun: true,
          evaluatedAt: 1_790_000_000_000,
          actions: [{
            action: "dispatch_implement",
            issueId: "plan-1",
            issueKey: "PROJ-45",
            state: "todo",
            nextState: "in_progress",
            label: "Dispatch implement",
            dryRunLabel: "Would dispatch",
            reason: "Oldest ready",
            deferredByTickCap: false,
            disarmAutoMerge: false,
            nextAttempts: createEmptyDeliveryLoopAttempts(),
            quotedUntrustedComments: [],
            blockedByKeys: [],
          }],
          cycleGroups: [],
          controls: { ok: true, errors: [], issuesRead: 1 },
          tickBudgetUsed: { implement: 1, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
        },
      },
    );
    const plan = deriveFactoryDryRunPlan({
      projectKey: PROJECT.key,
      snapshot: dryRunSnapshot,
      ownerLabel: "This Mac",
      wipCap: 2,
      now: 1_790_000_000_000,
    });
    expect(plan.rows[0]?.externalUrl).toBe("https://acme.atlassian.net/browse/PROJ-45");

    const planRender = render(<FactoryDryRunPlan plan={plan} />);
    expect(checkLabelContentNameMatch(planRender.container)).toEqual([]);
    expect(checkNoNestedInteractive(planRender.container)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /Jira PROJ-45/i }));
    expect(openSpy).toHaveBeenLastCalledWith("https://acme.atlassian.net/browse/PROJ-45", "_blank", "noopener,noreferrer");
    planRender.unmount();

    const goLiveRender = render(
      <FactoryGoLiveConfirm
        plan={plan}
        ownerLabel="This Mac"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(checkLabelContentNameMatch(goLiveRender.container)).toEqual([]);
    expect(checkNoNestedInteractive(goLiveRender.container)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /Jira PROJ-45/i }));
    expect(openSpy).toHaveBeenLastCalledWith("https://acme.atlassian.net/browse/PROJ-45", "_blank", "noopener,noreferrer");
    goLiveRender.unmount();

    // 3. External threads rows (interactive) + Adopt dialog (non-interactive inside <label>)
    const extIssue = makeIssue({
      id: "ext-1",
      key: "PWR-801",
      source: "linear",
      state: "in_progress",
      title: "Outside thread issue",
      externalUrl: "https://linear.app/pwrdrvr/issue/PWR-801",
    });
    const extSnapshot = makeSnapshot([extIssue], {
      externalThreads: [{
        title: "Manual work",
        threadRef: "pwragent://thread/ext-1",
        hostLabel: "This Mac",
        status: "active",
        issueKeys: ["pwr-801"],
        adoptableIssueKeys: ["PWR-801"],
      }],
    });
    const extRender = render(
      <div role="list">
        <FactoryExternalRows
          snapshots={[extSnapshot]}
          projectLabels={new Map([[PROJECT.key, PROJECT.label]])}
          onOpenThread={vi.fn()}
        />
      </div>,
    );
    expect(checkLabelContentNameMatch(extRender.container)).toEqual([]);
    expect(checkNoNestedInteractive(extRender.container)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /Open pwr-801 in Linear/i }));
    expect(openSpy).toHaveBeenLastCalledWith("https://linear.app/pwrdrvr/issue/PWR-801", "_blank", "noopener,noreferrer");
    extRender.unmount();

    const adoptRender = render(
      <FactoryAdoptThreadDialog
        thread={extSnapshot.externalThreads![0]!}
        issues={[extIssue]}
        target={{ projectKey: PROJECT.key, threadRef: "pwragent://thread/ext-1" }}
        onAdopt={vi.fn(async () => ({ ok: true }))}
        onClose={vi.fn()}
      />,
    );
    expect(checkNoNestedInteractive(adoptRender.container)).toEqual([]);
    expect(adoptRender.container.querySelectorAll("[data-factory-tracker-link]")).toHaveLength(0);
    adoptRender.unmount();

    // 4. Decision drawer issue link
    const runRow = makeIssueRunRow("https://linear.app/pwrdrvr/issue/PWR-733");
    const drawerRender = render(
      <FactoryDecisionDrawer
        row={runRow}
        busy={false}
        online
        canCompare={false}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onCompare={vi.fn()}
        openThread={vi.fn(async () => undefined)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Open PWR-733 in Linear/i }));
    expect(openSpy).toHaveBeenLastCalledWith("https://linear.app/pwrdrvr/issue/PWR-733", "_blank", "noopener,noreferrer");
    drawerRender.unmount();

    // 5. Kanban card issue link opens URL without selecting the card
    const onSelect = vi.fn();
    const kanbanRender = render(
      <FactoryKanbanView rows={[runRow]} onSelect={onSelect} />,
    );
    expect(checkNoNestedInteractive(kanbanRender.container)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /Open PWR-733 in Linear/i }));
    expect(openSpy).toHaveBeenLastCalledWith("https://linear.app/pwrdrvr/issue/PWR-733", "_blank", "noopener,noreferrer");
    expect(onSelect).not.toHaveBeenCalled();
    kanbanRender.unmount();

    // 6. Confluence PRD page URL validation fails closed on credentialed/control-char URLs
    expect(describePrdPage("https://user:pass@acme.atlassian.net/wiki/pages/123/Spec", null).url).toBeUndefined();
    expect(describePrdPage("https://acme.atlassian.net/wiki/pages/123/Spec", null).url).toBe(
      "https://acme.atlassian.net/wiki/pages/123/Spec",
    );
  });

  it("fails closed on unsafe hold.prUrl in FactoryExternalRows both with and without onJumpToPr", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const unsafeHoldSnapshot = makeSnapshot(
      [
        makeIssue({
          id: "ext-pr-unsafe",
          key: "PWR-810",
          source: "linear",
          state: "in_progress",
          title: "External open PR with hostile URL",
          externalUrl: "https://linear.app/pwrdrvr/issue/PWR-810",
        }),
        makeIssue({
          id: "ext-pr-safe",
          key: "PWR-811",
          source: "linear",
          state: "in_progress",
          title: "External open PR with valid URL",
          externalUrl: "https://linear.app/pwrdrvr/issue/PWR-811",
        }),
      ],
      {
        dispatchHoldsByIssueId: {
          "ext-pr-unsafe": {
            kind: "open_pr",
            reason: "Open PR #701 already tracks this issue",
            prNumber: 701,
            prUrl: "javascript:alert(1)",
          },
          "ext-pr-safe": {
            kind: "open_pr",
            reason: "Open PR #702 already tracks this issue",
            prNumber: 702,
            prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/702",
          },
        },
      },
    );

    // Without onJumpToPr: unsafe PR URL hides the Open PR button (no dead control); safe PR URL opens directly.
    const withoutJump = render(
      <FactoryExternalRows
        snapshots={[unsafeHoldSnapshot]}
        projectLabels={new Map([[PROJECT.key, PROJECT.label]])}
        onOpenThread={vi.fn()}
      />,
    );
    const unsafeRow = screen.getByText("External open PR with hostile URL").closest("[role='listitem']") as HTMLElement;
    expect(within(unsafeRow).queryByRole("button", { name: /Open PR/i })).toBeNull();
    const safeRow = screen.getByText("External open PR with valid URL").closest("[role='listitem']") as HTMLElement;
    fireEvent.click(within(safeRow).getByRole("button", { name: /Open PR/i }));
    expect(openSpy).toHaveBeenLastCalledWith(
      "https://github.com/pwrdrvr/PwrAgnt/pull/702",
      "_blank",
      "noopener,noreferrer",
    );
    withoutJump.unmount();

    // With onJumpToPr: unsafe PR URL is stripped to undefined (never passed raw); safe PR URL is passed validated.
    const onJumpToPr = vi.fn();
    const withJump = render(
      <FactoryExternalRows
        snapshots={[unsafeHoldSnapshot]}
        projectLabels={new Map([[PROJECT.key, PROJECT.label]])}
        onOpenThread={vi.fn()}
        onJumpToPr={onJumpToPr}
      />,
    );
    const unsafeRowWithJump = screen.getByText("External open PR with hostile URL").closest("[role='listitem']") as HTMLElement;
    fireEvent.click(within(unsafeRowWithJump).getByRole("button", { name: /Open PR/i }));
    expect(onJumpToPr).toHaveBeenLastCalledWith(701, PROJECT.key, undefined);
    const safeRowWithJump = screen.getByText("External open PR with valid URL").closest("[role='listitem']") as HTMLElement;
    fireEvent.click(within(safeRowWithJump).getByRole("button", { name: /Open PR/i }));
    expect(onJumpToPr).toHaveBeenLastCalledWith(
      702,
      PROJECT.key,
      "https://github.com/pwrdrvr/PwrAgnt/pull/702",
    );
    withJump.unmount();
  });

  it("labels #N GitHub issues and redMain-only issues as GitHub (not Linear) in pipeline and external threads when source is omitted", () => {
    const omittedSourceIssues = [
      makeIssue({
        id: "gh-omitted",
        key: "#123",
        source: undefined,
        state: "in_progress",
        title: "GitHub issue with omitted source",
        externalUrl: "https://github.com/pwrdrvr/PwrAgnt/issues/123",
      }),
      makeIssue({
        id: "red-main-only",
        key: "CI-99",
        source: undefined,
        kind: undefined,
        state: "in_progress",
        title: "Red main failure carrying redMain metadata without kind",
        externalUrl: undefined,
        redMain: {
          repository: "pwrdrvr/PwrAgnt",
          workflowName: "desktop-ci",
          runId: "99",
          url: "https://github.com/pwrdrvr/PwrAgnt/actions/runs/99",
        },
      }),
    ];

    // 1. Delivery loop pipeline in FactoryBacklogView
    const pipeRender = render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={makeSnapshot(omittedSourceIssues)}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onOpenThread={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Open #123 in GitHub" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Open CI-99 in GitHub" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /in Linear/i })).toBeNull();
    pipeRender.unmount();

    // 2. External threads rows in FactoryExternalRows
    const externalRender = render(
      <FactoryExternalRows
        snapshots={[makeSnapshot(omittedSourceIssues, {
          dispatchHoldsByIssueId: {
            "gh-omitted": { kind: "tracker_in_progress", reason: "In progress externally" },
            "red-main-only": { kind: "tracker_in_progress", reason: "In progress externally" },
          },
        })]}
        projectLabels={new Map([[PROJECT.key, PROJECT.label]])}
        onOpenThread={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Open #123 in GitHub (In Progress)" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Open CI-99 in GitHub (In Progress)" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /in Linear/i })).toBeNull();
    externalRender.unmount();
  });
});
