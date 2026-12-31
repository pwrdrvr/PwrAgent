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
  FactoryEvidenceSnapshot,
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { FactoryBacklogView } from "../FactoryBacklogView";
import { useFactoryDeliveryLoops } from "../useFactoryDeliveryLoops";
import { FactoryKanbanView } from "../FactoryKanbanView";
import { FactoryLocalDrawer } from "../FactoryLocalDrawer";
import { FactoryLocalAutopilotPanel } from "../FactoryPolicyPanel";
import { FactoryProofStrip } from "../FactoryProofStrip";
import { FactoryQueueRail } from "../FactoryQueueView";
import { FactoryTimelineView } from "../FactoryTimelineView";
import { FactoryWindow } from "../FactoryWindow";
import { localItemToFactoryRow } from "../factory-board";
import { buildFactoryQueueItem, partitionFactoryQueue } from "../factory-queue-model";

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

const harborRemoteProject: FactoryProjectOption = {
  key: "repo:github.com/pwrdrvr/harbor",
  label: "harbor",
  path: "",
  repositoryKey: "github.com/pwrdrvr/harbor",
  origin: { owner: "pwrdrvr", repository: "harbor" },
  tracked: true,
  remoteOnly: true,
  peers: [
    { instanceId: "peer-lab", instanceLabel: "Lab Outpost", status: "connected" },
  ],
};

function makePr(overrides: Partial<FactoryPullRequestProjection> & { number: number; title: string }): FactoryPullRequestProjection {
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

function makeProjection(project: FactoryProjectOption, pullRequests: FactoryPullRequestProjection[]): FactoryProjectProjection {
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
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt: NOW,
  };
}

