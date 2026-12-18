import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { deriveFactoryDryRunPlan } from "@pwragent/shared/factory-guided-setup";
import { FactoryGoLiveConfirm } from "../FactoryDryRunPlan";
import { FactoryWindow } from "../FactoryWindow";

type FactoryPullRequestProjection = FactoryProjectProjection["pullRequests"][number];

const NOW = 1_790_000_000_000;
const BASE_OID = "a".repeat(40);
const HEAD_OID = (n: number) => `${n}`.padStart(40, "b");

const pwrAgntProject: FactoryProjectOption = {
  key: "directory:/work/PwrAgnt",
  label: "PwrAgnt",
  path: "/work/PwrAgnt",
  origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
  tracked: true,
};

const docsProject: FactoryProjectOption = {
  key: "directory:/work/docs",
  label: "docs.pwragent.ai",
  path: "/work/docs",
  origin: { owner: "pwrdrvr", repository: "docs.pwragent.ai" },
  tracked: true,
};

function makePr(
  overrides: Partial<FactoryPullRequestProjection> & { number: number; title: string },
): FactoryPullRequestProjection {
  const { number, title, ...rest } = overrides;
  return {
    number,
    title,
    url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
    lifecycle: "open",
    firstParty: true,
    draft: false,
    revision: { headOid: HEAD_OID(number), baseOid: BASE_OID },
    activity: {
      checks: "passed",
      review: "approved",
      updatedAt: NOW - 5 * 60_000,
      author: "huntharo",
      isBot: false,
      files: [{ path: "src/app.ts", additions: 12, deletions: 4 }],
      changedFiles: ["src/app.ts"],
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

function makeProjection(
  project: FactoryProjectOption,
  pullRequests: FactoryPullRequestProjection[],
): FactoryProjectProjection {
  return {
    projectKey: project.key,
    repository: {
      id: `repo-${project.label}`,
      host: "github.com",
      owner: project.origin?.owner ?? "pwrdrvr",
      name: project.origin?.repository ?? project.label,
    },
    authority: {
      source: "local_owner_github",
      observedAt: NOW,
    },
    inventory: "observed",
    truncated: false,
    pullRequests,
  };
}

function makeAutopilotSnapshot(project: FactoryProjectOption): FactoryAutopilotProjectSnapshot {
  return {
    projectKey: project.key,
    repository: project.origin ? `${project.origin.owner}/${project.origin.repository}` : project.label,
    policySource: "local",
    repoPolicyFound: false,
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: BASE_OID, path: ".pwragent/FACTORY.md", found: false },
      autopilot: { mode: "off", dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" },
      seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
      riskRouting: { allowLowRiskFastPath: true, allowGithubApprovedReady: true },
    },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 7, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 420 },
    observeEntries: [],
    observedAt: NOW,
  };
}

function makeDryRunSnapshot(params: {
  project: FactoryProjectOption;
  issueId: string;
  issueKey: string;
  issueTitle: string;
  withLastTick: boolean;
  mode?: "dry_run" | "live";
}): FactoryDeliveryLoopSnapshot {
  const { project, issueId, issueKey, issueTitle, withLastTick, mode = "dry_run" } = params;
  const config = defaultFactoryDeliveryLoopConfig(project.key, { now: NOW });
  config.enrolled = true;
  config.mode = mode;
  config.caps.perTick.implement = 4;
  const issue: FactoryDeliveryLoopSnapshot["issues"][number] = {
    id: issueId,
    key: issueKey,
    title: issueTitle,
    source: "github",
    state: "todo",
    labels: [],
    updatedAt: NOW - 15 * 60_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
  };
  return {
    projectKey: project.key,
    linearConnected: false,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: false, atlassian: false },
    liveExecutionAvailable: true,
    config,
    issues: [issue],
    ...(withLastTick
      ? {
        lastTick: {
          dryRun: mode === "dry_run",
          evaluatedAt: NOW - 5_000,
          controls: { ok: true, issuesRead: 1, errors: [] },
          actions: [
            {
              issueId,
              issueKey,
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
          ],
          tickBudgetUsed: { implement: 1, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
          cycleGroups: [],
        },
      }
      : {}),
  };
}

function makeLocalPrePrItem(overrides: Partial<FactoryLocalItem> = {}): FactoryLocalItem {
  const key = overrides.key ?? "thread:codex:thread-local-1";
  return {
    key,
    projectKey: pwrAgntProject.key,
    projectLabel: pwrAgntProject.label,
    threadId: "thread-local-1",
    backend: "codex",
    threadRef: "pwragent://thread/codex/thread-local-1",
    title: "Retry canceled imports without losing progress",
    branch: "feat/import-retry",
    baseBranch: "main",
    headOid: HEAD_OID(11),
    detached: false,
    lastActivityAt: NOW - 60_000,
    agentRunning: false,
    workflowId: "builtin:pr-early",
    workflowName: "PR Early",
    prMode: "early",
    git: {
      dirtyFiles: 3,
      dirtyAdditions: 34,
      dirtyDeletions: 5,
      untrackedFiles: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
    },
    review: { status: "none", open: 0, rounds: 0 },
    plan: [
      {
        step: { id: "step-commit", kind: "commit", label: "Commit", gate: "ask", enabled: true },
        phase: "pre_pr",
        status: "current",
      },
      {
        step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
        phase: "pre_pr",
        status: "pending",
      },
    ],
    disposition: {
      lane: "needs_you",
      reasonRank: 1,
      pill: "Commit",
      pillKind: "decision",
      reasonLine: "3 files · ready to commit",
      auto: false,
      nextStep: {
        step: { id: "step-commit", kind: "commit", label: "Commit", gate: "ask", enabled: true },
        phase: "pre_pr",
        status: "current",
      },
    },
    badges: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Factory Pass 3 post-merge bug regressions", () => {
  it("Bug 1 [P0]: confirming Go live for the second repo in All tracked activates ONLY that second repo, never primaryProject", async () => {
    const snapshots = new Map<string, FactoryDeliveryLoopSnapshot>([
      [
        pwrAgntProject.key,
        makeDryRunSnapshot({
          project: pwrAgntProject,
          issueId: "pwr-77",
          issueKey: "#77",
          issueTitle: "PwrAgnt primary canary",
          withLastTick: true,
        }),
      ],
      [
        docsProject.key,
        makeDryRunSnapshot({
          project: docsProject,
          issueId: "docs-77",
          issueKey: "#77",
          issueTitle: "Docs plan canary",
          withLastTick: false,
        }),
      ],
    ]);

    const commands: FactoryDeliveryLoopCommand[] = [];
    const factoryDeliveryLoop = vi.fn(async (cmd: FactoryDeliveryLoopCommand) => {
      commands.push(cmd);
      const current = snapshots.get(cmd.projectKey)!;
      if (cmd.action === "evaluate_tick") {
        const next = makeDryRunSnapshot({
          project: cmd.projectKey === docsProject.key ? docsProject : pwrAgntProject,
          issueId: current.issues[0]!.id,
          issueKey: current.issues[0]!.key,
          issueTitle: current.issues[0]!.title,
          withLastTick: true,
          mode: current.config.mode,
        });
        snapshots.set(cmd.projectKey, next);
        return next;
      }
      if (cmd.action === "set_mode") {
        const next: FactoryDeliveryLoopSnapshot = {
          ...current,
          config: { ...current.config, mode: cmd.mode },
        };
        snapshots.set(cmd.projectKey, next);
        return next;
      }
      return current;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, docsProject]),
      readFactoryProject: vi.fn(async ({ projectKey }: { projectKey: string }) => {
        const project = projectKey === docsProject.key ? docsProject : pwrAgntProject;
        return makeProjection(project, []);
      }),
      readFactoryLocalItems: vi.fn(async () => []),
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
      factoryDeliveryLoop,
      factoryAutopilot: vi.fn(async ({ projectKey }: { projectKey: string }) =>
        makeAutopilotSnapshot(projectKey === docsProject.key ? docsProject : pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const backlogTab = await screen.findByRole("tab", { name: /^Backlog/ });
    await act(async () => {
      fireEvent.click(backlogTab);
    });

    // Select second repo (`docs.pwragent.ai`) in Delivery loop project selector.
    const projectSelect = await screen.findByRole("combobox", { name: "Delivery loop project" });
    await act(async () => {
      fireEvent.click(projectSelect);
    });
    const docsOption = await screen.findByRole("option", { name: "docs.pwragent.ai" });
    await act(async () => {
      fireEvent.click(docsOption);
    });

    // Run dry-run for Docs.
    const runDryRunBtn = await screen.findByTestId("factory-backlog-run-dry-run");
    await act(async () => {
      fireEvent.click(runDryRunBtn);
    });
    const planEl = await screen.findByTestId("factory-dry-run-plan");
    expect(within(planEl).getByText("Docs plan canary")).toBeVisible();

    // Click Go live -> dialog must name docs.pwragent.ai and show Docs plan canary.
    const goLiveTrigger = await screen.findByTestId("factory-go-live-trigger");
    await act(async () => {
      fireEvent.click(goLiveTrigger);
    });
    const dialog = await screen.findByTestId("factory-go-live-dialog");
    expect(dialog).toHaveTextContent("docs.pwragent.ai");
    expect(dialog).toHaveTextContent("Docs plan canary");
    expect(dialog).toHaveAttribute("data-project-key", docsProject.key);

    // Confirm Go live.
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("factory-go-live-confirm"));
      await Promise.resolve();
    });

    // Must send set_mode("live") for docsProject.key ONLY — NEVER for pwrAgntProject.key!
    const liveCommands = commands.filter((c) => c.action === "set_mode" && c.mode === "live");
    expect(liveCommands).toHaveLength(1);
    expect(liveCommands[0]!.projectKey).toBe(docsProject.key);
    expect(commands.some((c) => c.action === "set_mode" && c.projectKey === pwrAgntProject.key)).toBe(false);

    // Docs loop must now show Live; PwrAgnt must remain Dry run.
    const loopCard = screen.getByTestId("factory-delivery-loop");
    await waitFor(() => {
      const modeGroup = within(loopCard).getByRole("group", { name: "Loop mode" });
      expect(within(modeGroup).getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "true");
    });
    expect(snapshots.get(docsProject.key)!.config.mode).toBe("live");
    expect(snapshots.get(pwrAgntProject.key)!.config.mode).toBe("dry_run");
  });

  it("Bug 2 [P1]: Backlog header Live toggle routes through FactoryGoLiveConfirm (both with and without an existing dry-run plan)", async () => {
    let currentSnap = makeDryRunSnapshot({
      project: pwrAgntProject,
      issueId: "pwr-77",
      issueKey: "#77",
      issueTitle: "Add keyboard support to the retry dialog",
      withLastTick: false,
    });
    const commands: FactoryDeliveryLoopCommand[] = [];
    const factoryDeliveryLoop = vi.fn(async (cmd: FactoryDeliveryLoopCommand) => {
      commands.push(cmd);
      if (cmd.action === "evaluate_tick") {
        currentSnap = makeDryRunSnapshot({
          project: pwrAgntProject,
          issueId: "pwr-77",
          issueKey: "#77",
          issueTitle: "Add keyboard support to the retry dialog",
          withLastTick: true,
          mode: currentSnap.config.mode,
        });
        return currentSnap;
      }
      if (cmd.action === "set_mode") {
        currentSnap = { ...currentSnap, config: { ...currentSnap.config, mode: cmd.mode } };
        return currentSnap;
      }
      return currentSnap;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [])),
      readFactoryLocalItems: vi.fn(async () => []),
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
      factoryDeliveryLoop,
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const backlogTab = await screen.findByRole("tab", { name: /^Backlog/ });
    await act(async () => {
      fireEvent.click(backlogTab);
    });

    // Click the header Live toggle BEFORE any dry-run plan exists:
    // Must run dry-run preview and open FactoryGoLiveConfirm — ZERO set_mode("live") calls yet!
    const loopCard = await screen.findByTestId("factory-delivery-loop");
    const modeGroup = within(loopCard).getByRole("group", { name: "Loop mode" });
    await act(async () => {
      fireEvent.click(within(modeGroup).getByRole("button", { name: "Live" }));
      await Promise.resolve();
    });

    const dialog1 = await screen.findByTestId("factory-go-live-dialog");
    expect(dialog1).toHaveTextContent("Add keyboard support to the retry dialog");
    expect(dialog1).toHaveTextContent(/To land/i);
    expect(commands.some((c) => c.action === "set_mode" && c.mode === "live")).toBe(false);
    expect(commands.some((c) => c.action === "evaluate_tick" && c.dryRunOverride === true)).toBe(true);

    // Dismiss the dialog -> still Dry run, still zero set_mode("live") calls.
    await act(async () => {
      fireEvent.click(within(dialog1).getByRole("button", { name: "Keep dry run" }));
    });
    expect(screen.queryByTestId("factory-go-live-dialog")).toBeNull();
    expect(commands.some((c) => c.action === "set_mode" && c.mode === "live")).toBe(false);

    // Click header Live toggle again now that a plan exists -> MUST still open confirmation dialog, not bypass!
    await act(async () => {
      fireEvent.click(within(modeGroup).getByRole("button", { name: "Live" }));
    });
    const dialog2 = await screen.findByTestId("factory-go-live-dialog");
    expect(commands.some((c) => c.action === "set_mode" && c.mode === "live")).toBe(false);

    // Confirming activates Live!
    await act(async () => {
      fireEvent.click(within(dialog2).getByTestId("factory-go-live-confirm"));
      await Promise.resolve();
    });
    expect(commands.filter((c) => c.action === "set_mode" && c.mode === "live")).toHaveLength(1);
  });

  it("Bug 3a [P1]: Commit receipt navigates directly to the committed local row, never unrelated Ready-to-land PR #5080", async () => {
    let localItems: FactoryLocalItem[] = [makeLocalPrePrItem()];
    const unrelatedPr = makePr({ number: 5080, title: "Unrelated Ready-to-land PR" });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [unrelatedPr])),
      readFactoryLocalItems: vi.fn(async () => localItems),
      advanceFactoryLocalStep: vi.fn(async () => {
        localItems = [
          makeLocalPrePrItem({
            disposition: {
              lane: "needs_you",
              reasonRank: 1,
              pill: "/review",
              pillKind: "decision",
              reasonLine: "Commit done · waiting for /review",
              auto: false,
              nextStep: {
                step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
                phase: "pre_pr",
                status: "current",
              },
            },
          }),
        ];
        return { ok: true as const, action: "committed" };
      }),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const rail = await screen.findByTestId("factory-queue-rail");
    // Select the local pre-PR row and click Commit.
    await act(async () => {
      fireEvent.click(await within(rail).findByRole("button", { name: /Retry canceled imports/i }));
    });
    const localDrawer = await screen.findByTestId("factory-local-drawer");
    await act(async () => {
      fireEvent.click(within(localDrawer).getByRole("button", { name: /^Commit…$/i }));
    });
    const msgInput = within(localDrawer).getByPlaceholderText("fix(desktop): describe changes");
    await act(async () => {
      fireEvent.change(msgInput, { target: { value: "feat: retry canceled imports" } });
    });
    await act(async () => {
      fireEvent.click(within(localDrawer).getByRole("button", { name: /^Commit locally$/i }));
      await Promise.resolve();
    });

    // Switch away to unrelated PR #5080, then click the receipt's "Go to committed" result link.
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: /#5080/i }));
    });
    expect(await screen.findByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeVisible();

    const receiptCard = await screen.findByTestId("factory-receipt-card");
    const goToBtn = within(receiptCard).getByRole("button", { name: /Go to committed/i });
    await act(async () => {
      fireEvent.click(goToBtn);
    });

    // Must open the committed local row — NEVER stay on unrelated PR #5080!
    const refreshedLocalDrawer = await screen.findByTestId("factory-local-drawer");
    expect(refreshedLocalDrawer).toHaveTextContent("Retry canceled imports without losing progress");
    expect(screen.queryByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeNull();
  });

  it("Bug 3b [P1]: Open PR receipt stays pending until PR #5282 projects, transitions cleanly to #5282, and Go-to link opens #5282 (never #5080)", async () => {
    const unrelatedPr = makePr({ number: 5080, title: "Unrelated Ready-to-land PR" });
    const openedPr = makePr({
      number: 5282,
      title: "Persist import retry markers",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/5282",
    });

    let prs: FactoryPullRequestProjection[] = [unrelatedPr];
    let localItems: FactoryLocalItem[] = [
      makeLocalPrePrItem({
        plan: [
          {
            step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
            phase: "pre_pr",
            status: "current",
          },
        ],
        disposition: {
          lane: "needs_you",
          reasonRank: 1,
          pill: "Open PR",
          pillKind: "decision",
          reasonLine: "Ready to open PR",
          auto: false,
          nextStep: {
            step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
            phase: "pre_pr",
            status: "current",
          },
        },
      }),
    ];

    let readCount = 0;
    const readFactoryProject = vi.fn(async () => {
      readCount += 1;
      return makeProjection(pwrAgntProject, prs);
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject,
      readFactoryLocalItems: vi.fn(async () => localItems),
      advanceFactoryLocalStep: vi.fn(async () => {
        // Phase 1: projection lag — local row disappears before #5282 arrives in inventory.
        localItems = [];
        return {
          ok: true as const,
          action: "open_pr",
          prNumber: 5282,
          prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/5282",
        };
      }),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const rail = await screen.findByTestId("factory-queue-rail");
    await act(async () => {
      fireEvent.click(await within(rail).findByRole("button", { name: /Retry canceled imports/i }));
    });
    const localDrawer = await screen.findByTestId("factory-local-drawer");
    await act(async () => {
      fireEvent.click(within(localDrawer).getByRole("button", { name: /^Open PR$/i }));
      await Promise.resolve();
    });

    // While #5282 has NOT materialized in Queue yet, receipt MUST stay pending (accepted), NOT jump to #5080!
    const pendingPane = await screen.findByTestId("factory-receipt-pane");
    expect(pendingPane).toHaveAttribute("data-state", "accepted");
    expect(pendingPane).toHaveTextContent(/#5282/);
    expect(screen.queryByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeNull();

    // Phase 2: PR #5282 now projects into Queue on refresh.
    prs = [unrelatedPr, openedPr];
    const refreshBtn = screen.getByRole("button", { name: "Refresh pull requests" });
    await act(async () => {
      fireEvent.click(refreshBtn);
      await Promise.resolve();
    });

    // Receipt must transition cleanly out of receipt pane directly onto PR #5282!
    await waitFor(() => {
      expect(screen.queryByTestId("factory-receipt-pane")).toBeNull();
      expect(screen.getByRole("heading", { name: /Persist import retry markers/i })).toBeVisible();
    });
    expect(readCount).toBeGreaterThanOrEqual(2);

    // Select unrelated PR #5080, then click the receipt card's "Go to PR #5282 opened" button.
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: /#5080/i }));
    });
    expect(await screen.findByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeVisible();

    const receiptCard = await screen.findByTestId("factory-receipt-card");
    expect(receiptCard).toHaveAttribute("data-state", "materialized");
    await act(async () => {
      fireEvent.click(within(receiptCard).getByRole("button", { name: /Go to PR #5282 opened/i }));
    });

    // Must navigate directly to PR #5282 — NEVER #5080!
    expect(await screen.findByRole("heading", { name: /Persist import retry markers/i })).toBeVisible();
    expect(screen.queryByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeNull();
  });

  it("Bug 1b [P0]: FactoryGoLiveConfirm rejects mismatched preview planProjectKey vs confirmed projectKey", () => {
    const docsSnap = makeDryRunSnapshot({
      project: docsProject,
      issueId: "docs-77",
      issueKey: "#77",
      issueTitle: "Docs plan canary",
      withLastTick: true,
    });
    const docsPlan = deriveFactoryDryRunPlan({
      projectKey: docsProject.key,
      snapshot: docsSnap,
      ownerLabel: "This Mac",
      wipCap: 4,
      now: NOW,
    });
    const onConfirm = vi.fn();

    render(
      <FactoryGoLiveConfirm
        plan={docsPlan}
        projectKey={pwrAgntProject.key}
        projectLabel={pwrAgntProject.label}
        ownerLabel="This Mac"
        onConfirm={onConfirm}
        onClose={() => undefined}
      />,
    );

    const dialog = screen.getByTestId("factory-go-live-dialog");
    expect(dialog).toHaveTextContent(/does not match/i);
    const confirmBtn = within(dialog).getByTestId("factory-go-live-confirm");
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("Bug 3c [P1]: Start next chunk receipt stays pending until refreshed row materializes, then navigates to it (never #5080)", async () => {
    const unrelatedPr = makePr({ number: 5080, title: "Unrelated Ready-to-land PR" });
    const continuationLocal = makeLocalPrePrItem({
      key: "thread:codex:thread-cont-1",
      threadId: "thread-cont-1",
      threadRef: "pwragent://thread/codex/thread-cont-1",
      title: "Ship the remaining import recovery chunks",
      continuation: {
        status: "ready",
        trigger: "plan_steps",
        mergedPr: {
          prKey: "github.com/pwrdrvr/pwragnt#5281",
          prNumber: 5281,
          prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/5281",
        },
        loopEnabled: true,
        waveCount: 1,
        autoEligible: false,
      },
      disposition: {
        lane: "needs_you",
        reasonRank: 1,
        pill: "PR #5281 merged",
        pillKind: "decision",
        reasonLine: "PR #5281 merged · Start next chunk",
        auto: false,
      },
    });
    let localItems: FactoryLocalItem[] = [continuationLocal];

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [unrelatedPr])),
      readFactoryLocalItems: vi.fn(async () => localItems),
      controlFactoryThreadContinuation: vi.fn(async () => {
        // Projection lag: row disappears before the running next-chunk row appears.
        localItems = [];
        return {
          ok: true as const,
          action: "dispatch" as const,
          status: "dispatched" as const,
          prNumber: 5281,
          waveCount: 2,
          turnId: "turn-2",
        };
      }),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const rail = await screen.findByTestId("factory-queue-rail");
    await act(async () => {
      fireEvent.click(await within(rail).findByRole("button", { name: /Ship the remaining import recovery chunks/i }));
    });
    const startNextBtn = await screen.findByTestId("factory-continuation-start");
    await act(async () => {
      fireEvent.click(startNextBtn);
      await Promise.resolve();
    });

    // While pending refresh, stays in receipt pane — NEVER jumps to #5080!
    const pendingPane = await screen.findByTestId("factory-receipt-pane");
    expect(pendingPane).toHaveAttribute("data-state", "accepted");
    expect(pendingPane).toHaveTextContent(/#5281/);
    expect(screen.queryByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeNull();

    // Now refreshed running local item arrives.
    localItems = [
      makeLocalPrePrItem({
        key: "thread:codex:thread-cont-1",
        threadId: "thread-cont-1",
        threadRef: "pwragent://thread/codex/thread-cont-1",
        title: "Ship the remaining import recovery chunks",
        agentRunning: true,
        continuation: undefined,
        disposition: {
          lane: "needs_you",
          reasonRank: 1,
          pill: "Working",
          pillKind: "decision",
          reasonLine: "Running wave 2",
          auto: false,
        },
      }),
    ];
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh pull requests" }));
      await Promise.resolve();
    });

    // Receipt materializes cleanly and transitions to the exact continuation row!
    await waitFor(() => {
      expect(screen.queryByTestId("factory-receipt-pane")).toBeNull();
      expect(screen.getByTestId("factory-local-drawer")).toHaveTextContent("Ship the remaining import recovery chunks");
    });

    // Switch to #5080 then click receipt result button -> returns directly to continuation row (never #5080)!
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: /#5080/i }));
    });
    expect(await screen.findByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeVisible();
    const receiptCard = await screen.findByTestId("factory-receipt-card");
    await act(async () => {
      fireEvent.click(within(receiptCard).getByRole("button", { name: /Go to Next chunk started after PR #5281/i }));
    });
    expect(await screen.findByTestId("factory-local-drawer")).toHaveTextContent("Ship the remaining import recovery chunks");
    expect(screen.queryByRole("heading", { name: /Unrelated Ready-to-land PR/i })).toBeNull();
  });

  it("Review Finding 1 [P2]: fences in-flight Go-live dry-run preview when Factory scope changes before evaluate_tick resolves", async () => {
    let resolveEval: ((snapshot: FactoryDeliveryLoopSnapshot) => void) | undefined;
    const pwrSnapNoTick = makeDryRunSnapshot({
      project: pwrAgntProject,
      issueId: "pwr-1",
      issueKey: "#1",
      issueTitle: "PwrAgnt canary",
      withLastTick: false,
    });
    const docsSnapNoTick = makeDryRunSnapshot({
      project: docsProject,
      issueId: "docs-1",
      issueKey: "#2",
      issueTitle: "Docs canary",
      withLastTick: false,
    });

    const factoryDeliveryLoop = vi.fn(async (cmd: FactoryDeliveryLoopCommand) => {
      if (cmd.action === "evaluate_tick" && cmd.projectKey === pwrAgntProject.key) {
        return await new Promise<FactoryDeliveryLoopSnapshot>((resolve) => {
          resolveEval = resolve;
        });
      }
      return cmd.projectKey === docsProject.key ? docsSnapNoTick : pwrSnapNoTick;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, docsProject]),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) =>
        req.projectKey === docsProject.key ? makeProjection(docsProject, []) : makeProjection(pwrAgntProject, [])),
      readFactoryLocalItems: vi.fn(async () => []),
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
      factoryDeliveryLoop,
      factoryAutopilot: vi.fn(async (req: { projectKey: string }) =>
        makeAutopilotSnapshot(req.projectKey === docsProject.key ? docsProject : pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const viewbar = await screen.findByRole("navigation", { name: "Factory" });
    await act(async () => {
      fireEvent.click(within(viewbar).getByRole("tab", { name: /Backlog/i }));
    });
    const loopCard = await screen.findByTestId("factory-delivery-loop");
    const modeGroup = within(loopCard).getByRole("group", { name: "Loop mode" });

    // Start Go-live dry-run preview on PwrAgnt (in flight).
    await act(async () => {
      fireEvent.click(within(modeGroup).getByRole("button", { name: "Live" }));
      await Promise.resolve();
    });
    expect(resolveEval).toBeDefined();

    // Switch top-level scope to docs.pwragent.ai while PwrAgnt evaluate_tick is still in flight.
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-scope"));
    });
    const scopeMenu = await screen.findByTestId("factory-scope-menu");
    await act(async () => {
      fireEvent.click(within(scopeMenu).getByRole("button", { name: /docs\.pwragent\.ai.*Click to show only this project/i }));
    });

    // Resolve stale PwrAgnt dry-run preview -> must NOT pop up Go-live confirm for PwrAgnt!
    await act(async () => {
      resolveEval!(makeDryRunSnapshot({
        project: pwrAgntProject,
        issueId: "pwr-1",
        issueKey: "#1",
        issueTitle: "Stale PwrAgnt canary",
        withLastTick: true,
      }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("factory-go-live-confirm")).toBeNull();
  });

  it("Review Finding 2 [P2]: refuses to open FactoryGoLiveConfirm when evaluate_tick returns a snapshot without lastTick", async () => {
    const pwrSnapNoTick = makeDryRunSnapshot({
      project: pwrAgntProject,
      issueId: "pwr-1",
      issueKey: "#1",
      issueTitle: "PwrAgnt canary",
      withLastTick: false,
    });
    const factoryDeliveryLoop = vi.fn(async () => pwrSnapNoTick);

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [])),
      readFactoryLocalItems: vi.fn(async () => []),
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
      factoryDeliveryLoop,
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const viewbar = await screen.findByRole("navigation", { name: "Factory" });
    await act(async () => {
      fireEvent.click(within(viewbar).getByRole("tab", { name: /Backlog/i }));
    });
    const loopCard = await screen.findByTestId("factory-delivery-loop");
    const modeGroup = within(loopCard).getByRole("group", { name: "Loop mode" });

    await act(async () => {
      fireEvent.click(within(modeGroup).getByRole("button", { name: "Live" }));
    });

    await waitFor(() => {
      expect(factoryDeliveryLoop).toHaveBeenCalledWith({
        action: "evaluate_tick",
        projectKey: pwrAgntProject.key,
        dryRunOverride: true,
      });
    });
    expect(screen.queryByTestId("factory-go-live-confirm")).toBeNull();
    expect(screen.getByText(/Dry-run preview did not return a plan/i)).toBeVisible();
  });

  it("Review Finding 3 [P2]: AttemptHistory result button navigates to that attempt's itemId without hijacking via active Open PR receipt", async () => {
    const unrelatedPr = makePr({ number: 5080, title: "Unrelated Ready-to-land PR" });
    const commitLocalItem = makeLocalPrePrItem({
      key: "thread:codex:thread-hist-1",
      threadId: "thread-hist-1",
      threadRef: "pwragent://thread/codex/thread-hist-1",
      title: "Local item before PR",
      plan: [
        {
          step: { id: "step-commit", kind: "commit", label: "Commit", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "current",
        },
        {
          step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "pending",
        },
      ],
      disposition: {
        lane: "needs_you",
        reasonRank: 1,
        pill: "Commit",
        pillKind: "decision",
        reasonLine: "Ready to commit",
        auto: false,
        nextStep: {
          step: { id: "step-commit", kind: "commit", label: "Commit", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "current",
        },
      },
    });
    const openPrLocalItem = makeLocalPrePrItem({
      key: "thread:codex:thread-hist-1",
      threadId: "thread-hist-1",
      threadRef: "pwragent://thread/codex/thread-hist-1",
      title: "Local item before PR",
      plan: [
        {
          step: { id: "step-commit", kind: "commit", label: "Commit", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "done",
        },
        {
          step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "current",
        },
      ],
      disposition: {
        lane: "needs_you",
        reasonRank: 1,
        pill: "Open PR",
        pillKind: "decision",
        reasonLine: "Ready to open PR",
        auto: false,
        nextStep: {
          step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "current",
        },
      },
    });
    const prs: FactoryPullRequestProjection[] = [unrelatedPr];
    let localItems: FactoryLocalItem[] = [commitLocalItem];

    const advanceFactoryLocalStep = vi.fn()
      .mockImplementationOnce(async () => {
        localItems = [openPrLocalItem];
        return { ok: true as const, action: "commit" as const, commitOid: "abc1234" };
      })
      .mockImplementationOnce(async () => ({
        ok: true as const,
        action: "open_pr" as const,
        prNumber: 5282,
        prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/5282",
      }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, prs)),
      readFactoryLocalItems: vi.fn(async () => localItems),
      advanceFactoryLocalStep,
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const rail = await screen.findByTestId("factory-queue-rail");
    const localRowBtn = await within(rail).findByRole("button", { name: /Local item before PR/i });
    await act(async () => {
      fireEvent.click(localRowBtn);
    });

    // Attempt 1: Commit (materializes to canonical local row ID and records attempt history).
    const localDrawer1 = await screen.findByTestId("factory-local-drawer");
    await act(async () => {
      fireEvent.click(within(localDrawer1).getByRole("button", { name: /^Commit…$/i }));
    });
    const msgInput = within(localDrawer1).getByPlaceholderText("fix(desktop): describe changes");
    await act(async () => {
      fireEvent.change(msgInput, { target: { value: "feat: commit before PR" } });
    });
    await act(async () => {
      fireEvent.click(within(localDrawer1).getByRole("button", { name: /^Commit locally$/i }));
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh pull requests" }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(screen.getByTestId("factory-local-drawer")).getByRole("button", { name: /^Open PR$/i })).toBeVisible();
    });

    // Attempt 2: Open PR #5282 while PR #5282 has not projected yet -> stays in receipt pane with Attempts history visible.
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("factory-local-drawer")).getByRole("button", { name: /^Open PR$/i }));
      await Promise.resolve();
    });
    expect(await screen.findByTestId("factory-receipt-pane")).toHaveAttribute("data-state", "accepted");

    const history = await screen.findByTestId("factory-attempts");
    const commitHistoryLink = within(history).getByRole("button", { name: /commit/i });
    await act(async () => {
      fireEvent.click(commitHistoryLink);
    });

    // Clicking the earlier Commit attempt must resolve its own local itemId directly,
    // without being blocked/hijacked by the active Open PR receipt's prNumber/prUrl metadata.
    expect(await screen.findByTestId("factory-local-drawer")).toHaveTextContent("Local item before PR");
    expect(screen.queryByRole("heading", { name: /Opened PR 5282/i })).toBeNull();
  });

  it("Review Finding 4 [P3]: open_pr without prNumber or prUrl materializes cleanly instead of staying permanently pending", async () => {
    const unrelatedPr = makePr({ number: 5080, title: "Unrelated Ready-to-land PR" });
    const localItem = makeLocalPrePrItem({
      key: "thread:codex:thread-bare-pr",
      threadId: "thread-bare-pr",
      threadRef: "pwragent://thread/codex/thread-bare-pr",
      title: "Bare open_pr item",
      plan: [
        {
          step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "current",
        },
      ],
      disposition: {
        lane: "needs_you",
        reasonRank: 1,
        pill: "Open PR",
        pillKind: "decision",
        reasonLine: "Ready to open PR",
        auto: false,
        nextStep: {
          step: { id: "step-open-pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
          phase: "pre_pr",
          status: "current",
        },
      },
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [unrelatedPr])),
      readFactoryLocalItems: vi.fn(async () => [localItem]),
      advanceFactoryLocalStep: vi.fn(async () => ({ ok: true as const, action: "open_pr" as const })),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const rail = await screen.findByTestId("factory-queue-rail");
    await act(async () => {
      fireEvent.click(await within(rail).findByRole("button", { name: /Bare open_pr item/i }));
    });
    const localDrawer = await screen.findByTestId("factory-local-drawer");
    await act(async () => {
      fireEvent.click(within(localDrawer).getByRole("button", { name: /^Open PR$/i }));
      await Promise.resolve();
    });

    const receiptPane = await screen.findByTestId("factory-receipt-pane");
    expect(receiptPane).toHaveAttribute("data-state", "materialized");
    expect(receiptPane).toHaveTextContent("PR opened");
  });

  it("Review Finding 5 [P3]: handleGoLive receipt ownerLabel matches federationPoliciesByRepo checkout peer", async () => {
    const remoteRepoKey = "github.com/pwrdrvr/remote-app";
    const remoteProject: FactoryProjectOption = {
      key: "remote:studio-outpost:/srv/remote-app",
      label: "remote-app",
      path: "/srv/remote-app",
      repositoryKey: remoteRepoKey,
      origin: { owner: "pwrdrvr", repository: "remote-app" },
      tracked: true,
      remoteOnly: true,
      peers: [
        { instanceId: "peer-idle", instanceLabel: "Idle Peer", ownerProjectKey: "directory:/idle" },
      ],
    };
    const fedSummary: FactoryFederationRepositoryPolicySummary = {
      repositoryKey: remoteRepoKey,
      hosts: [
        {
          instanceId: "local-host",
          instanceLabel: "This Mac",
          isLocal: true,
          status: "connected",
          supportsRemotePolicy: true,
          canTogglePolicy: true,
          refineryEligible: false,
          hasCheckout: false,
          effectiveMode: "off",
          policySource: "default",
        },
        {
          instanceId: "peer-idle",
          instanceLabel: "Idle Peer",
          isLocal: false,
          status: "connected",
          supportsRemotePolicy: true,
          canTogglePolicy: true,
          refineryEligible: false,
          hasCheckout: false,
          effectiveMode: "off",
          policySource: "default",
        },
        {
          instanceId: "peer-studio",
          instanceLabel: "Studio Outpost",
          isLocal: false,
          status: "connected",
          supportsRemotePolicy: true,
          canTogglePolicy: true,
          refineryEligible: true,
          hasCheckout: true,
          effectiveMode: "semi_auto",
          policySource: "repo",
          refineryRole: "primary",
          refineryAuthorized: true,
        },
      ],
      authority: {
        repositoryKey: remoteRepoKey,
        authorized: false,
        role: "standby",
        reason: "pinned_remote",
        mode: "pinned",
        epoch: 2,
        activeHostInstanceId: "peer-studio",
        activeHostLabel: "Studio Outpost",
        detail: "Pinned to Studio Outpost",
      },
    };
    const remoteSnap = makeDryRunSnapshot({
      project: remoteProject,
      issueId: "rem-1",
      issueKey: "#10",
      issueTitle: "Remote canary",
      withLastTick: true,
    });
    const factoryDeliveryLoop = vi.fn(async (cmd: FactoryDeliveryLoopCommand) => ({
      ...remoteSnap,
      config: { ...remoteSnap.config, mode: cmd.action === "set_mode" ? cmd.mode : remoteSnap.config.mode },
    }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [remoteProject]),
      readFactoryProject: vi.fn(async () => makeProjection(remoteProject, [])),
      readFactoryLocalItems: vi.fn(async () => []),
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
      factoryDeliveryLoop,
      readFactoryFederationPolicies: vi.fn(async () => ({
        repositories: { [remoteRepoKey]: fedSummary },
      })),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(remoteProject)),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const viewbar = await screen.findByRole("navigation", { name: "Factory" });
    await act(async () => {
      fireEvent.click(within(viewbar).getByRole("tab", { name: /Backlog/i }));
    });
    const plan = await screen.findByTestId("factory-dry-run-plan");
    await waitFor(() => {
      expect(plan).toHaveTextContent("Studio Outpost");
    });

    await act(async () => {
      fireEvent.click(within(plan).getByRole("button", { name: /Go live/i }));
    });
    const confirmDialog = await screen.findByRole("dialog", { name: /Switch remote-app to Live/i });
    expect(confirmDialog).toHaveTextContent("Studio Outpost");

    await act(async () => {
      fireEvent.click(within(confirmDialog).getByTestId("factory-go-live-confirm"));
    });
    await waitFor(() => {
      expect(factoryDeliveryLoop).toHaveBeenCalledWith({
        action: "set_mode",
        projectKey: remoteProject.key,
        mode: "live",
      });
    });

    // Switch to Queue to inspect the Go-live ActionReceipt: ownerLabel must also be "Studio Outpost"!
    await act(async () => {
      fireEvent.click(within(viewbar).getByRole("tab", { name: /Queue/i }));
    });
    const receiptPane = await screen.findByTestId("factory-receipt-pane");
    expect(receiptPane).toHaveTextContent("Studio Outpost");
    expect(receiptPane).not.toHaveTextContent("Idle Peer");
  });
});