function makeLocalItem(overrides: Partial<FactoryLocalItem> = {}): FactoryLocalItem {
  const key = overrides.key ?? "thread:codex:thread-local-1";
  return {
    key,
    projectKey: pwrAgntProject.key,
    projectLabel: pwrAgntProject.label,
    threadId: "thread-local-1",
    backend: "codex",
    threadRef: "pwragent://thread/codex/thread-local-1",
    title: "Retry canceled imports without losing progress",
    branch: "feature/import-retry",
    baseBranch: "main",
    detached: false,
    lastActivityAt: NOW - 60_000,
    agentRunning: false,
    workflowId: "pr-late",
    workflowName: "Reviewed PR",
    prMode: "late",
    git: {
      dirtyFiles: 0,
      untrackedFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
      baseBehindCommitCount: 0,
      isBehindBase: false,
    },
    review: {
      status: "clean",
      open: 0,
      rounds: 1,
      headOid: HEAD_OID(101),
    },
    plan: [
      {
        step: { id: "commit", kind: "commit", label: "Commit", gate: "auto" },
        phase: "pre_pr",
        status: "done",
        subLabel: "Verified at HEAD",
      },
      {
        step: { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask" },
        phase: "pre_pr",
        status: "current",
        subLabel: "Ready to open",
      },
    ],
    badges: [],
    disposition: {
      lane: "needs_you",
      reasonRank: 1,
      pill: "Open PR",
      pillKind: "decision",
      reasonLine: "Ready to open PR",
      auto: false,
      nextStep: {
        step: { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask" },
        phase: "pre_pr",
        status: "current",
        subLabel: "Ready to open",
      },
    },
    ...overrides,
  };
}

function reviewedLocalItem(overrides: Partial<FactoryLocalItem>): FactoryLocalItem {
  const item = makeLocalItem(overrides);
  const approval = { headOid: HEAD_OID(101), baseOid: BASE_OID, policyKey: "c".repeat(64) };
  item.worktreePath = "/work/import-retry";
  item.headOid = approval.headOid;
  item.git.baseTipCommit = approval.baseOid;
  item.policyKey = approval.policyKey;
  item.run = {
    backend: item.backend, threadId: item.threadId, workflowId: item.workflowId, resumedGates: [], updatedAt: NOW,
    done: [
      { ...approval, stepId: "review", at: NOW, reviewedHeadOid: approval.headOid, reviewId: "review-1" },
      { ...approval, stepId: "verify", at: NOW, verification: {
        commands: [{ command: "pnpm test", exitCode: 0, outputDigest: "digest" }], signature: "sig", claimId: "claim",
      } },
    ],
    log: [],
  };
  return item;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Factory pilot walkthrough fixes (Bugs 1–8)", () => {
  it("Bug 1 [P0]: aggregates tracker intake across ALL tracked projects under All tracked", async () => {
    const pwrAgntLoop: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: true,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: true, atlassian: false },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key, { linearTeamKey: "PWR" }),
        enrolled: true,
        mode: "live",
      },
      issues: [
        {
          id: "gh-77",
          key: "#77",
          title: "Add keyboard support to the retry dialog",
          source: "github",
          kind: "issue",
          state: "todo",
          labels: ["factory"],
          updatedAt: NOW - 20_000,
          blockedBy: [],
          preflightStatus: "none",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ],
    };

    const docsLoop: FactoryDeliveryLoopSnapshot = {
      projectKey: docsProject.key,
      linearConnected: false,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: false, atlassian: false },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(docsProject.key),
        enrolled: true,
        mode: "live",
      },
      issues: [
        {
          id: "gh-155",
          key: "#155",
          title: "Docs-only intake marker",
          source: "github",
          kind: "issue",
          state: "todo",
          labels: ["factory"],
          updatedAt: NOW - 10_000,
          blockedBy: [],
          preflightStatus: "none",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ],
    };

    const deliveryLoopSpy = vi.fn(async (cmd: FactoryDeliveryLoopCommand): Promise<FactoryDeliveryLoopSnapshot> => {
      if (cmd.projectKey === docsProject.key) return docsLoop;
      return pwrAgntLoop;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, docsProject]),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) =>
        makeProjection(req.projectKey === docsProject.key ? docsProject : pwrAgntProject, []),
      ),
      readFactoryLocalItems: vi.fn(async () => []),
      factoryAutopilot: vi.fn(async (req: { projectKey: string }) =>
        makeAutopilotSnapshot(req.projectKey === docsProject.key ? docsProject : pwrAgntProject),
      ),
      factoryDeliveryLoop: deliveryLoopSpy,
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);

    const backlogTab = await screen.findByRole("tab", { name: /^Backlog/i });
    await act(async () => {
      fireEvent.click(backlogTab);
    });

    const backlog = await screen.findByTestId("factory-backlog");
    await waitFor(() => {
      expect(within(backlog).getByText("Add keyboard support to the retry dialog")).toBeVisible();
      expect(within(backlog).getByText("Docs-only intake marker")).toBeVisible();
    });

    // Both rows are tagged with their project pill.
    const docsRow = within(backlog).getByText("Docs-only intake marker").closest(".factory-brow") as HTMLElement;
    expect(within(docsRow).getByTestId("factory-repo-pill")).toHaveTextContent("docs.pwragent.ai");

    // Backlog tab count includes BOTH repos' issues (2).
    expect(backlogTab).toHaveTextContent("2");

    // Dispatching the second project's issue targets docsProject.key.
    await act(async () => {
      fireEvent.click(within(docsRow).getByRole("button", { name: /^Dispatch$/i }));
    });
    expect(deliveryLoopSpy).toHaveBeenCalledWith(expect.objectContaining({
      action: "evaluate_tick",
      projectKey: docsProject.key,
    }));
  });

  it("Bug 2 [P0]: preserves stale pre-PR rows on refresh failure, surfaces retryable warning, and never shows Updated now", async () => {
    const localItem = makeLocalItem();
    let shouldFail = false;
    const readFactoryLocalItems = vi.fn(async () => {
      if (shouldFail) throw new Error("IPC timeout reading local worktrees");
      return [localItem];
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [
        makePr({ number: 5080, title: "Persist tracked sidebar projects" }),
      ])),
      readFactoryLocalItems,
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);

    // Initial load succeeds and shows the pre-PR row.
    const rail = await screen.findByTestId("factory-queue-rail");
    await waitFor(() => {
      expect(within(rail).getByText("Retry canceled imports without losing progress")).toBeVisible();
    });

    // Now fail the refresh of pre-PR items.
    shouldFail = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh pull requests" }));
    });

    // Stale pre-PR row MUST still be preserved!
    const warning = await screen.findByTestId("factory-prepr-read-error");
    expect(warning).toHaveAttribute("role", "alert");
    expect(warning).toHaveTextContent(/IPC timeout reading local worktrees/i);
    expect(within(rail).getByText("Retry canceled imports without losing progress")).toBeVisible();

    // Toolbar freshness MUST NOT say "Updated now" while pre-PR read failed.
    const refreshStatus = screen.getByTestId("factory-refresh-status");
    expect(refreshStatus.textContent).not.toMatch(/Updated now/i);

    // Retry recovers and clears the warning.
    shouldFail = false;
    await act(async () => {
      fireEvent.click(within(warning).getByRole("button", { name: /Retry/i }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("factory-prepr-read-error")).toBeNull();
    });
  });

  it("Bug 3 [P1]: renders the Delivery loop dry-run plan and Run dry-run action right inside Backlog", async () => {
    const onCommand = vi.fn(async () => ({ ok: true as const, snapshot: dryRunSnap }));
    const dryRunSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: true,
      githubConnected: true,
      availableTrackers: { local: true, github: true, linear: true, atlassian: false },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key, { linearTeamKey: "PWR" }),
        enrolled: true,
        mode: "dry_run",
      },
      issues: [
        {
          id: "lin-425",
          key: "PWR-425",
          title: "Persist Hide bots preference per tracked workspace scope",
          source: "linear",
          state: "todo",
          labels: ["factory"],
          updatedAt: NOW - 10_000,
          blockedBy: [],
          preflightStatus: "none",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ],
      lastTick: {
        dryRun: true,
        evaluatedAt: NOW - 30_000,
        controls: { ok: true, issuesRead: 1, errors: [] },
        tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
        cycleGroups: [],
        actions: [
          {
            issueId: "lin-425",
            issueKey: "PWR-425",
            state: "todo",
            nextState: "in_progress",
            action: "dispatch_implement",
            label: "Dispatch implement",
            dryRunLabel: "Would dispatch implement",
            reason: "Ready in Todo within WIP cap",
            deferredByTickCap: false,
            disarmAutoMerge: false,
            nextAttempts: createEmptyDeliveryLoopAttempts(),
            quotedUntrustedComments: [],
            blockedByKeys: [],
          },
        ],
      },
    };

    render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopSnapshot={dryRunSnap}
        deliveryLoopProject={pwrAgntProject}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );

    const plan = screen.getByTestId("factory-dry-run-plan");
    expect(plan).toHaveTextContent(/1\s*would dispatch/i);
    expect(within(plan).getByText(/PWR-425/)).toBeVisible();
    expect(within(plan).getByText(/Would dispatch/i)).toBeVisible();

    await act(async () => {
      fireEvent.click(within(plan).getByRole("button", { name: /Re-run/i }));
    });
    expect(onCommand).toHaveBeenCalledWith({
      action: "evaluate_tick",
      projectKey: pwrAgntProject.key,
      dryRunOverride: true,
    });
  });

  it("Bug 5 [P1]: labels federated pre-PR rows and proof with their owning host in Board and Drawer", () => {
    const peerItem = makeLocalItem({
      key: "thread:peer-lab:codex:remote-1",
      projectKey: harborRemoteProject.key,
      projectLabel: harborRemoteProject.label,
      title: "Refresh the Outpost index after a reconnect",
      branch: "feature/refresh-outpost",
      peer: { instanceId: "peer-lab", instanceLabel: "Lab Outpost" },
      disposition: {
        lane: "pre_pr",
        reasonRank: 2,
        pill: "/review",
        pillKind: "paused",
        reasonLine: "Commit done · waiting for /review",
        auto: false,
        nextStep: {
          step: { id: "review", kind: "review", label: "/review", gate: "pause" },
          phase: "pre_pr",
          status: "current",
          subLabel: "Ready for review",
        },
      },
    });

    const { unmount } = render(
      <FactoryKanbanView
        rows={[localItemToFactoryRow(peerItem)]}
        onSelect={() => undefined}
      />,
    );
    expect(screen.getByText("Lab Outpost · pre-PR")).toBeVisible();
    expect(screen.queryByText("Local · pre-PR")).toBeNull();
    unmount();

    render(
      <FactoryLocalDrawer
        item={peerItem}
        showRepo={false}
        snippets={[]}
        skills={[]}
        drawerRef={{ current: null }}
        titleRef={{ current: null }}
        onClose={() => undefined}
        onOpenThread={() => undefined}
        onEditWorkflow={() => undefined}
        onAdvanceStep={() => undefined}
      />,
    );
    expect(screen.getByText("Lab Outpost branch status")).toBeVisible();
    expect(screen.getByText("Lab Outpost branch · not pushed")).toBeVisible();
    expect(screen.queryByText("Local branch status")).toBeNull();
    expect(screen.queryByText("Local branch · not pushed")).toBeNull();
  });

  it("Bug 6 [P1]: retains a durable accepted-action receipt after Open PR and Start next chunk instead of jumping to an unrelated PR", async () => {
    const openPrLocal = reviewedLocalItem({
      key: "thread:codex:thread-open-pr",
      threadId: "thread-open-pr",
      threadRef: "pwragent://thread/codex/thread-open-pr",
      title: "Retry canceled imports without losing progress",
    });
    const continuationLocal = makeLocalItem({
      key: "thread:codex:thread-cont",
      threadId: "thread-cont",
      threadRef: "pwragent://thread/codex/thread-cont",
      title: "Ship the remaining import recovery chunks",
      branch: "feature/import-chunks",
      disposition: {
        lane: "needs_you",
        reasonRank: 1,
        pill: "PR #5281 merged",
        pillKind: "decision",
        reasonLine: "PR #5281 merged · Start next chunk",
        auto: false,
      },
      continuation: {
        status: "ready",
        trigger: "plan_steps",
        mergedPr: {
          prKey: "github.com/pwrdrvr/PwrAgnt#5281",
          prNumber: 5281,
          prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/5281",
        },
        loopEnabled: true,
        waveCount: 1,
        autoEligible: false,
      },
    });

    let activeLocals: FactoryLocalItem[] = [openPrLocal, continuationLocal];
    const openThread = vi.fn(async () => undefined);

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [
        makePr({ number: 5080, title: "Unrelated ready PR" }),
      ])),
      readFactoryLocalItems: vi.fn(async () => activeLocals),
      advanceFactoryLocalStep: vi.fn(async () => {
        // Simulate projection lag: local item vanishes before PR #5290 appears in GitHub inventory.
        activeLocals = [continuationLocal];
        return {
          ok: true as const,
          action: "opened_pr",
          prNumber: 5290,
          prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/5290",
        };
      }),
      controlFactoryThreadContinuation: vi.fn(async () => {
        activeLocals = [];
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
      openFactoryThread: openThread,
    });

    render(<FactoryWindow />);

    const rail = await screen.findByTestId("factory-queue-rail");
    // 6a: Select openPrLocal and click Open PR.
    const openPrRowBtn = await within(rail).findByRole("button", { name: /Retry canceled imports/i });
    await act(async () => {
      fireEvent.click(openPrRowBtn);
    });
    const drawer = await screen.findByTestId("factory-local-drawer");
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("button", { name: /^Approve ready PR at /i }));
    });

    // Must show the accepted-action receipt, NOT jump to Unrelated ready PR (#5080)!
    const openPrReceipt = await screen.findByTestId("factory-receipt-pane");
    expect(openPrReceipt).toHaveTextContent(/#5290/);
    expect(within(openPrReceipt).getByRole("button", { name: /Open thread/i })).toBeVisible();
    expect(screen.queryByRole("heading", { name: /Unrelated ready PR/i })).toBeNull();

    // 6b: Select continuationLocal and click Start next chunk.
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: /Ship the remaining import recovery chunks/i }));
    });
    const contBtn = await screen.findByTestId("factory-continuation-start");
    await act(async () => {
      fireEvent.click(contBtn);
    });

    const contReceipt = await screen.findByTestId("factory-receipt-pane");
    expect(contReceipt).toHaveTextContent(/#5281/);
    await act(async () => {
      fireEvent.click(within(contReceipt).getByRole("button", { name: /Open thread/i }));
    });
    expect(openThread).toHaveBeenCalledWith(continuationLocal.threadRef);
  });

  it("Bug 7 [P2]: bounds long failing check identifiers inside FactoryProofStrip CI tile", () => {
    const receipts = Array.from({ length: 32 }, (_, idx) => ({
      kind: "integration" as const,
      name: `integration / ${"UnbrokenCheckName".repeat(6)}-${idx + 1}`,
      source: "github" as const,
      status: "failed" as const,
      required: true,
    }));
    const evidence: FactoryEvidenceSnapshot = {
      pullRequest: makePr({ number: 1, title: "Synchronize translated fixtures" }),
      revision: { headOid: HEAD_OID(1), baseOid: BASE_OID },
      revisionState: "current",
      ci: "failed",
      review: "absent",
      reviewCoverage: "complete",
      candidate: { kind: "none" },
      receipts,
      digest: "ev-long-checks",
    };
    const item = buildFactoryQueueItem({
      projectKey: pwrAgntProject.key,
      projectLabel: pwrAgntProject.label,
      row: {
        key: "github:repo:1",
        title: "Synchronize translated fixtures",
        context: "#1 · Pull request",
        lane: "Needs you",
        reason: "Checks failed",
        pr: evidence.pullRequest,
        evidence,
      },
      evidence,
    });

    render(<FactoryProofStrip item={item} />);
    const ciTile = screen.getByTestId("factory-ci-tile");
    expect(ciTile).toHaveTextContent("32 failed");
    expect(ciTile).toHaveTextContent(/\+31 more/i);
    // Must stay bounded instead of printing 4 unbroken 120-char names verbatim.
    expect((ciTile.textContent ?? "").length).toBeLessThan(120);
  });

  it("Bug 8 [P2]: announces a rejected peer policy change exactly once inside the open Policy overlay", async () => {
    const rejectionMessage = "Lab Outpost disconnected before the change was acknowledged.";
    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [harborRemoteProject]),
      readFactoryProject: vi.fn(async () => makeProjection(harborRemoteProject, [])),
      readFactoryLocalItems: vi.fn(async () => []),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(harborRemoteProject)),
      readFactoryFederationPolicies: vi.fn(async () => ({
        repositories: {
          "github.com/pwrdrvr/harbor": {
            repositoryKey: "github.com/pwrdrvr/harbor",
            hosts: [
              {
                instanceId: "peer-lab",
                instanceLabel: "Lab Outpost",
                isLocal: false,
                status: "connected",
                ownerProjectKey: "directory:/srv/harbor",
                hasCheckout: true,
                supportsRemotePolicy: true,
                canTogglePolicy: true,
                repoPolicyFound: false,
                effectiveMode: "semi_auto",
              },
            ],
            authority: {
              mode: "pinned",
              role: "standby",
              epoch: 7,
              detail: "Lab Outpost owns autonomous merges for this repo.",
            },
            assignment: {
              mode: "pinned",
              hostInstanceId: "peer-lab",
              hostLabel: "Lab Outpost",
              epoch: 7,
            },
          },
        },
      })),
      setFactoryPeerAutopilotMode: vi.fn(async () => {
        throw new Error(rejectionMessage);
      }),
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);

    const autopilotPill = await screen.findByTestId("factory-autopilot-pill");
    await act(async () => {
      fireEvent.click(autopilotPill);
    });

    const peerRow = await screen.findByTestId("factory-peer-policy-peer-lab");
    await act(async () => {
      fireEvent.click(within(peerRow).getByRole("radio", { name: "Observe" }));
    });

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert").filter((el) => el.textContent?.includes(rejectionMessage));
      expect(alerts).toHaveLength(1);
    });

    // Also verify the Policy panel Delivery loop copy is not Linear-only (Bug 4).
    const slideover = screen.getByTestId("factory-policy-slideover");
    expect(within(slideover).queryByText(/Linear intake and WIP now live in/i)).toBeNull();
  });

  it("Bug 4 UI copy: FactoryLocalAutopilotPanel describes multi-source Delivery loop intake", () => {
    render(
      <FactoryLocalAutopilotPanel
        projects={[pwrAgntProject]}
        selectedProject={pwrAgntProject}
        snapshot={makeAutopilotSnapshot(pwrAgntProject)}
        onSelectProject={() => undefined}
        onUpdateLocalPolicy={() => undefined}
        onOpenBacklog={() => undefined}
      />,
    );
    expect(screen.queryByText(/Linear intake and WIP now live in/i)).toBeNull();
    expect(screen.getByText(/GitHub Issues/i)).toBeVisible();
  });
});

describe("PR #5268 review findings regressions", () => {
  it("Finding 1 [P1]: re-fetches in-flight delivery-loop snapshots whose prior effect run cleaned up before resolving", async () => {
    let resolveFirstDocs!: (snap: FactoryDeliveryLoopSnapshot) => void;
    let docsCalls = 0;
    const pwrSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: true,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: defaultFactoryDeliveryLoopConfig(pwrAgntProject.key, { linearTeamKey: "PWR" }),
      issues: [],
    };
    const docsSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: docsProject.key,
      linearConnected: false,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: defaultFactoryDeliveryLoopConfig(docsProject.key),
      issues: [],
    };

    const command = vi.fn((cmd: FactoryDeliveryLoopCommand) => {
      if (cmd.projectKey === docsProject.key) {
        docsCalls += 1;
        if (docsCalls === 1) {
          return new Promise<FactoryDeliveryLoopSnapshot>((resolve) => {
            resolveFirstDocs = resolve;
          });
        }
        return Promise.resolve(docsSnap);
      }
      return Promise.resolve(pwrSnap);
    });

    function Harness(props: { teamByProject: Record<string, string | undefined> }) {
      const state = useFactoryDeliveryLoops({
        command,
        projectKeys: [pwrAgntProject.key, docsProject.key],
        linearTeamByProject: props.teamByProject,
        refreshNonce: 0,
        refreshOnSync: true,
      });
      return (
        <div data-testid="loaded-keys">
          {state.snapshots.map((s) => s.projectKey).join(",")}
        </div>
      );
    }

    const view = render(<Harness teamByProject={{}} />);
    // Wait until first batch dispatches both snapshots; docsProject is still in flight.
    await waitFor(() => {
      expect(docsCalls).toBe(1);
    });

    // Mutate teamSignature for pwrAgntProject while docsProject's first IPC is still in flight.
    view.rerender(<Harness teamByProject={{ [pwrAgntProject.key]: "PWR" }} />);

    // Now let the superseded first docsProject request resolve (discarded by session check).
    await act(async () => {
      resolveFirstDocs(docsSnap);
    });

    // docsProject must NOT be stranded; the second effect run must re-fetch and commit it.
    await waitFor(() => {
      expect(screen.getByTestId("loaded-keys")).toHaveTextContent(docsProject.key);
    });
  });

  it("Finding 2 [P1]: renders accepted-action receipt in Board drawer with data-drawer=true and updates selection on materialization", async () => {
    const openPrLocal = reviewedLocalItem({
      key: "thread:codex:thread-board-pr",
      threadId: "thread-board-pr",
      threadRef: "pwragent://thread/codex/thread-board-pr",
      title: "Board local open PR flow",
    });
    let activeLocals: FactoryLocalItem[] = [openPrLocal];
    let activePrs: FactoryPullRequestProjection[] = [];

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject]),
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, activePrs)),
      readFactoryLocalItems: vi.fn(async () => activeLocals),
      advanceFactoryLocalStep: vi.fn(async () => {
        activeLocals = [];
        return {
          ok: true as const,
          action: "opened_pr",
          prNumber: 5301,
          prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/5301",
        };
      }),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(pwrAgntProject)),
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);

    // Switch to Board -> Kanban and click the pre-PR card.
    const boardTab = await screen.findByRole("tab", { name: /^Board/i });
    await act(async () => {
      fireEvent.click(boardTab);
    });
    const cardBtn = await screen.findByRole("button", { name: /Board local open PR flow/i });
    await act(async () => {
      fireEvent.click(cardBtn);
    });

    const drawer = await screen.findByTestId("factory-local-drawer");
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("button", { name: /^Approve ready PR at /i }));
    });

    // Receipt must appear in the Board drawer AND keep data-drawer="true" on the Board workspace.
    const receipt = await screen.findByTestId("factory-accepted-action-receipt");
    expect(receipt).toHaveTextContent(/#5301/);
    const workspace = receipt.closest(".factory-board-v3__workspace") as HTMLElement;
    expect(workspace).toHaveAttribute("data-drawer", "true");

    // Once PR #5301 materializes on refresh, Board drawer transitions to PR #5301 instead of closing.
    activePrs = [makePr({ number: 5301, title: "Board local open PR flow" })];
    await act(async () => {
      fireEvent.click(within(receipt).getByRole("button", { name: /^Refresh$/i }));
    });
    const prDrawer = await screen.findByTestId("factory-decision-drawer");
    expect(within(prDrawer).getByText("#5301")).toBeVisible();
  });

  it("Finding 3 [P2]: displays Workflow Library save errors while inside the library subview in Policy overlay", async () => {
    const saveError = "Workflow preset validation failed on disk.";
    render(
      <FactoryLocalAutopilotPanel
        projects={[pwrAgntProject]}
        selectedProject={pwrAgntProject}
        snapshot={makeAutopilotSnapshot(pwrAgntProject)}
        error={saveError}
        workflowLibrary={{ workflows: [], snippets: [], assignments: {} }}
        onSaveWorkflowLibrary={vi.fn(async () => undefined)}
        onSelectProject={() => undefined}
        onUpdateLocalPolicy={() => undefined}
        onOpenBacklog={() => undefined}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Library$/i }));
    });

    const wrap = screen.getByTestId("factory-workflow-library-wrap");
    const alerts = within(wrap).getAllByRole("alert").filter((el) => el.textContent?.includes(saveError));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toBeVisible();
  });

  it("Finding 4 [P2]: surfaces error feedback in Backlog when Run dry-run fails", async () => {
    const dryRunSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key),
        enrolled: true,
        mode: "dry_run",
      },
      issues: [],
    };
    const onCommand = vi.fn(async () => ({
      ok: false as const,
      error: "GitHub rate limit exceeded during dry-run evaluation.",
    }));

    render(
      <FactoryBacklogView
        scope={pwrAgntProject.key}
        projects={[pwrAgntProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopSnapshot={dryRunSnap}
        deliveryLoopProject={pwrAgntProject}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-backlog-run-dry-run"));
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/GitHub rate limit exceeded during dry-run evaluation/i);
  });

  it("Finding 5 [P2]: resets prePrReadState when the last tracked project is untracked", async () => {
    const readLocals = vi.fn(async () => {
      throw new Error("Transient pre-PR failure before untrack");
    });
    const listProjects = vi.fn()
      .mockResolvedValueOnce([pwrAgntProject])
      .mockResolvedValue([{ ...pwrAgntProject, tracked: false }]);

    vi.stubGlobal("pwragent", {
      listFactoryProjects: listProjects,
      readFactoryProject: vi.fn(async () => makeProjection(pwrAgntProject, [])),
      readFactoryLocalItems: readLocals,
      factoryAutopilot: vi.fn(async (req: { action: string }) => {
        if (req.action === "set_project_tracking") return { ok: true };
        return makeAutopilotSnapshot(pwrAgntProject);
      }),
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);

    // Initial pre-PR read fails and surfaces the warning.
    await screen.findByTestId("factory-prepr-read-error");

    // Open scope popover and untrack the last project.
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-scope"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("factory-scope-untrack"));
    });

    // With 0 tracked projects, the stale pre-PR warning must clear completely.
    await waitFor(() => {
      expect(screen.queryByTestId("factory-prepr-read-error")).toBeNull();
    });
    expect(screen.getByTestId("factory-refresh-status").textContent).not.toMatch(/Pre-PR/i);
  });

  it("Finding 6 [P2]: passes explicit projectKey to the Linear scope command when primary snapshot is missing", async () => {
    const docsSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: docsProject.key,
      linearConnected: true,
      githubConnected: false,
      availableTrackers: { local: true, github: false, linear: true, atlassian: false },
      liveExecutionAvailable: true,
      config: {
        ...defaultFactoryDeliveryLoopConfig(docsProject.key, { linearTeamKey: "DOC" }),
        enrolled: true,
        mode: "live",
      },
      issues: [],
    };
    const onDeliveryLoopCommand = vi.fn(async () => ({ ok: true as const, snapshot: docsSnap }));

    render(
      <FactoryBacklogView
        scope="all"
        projects={[pwrAgntProject, docsProject]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopSnapshots={[docsSnap]}
        deliveryLoopProject={pwrAgntProject}
        onDeliveryLoopCommand={onDeliveryLoopCommand}
        onOpenThread={() => undefined}
      />,
    );

    const teamInput = screen.getByLabelText("Linear team");
    await act(async () => {
      fireEvent.change(teamInput, { target: { value: "DOCS2" } });
      fireEvent.keyDown(teamInput, { key: "Enter" });
    });

    expect(onDeliveryLoopCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Whole team" }));
    expect(onDeliveryLoopCommand).toHaveBeenCalledWith({
      action: "set_linear_scope", projectKey: docsProject.key, linearTeamKey: "DOCS2", linearProjectId: null,
    });
  });

  it("Finding 7 [P3]: Timeline left-axis summary labels federated pre-PR rows with their owning host instead of 'local'", () => {
    const peerItem = makeLocalItem({
      key: "thread:peer-lab:codex:timeline-1",
      projectKey: harborRemoteProject.key,
      projectLabel: harborRemoteProject.label,
      title: "Sync peer telemetry",
      peer: { instanceId: "peer-lab", instanceLabel: "Lab Outpost" },
    });

    render(
      <FactoryTimelineView
        rows={[localItemToFactoryRow(peerItem)]}
        observedAt={NOW}
        onSelect={() => undefined}
        onOpenThread={() => undefined}
      />,
    );

    const axisLeft = screen.getByTestId("factory-timeline-axis-left");
    expect(axisLeft.textContent).toMatch(/Lab Outpost/);
    expect(axisLeft.textContent?.toLowerCase()).not.toContain("local");
  });
});

describe("Factory audit findings (DST, MBT, scaling, and parity)", () => {
  it("Audit 1a [DST]: stale in-flight snapshot read does not overwrite a newer runCommandResult mutation", async () => {
    let resolveInitialRead!: (snap: FactoryDeliveryLoopSnapshot) => void;
    const staleSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: { ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key), enrolled: true, mode: "dry_run" },
      issues: [],
    };
    const liveSnap: FactoryDeliveryLoopSnapshot = {
      ...staleSnap,
      config: { ...staleSnap.config, mode: "live" },
    };

    const command = vi.fn((req: FactoryDeliveryLoopCommand) => {
      if (req.action === "snapshot") {
        return new Promise<FactoryDeliveryLoopSnapshot>((resolve) => {
          resolveInitialRead = resolve;
        });
      }
      return Promise.resolve(liveSnap);
    });

    let capturedRun: ((cmd: FactoryDeliveryLoopCommand) => Promise<unknown>) | undefined;
    function Harness() {
      const state = useFactoryDeliveryLoops({
        command,
        projectKeys: [pwrAgntProject.key],
        refreshNonce: 0,
      });
      capturedRun = state.runCommandResult;
      return (
        <div data-testid="loop-mode">
          {state.snapshotsByProject[pwrAgntProject.key]?.config.mode ?? "none"}
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));

    // User switches loop to Live while initial snapshot read is still in flight.
    await act(async () => {
      await capturedRun!({ action: "set_mode", projectKey: pwrAgntProject.key, mode: "live" });
    });
    expect(screen.getByTestId("loop-mode")).toHaveTextContent("live");

    // Stale initial snapshot read resolves afterwards — must NOT overwrite "live" back to "dry_run".
    await act(async () => {
      resolveInitialRead(staleSnap);
      await Promise.resolve();
    });
    expect(screen.getByTestId("loop-mode")).toHaveTextContent("live");
  });

  it("Audit 1b [DST]: overlapping runCommandResult calls keep busy true until both finish and fence stale responses", async () => {
    let resolveCmd1!: (snap: FactoryDeliveryLoopSnapshot) => void;
    let resolveCmd2!: (snap: FactoryDeliveryLoopSnapshot) => void;
    const baseSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: { ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key), enrolled: true, mode: "dry_run" },
      issues: [],
    };
    const snap1: FactoryDeliveryLoopSnapshot = { ...baseSnap, config: { ...baseSnap.config, mode: "dry_run" } };
    const snap2: FactoryDeliveryLoopSnapshot = { ...baseSnap, config: { ...baseSnap.config, mode: "live" } };

    let cmdCalls = 0;
    const command = vi.fn((req: FactoryDeliveryLoopCommand) => {
      if (req.action === "snapshot") return Promise.resolve(baseSnap);
      cmdCalls += 1;
      if (cmdCalls === 1) return new Promise<FactoryDeliveryLoopSnapshot>((resolve) => { resolveCmd1 = resolve; });
      return new Promise<FactoryDeliveryLoopSnapshot>((resolve) => { resolveCmd2 = resolve; });
    });

    let capturedRun: ((cmd: FactoryDeliveryLoopCommand) => Promise<unknown>) | undefined;
    function Harness() {
      const state = useFactoryDeliveryLoops({
        command,
        projectKeys: [pwrAgntProject.key],
        refreshNonce: 0,
      });
      capturedRun = state.runCommandResult;
      return (
        <div>
          <span data-testid="loop-mode">{state.snapshotsByProject[pwrAgntProject.key]?.config.mode ?? "none"}</span>
          <span data-testid="loop-busy">{state.busy ? "busy" : "idle"}</span>
        </div>
      );
    }

    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId("loop-mode")).toHaveTextContent("dry_run"));

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    act(() => {
      p1 = capturedRun!({ action: "set_mode", projectKey: pwrAgntProject.key, mode: "dry_run" });
      p2 = capturedRun!({ action: "set_mode", projectKey: pwrAgntProject.key, mode: "live" });
    });
    expect(screen.getByTestId("loop-busy")).toHaveTextContent("busy");

    // Newer command #2 finishes first -> mode becomes live, busy MUST remain true while #1 is still in flight.
    await act(async () => {
      resolveCmd2(snap2);
      await p2;
    });
    expect(screen.getByTestId("loop-mode")).toHaveTextContent("live");
    expect(screen.getByTestId("loop-busy")).toHaveTextContent("busy");

    // Older command #1 finishes last -> must NOT overwrite mode back to dry_run, and busy now returns to idle.
    await act(async () => {
      resolveCmd1(snap1);
      await p1;
    });
    expect(screen.getByTestId("loop-mode")).toHaveTextContent("live");
    expect(screen.getByTestId("loop-busy")).toHaveTextContent("idle");
  });

  it("Audit 1c [MBT]: removing a project prunes its cached snapshot from snapshotsByProject", async () => {
    const docsSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: docsProject.key,
      linearConnected: false,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: { ...defaultFactoryDeliveryLoopConfig(docsProject.key), enrolled: true, mode: "live" },
      issues: [],
    };
    const pwrSnap: FactoryDeliveryLoopSnapshot = {
      projectKey: pwrAgntProject.key,
      linearConnected: false,
      githubConnected: true,
      liveExecutionAvailable: true,
      config: { ...defaultFactoryDeliveryLoopConfig(pwrAgntProject.key), enrolled: true, mode: "dry_run" },
      issues: [],
    };
    const command = vi.fn(async (req: FactoryDeliveryLoopCommand) => (
      req.projectKey === docsProject.key ? docsSnap : pwrSnap
    ));

    function Harness(props: { projectKeys: string[] }) {
      const state = useFactoryDeliveryLoops({
        command,
        projectKeys: props.projectKeys,
        refreshNonce: 0,
      });
      return <div data-testid="docs-cached">{state.snapshotsByProject[docsProject.key] ? "present" : "absent"}</div>;
    }

    const { rerender } = render(<Harness projectKeys={[pwrAgntProject.key, docsProject.key]} />);
    await waitFor(() => expect(screen.getByTestId("docs-cached")).toHaveTextContent("present"));

    rerender(<Harness projectKeys={[pwrAgntProject.key]} />);
    await waitFor(() => expect(screen.getByTestId("docs-cached")).toHaveTextContent("absent"));
  });

  it("Audit 2 [MBT]: switching scope to another repo does not let an out-of-scope accepted-action receipt hijack its Queue drawer", async () => {
    const repoALocal = reviewedLocalItem({
      key: "thread:codex:scope-receipt-a",
      projectKey: pwrAgntProject.key,
      projectLabel: pwrAgntProject.label,
      title: "Repo A local change",
      branch: "feat/repo-a",
    });
    const repoBPr = makePr({ number: 702, title: "Repo B ready PR" });
    const projectionsByKey: Record<string, FactoryProjectProjection> = {
      [pwrAgntProject.key]: makeProjection(pwrAgntProject, []),
      [docsProject.key]: makeProjection(docsProject, [repoBPr]),
    };
    let locals: FactoryLocalItem[] = [repoALocal];

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [pwrAgntProject, docsProject]),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) => projectionsByKey[req.projectKey]!),
      readFactoryLocalItems: vi.fn(async () => locals),
      advanceFactoryLocalStep: vi.fn(async () => {
        locals = [];
        return {
          ok: true as const,
          action: "opened_pr",
          prNumber: 909,
          prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/909",
        };
      }),
      factoryAutopilot: vi.fn(async (req: { projectKey: string }) => (
        makeAutopilotSnapshot(req.projectKey === docsProject.key ? docsProject : pwrAgntProject)
      )),
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);
    const rowA = await screen.findByRole("button", { name: /Repo A local change/i });
    await act(async () => { fireEvent.click(rowA); });

    const openBtn = await screen.findByRole("button", { name: /^Approve ready PR at /i });
    await act(async () => { fireEvent.click(openBtn); });
    await screen.findByTestId("factory-receipt-pane");

    // Switch scope to docs.pwragent.ai (Repo B) — Repo A's receipt must NOT hijack Docs's Queue drawer!
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => {
      const filter = screen.getByTestId("factory-scope-filter");
      fireEvent.change(filter, { target: { value: "docs.pwragent.ai" } });
      fireEvent.keyDown(filter, { key: "Enter" });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("factory-receipt-pane")).toBeNull();
    });
    expect(within(screen.getByRole("complementary")).getByText(/Repo B ready PR/)).toBeInTheDocument();
  });

  it("Audit 3 [MBT]: untracking one project prunes its stale pre-PR items before a subsequent read failure", async () => {
    const docsLocal = makeLocalItem({
      key: "thread:codex:docs-only-branch",
      projectKey: docsProject.key,
      projectLabel: docsProject.label,
      title: "Docs-only unpushed branch",
    });
    let tracked = [pwrAgntProject, docsProject];
    const projectionsByKey: Record<string, FactoryProjectProjection> = {
      [pwrAgntProject.key]: makeProjection(pwrAgntProject, [makePr({ number: 801, title: "PwrAgnt PR" })]),
      [docsProject.key]: makeProjection(docsProject, []),
    };
    let readCall = 0;

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => tracked.map((p) => ({ ...p }))),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) => projectionsByKey[req.projectKey]!),
      readFactoryLocalItems: vi.fn(async () => {
        readCall += 1;
        if (readCall === 1) return [docsLocal];
        throw new Error("Git worktree scan timed out");
      }),
      factoryAutopilot: vi.fn(async (req: { action: string; projectKey: string; tracked?: boolean }) => {
        if (req.action === "set_project_tracking") {
          if (req.tracked === false) {
            tracked = tracked.map((p) => (p.key === req.projectKey ? { ...p, tracked: false } : p));
          }
          return { ok: true };
        }
        return makeAutopilotSnapshot(req.projectKey === docsProject.key ? docsProject : pwrAgntProject);
      }),
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);
    await screen.findByRole("button", { name: /Docs-only unpushed branch/i });

    // Open scope popover and untrack docs.pwragent.ai while PwrAgnt stays tracked (with 0 pre-PR items).
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop tracking docs.pwragent.ai" }));
    });

    // After untracking Docs and failing the refresh for PwrAgnt, the banner must NOT falsely
    // claim cached pre-PR rows are being shown from Docs.
    const banner = await screen.findByTestId("factory-prepr-read-error");
    expect(banner.textContent).not.toMatch(/Showing cached pre-PR rows/i);
  });

  it("Audit 4 [Scaling]: window focus with metadata-only project list updates does not double-fire readFactoryLocalItems", async () => {
    const readLocalSpy = vi.fn(async () => []);
    const projectionsByKey: Record<string, FactoryProjectProjection> = {
      [pwrAgntProject.key]: makeProjection(pwrAgntProject, [makePr({ number: 811, title: "PwrAgnt PR" })]),
      [docsProject.key]: makeProjection(docsProject, []),
    };
    let listCall = 0;

    vi.stubGlobal("pwragent", {
      // Simulate peer status metadata changing on each relist while tracked project keys stay identical.
      listFactoryProjects: vi.fn(async () => {
        listCall += 1;
        return [
          {
            ...pwrAgntProject,
            peers: [{ instanceId: "peer-1", instanceLabel: `Peer ${listCall}`, status: "connected" as const }],
          },
          { ...docsProject },
        ];
      }),
      readFactoryProject: vi.fn(async (req: { projectKey: string }) => projectionsByKey[req.projectKey]!),
      readFactoryLocalItems: readLocalSpy,
      openFactoryThread: vi.fn(async () => undefined),
    });

    render(<FactoryWindow />);
    await waitFor(() => expect(readLocalSpy).toHaveBeenCalledTimes(1));

    // Trigger 3 window focus events; each should fire at most 1 pre-PR read (not 2x via relist).
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    await waitFor(() => expect(readLocalSpy.mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(readLocalSpy).toHaveBeenCalledTimes(4);
  });

  it("Audit 5 [Parity]: Timeline dwell summary, Kanban badge, and Queue fallback never mislabel federated pre-PR rows as local", () => {
    const peerItem = makeLocalItem({
      key: "thread:peer-lab:codex:parity-1",
      projectKey: harborRemoteProject.key,
      projectLabel: harborRemoteProject.label,
      title: "Federated parity task",
      branch: undefined,
      detached: true,
      peer: { instanceId: "peer-lab", instanceLabel: "Lab Outpost" },
      disposition: {
        lane: "pre_pr",
        reasonRank: 2,
        pill: "",
        pillKind: "decision",
        reasonLine: "Idle",
        auto: false,
      },
    });
    const peerRow = localItemToFactoryRow(peerItem);
    const { unmount } = render(
      <FactoryTimelineView
        rows={[peerRow]}
        observedAt={NOW}
        onSelect={() => undefined}
        onOpenThread={() => undefined}
      />,
    );
    expect(screen.getByText(/Where the last/i).closest("section")?.textContent?.toLowerCase()).not.toContain("local thread");
    unmount();

    const branchedPeerItem = makeLocalItem({
      key: "thread:peer-lab:codex:parity-2",
      projectKey: harborRemoteProject.key,
      projectLabel: harborRemoteProject.label,
      title: "Federated branched task",
      branch: "feat/remote-parity",
      peer: { instanceId: "peer-lab", instanceLabel: "Lab Outpost" },
    });
    const { unmount: unmountKanban } = render(
      <FactoryKanbanView
        rows={[localItemToFactoryRow(branchedPeerItem)]}
        remoteOnlyHostLabel="Lab Outpost"
        isRemoteOnly={true}
        onSelect={() => undefined}
      />,
    );
    expect(screen.queryByText("Local branch")).toBeNull();
    unmountKanban();

    const queueItem = buildFactoryQueueItem({
      projectKey: harborRemoteProject.key,
      projectLabel: harborRemoteProject.label,
      row: peerRow,
    });
    const queuePartition = partitionFactoryQueue([queueItem], {}, undefined, NOW);
    render(
      <FactoryQueueRail
        partition={queuePartition}
        needsGroups={{ visibleNeeds: [], quietNeeds: [], botNeedsCount: 0 }}
        showQuiet={false}
        onToggleQuiet={() => undefined}
        selectedId={queueItem.id}
        showRepo={false}
        runtime={{}}
        rowRefs={{ current: {} }}
        onSelect={() => undefined}
        onMergeAll={() => undefined}
        onJumpBoard={() => undefined}
      />,
    );
    const rowBtn = screen.getByRole("button", { name: /Federated parity task/i });
    expect(rowBtn.getAttribute("aria-label")?.toLowerCase()).not.toContain("local");
    expect(rowBtn.textContent?.toLowerCase()).not.toContain("local");
  });
});
