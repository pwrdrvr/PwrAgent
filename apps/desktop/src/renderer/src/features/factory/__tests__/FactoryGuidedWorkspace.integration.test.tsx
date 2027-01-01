import { writeFactoryViewPreferences } from "../factory-view-preferences";
import { failedVerifyFixture } from "../../../test/factory-verify-fixture";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryAutopilotMode, FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { FACTORY_HEALTH_THRESHOLDS_MS } from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { FactoryActionReceipt, useFactoryActionReceipts } from "../FactoryActionReceipt";
import { useFactoryReadHealth } from "../FactoryStallRecovery";
import { FactoryWindow } from "../FactoryWindow";
import { readFactorySetupLocalState } from "../factory-guided-setup-storage";
import { useFactoryGuidedWorkspace } from "../useFactoryGuidedWorkspace";

const NOW = 1_790_000_000_000;

const LOCAL_PROJECT: FactoryProjectOption = {
  key: "directory:/Users/dev/acme",
  label: "acme",
  path: "/Users/dev/acme",
  origin: { owner: "acme", repository: "app" },
  tracked: true,
};

const REMOTE_PROJECT: FactoryProjectOption = {
  key: "remote:outpost-lab:github.com/acme/remote-app",
  label: "remote-app",
  path: "",
  repositoryKey: "github.com/acme/remote-app",
  origin: { owner: "acme", repository: "remote-app" },
  tracked: true,
  remoteOnly: true,
  peers: [{ instanceId: "outpost-lab", instanceLabel: "Lab Outpost", ownerProjectKey: "directory:/srv/remote-app" }],
};

function makeEmptyProjection(projectKey: string, repoName = "app"): FactoryProjectProjection {
  return {
    projectKey,
    repository: { host: "github.com", owner: "acme", name: repoName, defaultBranch: "main" },
    authority: {
      observedAt: NOW,
      source: "github",
      stale: false,
      freshnessMs: 1_000,
    },
    pullRequests: [],
  } as unknown as FactoryProjectProjection;
}

function makeAutopilotSnapshot(
  projectKey: string,
  mode: FactoryAutopilotMode = "off",
  runs: FactoryAutopilotProjectSnapshot["runs"] = [],
): FactoryAutopilotProjectSnapshot {
  return {
    projectKey,
    policySource: "local",
    repoPolicyFound: false,
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), path: ".pwragent/FACTORY.md", found: false },
      autopilot: { mode, dailySpendUsd: 60, maxConcurrentRuns: 3 },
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
    activeRunCount: runs.length,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs,
    observeSummary: {
      windowDays: 7,
      rows: [],
      mergedCount: 0,
      revertedCount: 0,
      spendUsd: 0,
      capUsd: 60,
    },
    observeEntries: [],
    observedAt: NOW,
  };
}

function makeLocalPrePrItem(overrides: Partial<FactoryLocalItem> = {}): FactoryLocalItem {
  return {
    projectKey: LOCAL_PROJECT.key,
    threadId: "thr-1",
    backend: "codex",
    title: "Add streaming checksum validation",
    branch: "feat/checksum",
    baseBranch: "main",
    headOid: "a".repeat(40),
    detached: false,
    threadRef: "pwragent://thread/codex/thr-1",
    lastActivityAt: NOW - 30_000,
    agentRunning: false,
    workflowId: "pr-early",
    workflowName: "PR Early",
    prMode: "early",
    git: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
    },
    review: { status: "none", open: 0, rounds: 0 },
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
    badges: [],
    ...overrides,
  } as unknown as FactoryLocalItem;
}

function makeOfflineRefineryPolicy(repositoryKey = "github.com/acme/app"): FactoryFederationRepositoryPolicySummary {
  return {
    repositoryKey,
    hosts: [
      {
        instanceId: "local",
        instanceLabel: "This Mac",
        isLocal: true,
        status: "connected",
        supportsRemotePolicy: true,
        canTogglePolicy: true,
        refineryEligible: true,
        hasCheckout: true,
        effectiveMode: "semi_auto",
        localMode: "semi_auto",
      },
      {
        instanceId: "peer-mini",
        instanceLabel: "Mac Mini",
        isLocal: false,
        status: "disconnected",
        supportsRemotePolicy: true,
        canTogglePolicy: true,
        refineryEligible: true,
        hasCheckout: true,
        ownerProjectKey: "directory:/srv/app",
        effectiveMode: "semi_auto",
        localMode: "semi_auto",
        refineryRole: "primary",
        refineryAuthorized: false,
      },
    ],
    assignment: {
      repositoryKey,
      mode: "pinned",
      hostInstanceId: "peer-mini",
      hostLabel: "Mac Mini",
      epoch: 4,
      updatedAt: NOW - 600_000,
    },
    authority: {
      repositoryKey,
      role: "standby",
      authorized: false,
      mode: "pinned",
      activeHostInstanceId: "peer-mini",
      activeHostLabel: "Mac Mini",
      epoch: 4,
      reason: "pinned_remote",
      detail: "Pinned to Mac Mini (offline)",
    },
  };
}

function makeDryRunSnapshot(projectKey = LOCAL_PROJECT.key): FactoryDeliveryLoopSnapshot {
  const config = defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "ACM", now: NOW });
  config.enrolled = true;
  config.mode = "dry_run";
  config.caps.perTick.implement = 2;
  const issues: FactoryDeliveryLoopSnapshot["issues"] = [
    {
      id: "iss-1",
      key: "ACM-101",
      title: "Harden webhook timeout handling",
      source: "github",
      state: "todo",
      labels: [],
      updatedAt: NOW - 60_000,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    },
  ];
  return {
    projectKey,
    linearConnected: false,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: false, atlassian: false },
    liveExecutionAvailable: true,
    config,
    issues,
    lastTick: {
      dryRun: true,
      evaluatedAt: NOW - 10_000,
      controls: { ok: true, issuesRead: 1, errors: [] },
      actions: [
        {
          issueId: "iss-1",
          issueKey: "ACM-101",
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
      ],
      tickBudgetUsed: { implement: 1, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
      cycleGroups: [],
    },
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Factory Guided Setup & Recovery workspace integration", () => {
  it("re-executes backend IPC on Retry after a failed receipt, avoids premature ack, and enforces 10s requested ack timeout", async () => {
    let callCount = 0;
    const advanceFactoryLocalStep = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error("Host timed out after 30s");
      }
      return { ok: true as const };
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => makeEmptyProjection(LOCAL_PROJECT.key)),
      readFactoryLocalItems: vi.fn(async () => [makeLocalPrePrItem()]),
      advanceFactoryLocalStep,
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const openPrButtons = await screen.findAllByRole("button", { name: "Open PR" });
    await act(async () => {
      fireEvent.click(openPrButtons[0]!);
      await Promise.resolve();
    });

    // Attempt 1 failed: receipt pane shows failure reason, Attempt 1 history, and Retry action.
    const receiptPane = await screen.findByTestId("factory-receipt-pane");
    expect(receiptPane).toHaveTextContent(/Host timed out after 30s/);
    expect(screen.getByTestId("factory-attempts")).toHaveTextContent("Attempt 1");
    expect(advanceFactoryLocalStep).toHaveBeenCalledTimes(1);

    // Clicking Retry actually re-executes advanceFactoryLocalStep, materializes with the canonical
    // queue row ID, and transitions selection cleanly back to the local item (§6.2).
    await act(async () => {
      fireEvent.click(within(receiptPane).getByRole("button", { name: "Retry" }));
      await Promise.resolve();
    });

    expect(advanceFactoryLocalStep).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.getByTestId("factory-receipt-card")).toHaveAttribute("data-state", "materialized");
    });
    expect(screen.getByTestId("factory-receipt-card")).toHaveTextContent("Replaces attempt 1");
    expect(await screen.findByTestId("factory-local-drawer")).toHaveTextContent("Add streaming checksum validation");

    // Also verify useFactoryActionReceipts enforces receiptAckTimeoutMs on un-acked `requested` receipts.
    window.sessionStorage.clear();
    vi.useFakeTimers();
    const { result } = renderHook(() => useFactoryActionReceipts());
    act(() => {
      result.current.begin({
        actionKey: "test:hang",
        verb: "Dispatch",
        itemTitle: "Hanging item",
        at: Date.now(),
      });
    });
    expect(result.current.receipts[0]!.state).toBe("requested");

    act(() => {
      vi.advanceTimersByTime(FACTORY_HEALTH_THRESHOLDS_MS.receiptAckTimeoutMs + 2_500);
    });
    expect(result.current.receipts[0]!.state).toBe("failed");
    expect(result.current.receipts[0]!.failure?.code).toBe("timeout");
    // Now terminal -> dismissible.
    act(() => {
      result.current.dismiss(result.current.receipts[0]!.id);
    });
    expect(result.current.receipts).toHaveLength(0);
  });

  it("retains local delivery actions when PR Late resolves to a local-only workflow", async () => {
    const item = makeLocalPrePrItem({ workflowId: "pr-late", prMode: "local" });
    item.disposition.nextStep = {
      status: "current", phase: "pre_pr", step: { kind: "verify", id: "verify", label: "Verify", gate: "auto" },
    };
    item.plan = [item.disposition.nextStep];
    const advanceFactoryLocalStep = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => makeEmptyProjection(LOCAL_PROJECT.key)),
      readFactoryLocalItems: vi.fn(async () => [item]),
      advanceFactoryLocalStep,
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });
    render(<FactoryWindow />);
    fireEvent.click(await screen.findByRole("button", { name: "Run Verify" }));
    await waitFor(() => expect(advanceFactoryLocalStep).toHaveBeenCalledWith(expect.objectContaining({ stepId: "verify" })));
  });

  it("compares a budget hold in the Queue with the title bar's budget, then reads again when the hold ends", async () => {
    const until = Date.UTC(2026, 11, 27);
    const at = Date.UTC(2026, 11, 26, 0, 5);
    vi.useFakeTimers({ toFake: ["Date"], now: until - 400 });
    try {
      const item = makeLocalPrePrItem({ workflowId: "pr-late", prMode: "late" });
      item.disposition = { ...item.disposition, reasonLine: "Held by the daily budget until 00:00 UTC", nextStep: {
        status: "current", phase: "pre_pr", step: { kind: "prompt", id: "investigate", label: "Investigate", gate: "auto" } } };
      item.plan = [item.disposition.nextStep!];
      item.run = { backend: "codex", threadId: item.threadId, workflowId: "pr-late", done: [], resumedGates: [], updatedAt: at, heldUntil: until,
        log: [{ stepId: "investigate", stepLabel: "Investigate", event: "note", at, detail: "Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). "
          + "Held until 00:00 UTC, or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume." }] };
      const released = { ...item, run: { ...item.run, heldUntil: undefined },
        disposition: { ...item.disposition, reasonLine: "Next: Investigate" } };
      const readFactoryLocalItems = vi.fn(async () => [Date.now() < until ? item : released]);
      const limits = [{ source: "setup" as const, usd: 500 }, { source: "repository" as const, usd: 500 }];
      vi.stubGlobal("pwragent", {
        listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
        readFactoryProject: vi.fn(async () => makeEmptyProjection(LOCAL_PROJECT.key)),
        readFactoryLocalItems,
        factoryAutopilot: vi.fn(async () => ({ ...makeAutopilotSnapshot(LOCAL_PROJECT.key, "semi_auto"), observedAt: Date.now(),
          todaySpendUsd: 35, dailySpendCapUsd: 500,
          budget: { day: "2026-12-26", spentUsd: 0, heldUsd: 35, usedUsd: 35, limitUsd: 500, remainingUsd: 465, limits } })),
        openFactoryThread: vi.fn(async () => undefined),
        readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
        onAgentEvent: vi.fn(() => () => undefined),
      });
      render(<FactoryWindow />);
      const row = await screen.findByText("Budget has room now: $465.00 left of $500.00 · resume or wait until 00:00 UTC");
      expect(row).toHaveClass("factory-rail-row__reason");
      expect(row.textContent).not.toContain("$60");
      expect(screen.getByTestId("factory-budget-hold")).toHaveTextContent("Refused 2026-12-26 00:05 UTC: needed $35.00");
      const reads = readFactoryLocalItems.mock.calls.length;
      // Nothing else asks for a read. The window's own timer does when the hold ends.
      vi.setSystemTime(until);
      expect(await screen.findByText("Next: Investigate", { selector: ".factory-rail-row__reason" }, { timeout: 3_000 })).toBeVisible();
      expect(readFactoryLocalItems.mock.calls.length).toBeGreaterThan(reads);
      expect(screen.queryByTestId("factory-budget-hold")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps accepting a stopped turn distinct from retrying Verify", async () => {
    const { item, retry } = failedVerifyFixture(false);
    const owning = { ...item, projectKey: LOCAL_PROJECT.key, ownerProjectKey: LOCAL_PROJECT.key };
    const waiting = { ...owning, disposition: { ...owning.disposition, stoppedTurn: {
      turnId: "stopped", status: "interrupted" as const,
    } } };
    const advance = vi.fn(async () => ({ ok: true, action: "turn_accepted" }));
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [LOCAL_PROJECT],
      readFactoryProject: async () => makeEmptyProjection(LOCAL_PROJECT.key),
      readFactoryLocalItems: async () => [advance.mock.calls.length ? owning : waiting],
      advanceFactoryLocalStep: advance, openFactoryThread: vi.fn(),
      readFactoryWorkflowLibrary: async () => ({ workflows: [], snippets: [], assignments: {} }),
      onAgentEvent: () => () => undefined,
    });
    render(<FactoryWindow />);
    const accept = await screen.findByRole("button", { name: /Accept stopped turn/ });
    expect(screen.queryByRole("button", { name: /Retry Verify/ })).toBeNull();
    fireEvent.click(accept);
    const retryButton = await screen.findByRole("button", { name: /Retry Verify/ });
    expect(retryButton).toBeEnabled();
    fireEvent.click(retryButton, { detail: 2 });
    expect(advance).toHaveBeenCalledOnce();
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ approval: {
      headOid: item.headOid, baseOid: item.git.baseTipCommit, policyKey: item.policyKey, stoppedTurnId: "stopped",
    } }));
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining(retry));
  });

  it.each([true, false])("limits peer-only Backlog recovery to All, explicit scope=%s", async explicit => {
    const repo = REMOTE_PROJECT.repositoryKey!;
    const { item } = failedVerifyFixture();
    const peerOnly = { ...REMOTE_PROJECT, tracked: false,
      peers: REMOTE_PROJECT.peers!.map(peer => ({ ...peer, tracked: true })) };
    const selected = { ...item, projectKey: "repo:" + repo, repositoryKey: repo };
    const read = vi.fn(async (_request: { recoveryRepositories?: string[] }) => [selected]);
    let revision = 0;
    writeFactoryViewPreferences({ homeView: "backlog", scope: explicit ? LOCAL_PROJECT.key : "all",
      scopeFilter: explicit ? { include: [LOCAL_PROJECT.key], exclude: [] } : undefined });
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [LOCAL_PROJECT, {
        ...peerOnly,
        peers: peerOnly.peers.map(peer => ({ ...peer, instanceLabel: `Peer ${++revision}` })),
      }],
      readFactoryProject: async () => makeEmptyProjection(LOCAL_PROJECT.key),
      readFactoryLocalItems: read,
      listThreadTodos: async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } }),
      advanceFactoryLocalStep: vi.fn(), openFactoryThread: vi.fn(),
      readFactoryWorkflowLibrary: async () => ({ workflows: [], snippets: [], assignments: {} }),
      onAgentEvent: () => () => undefined,
    });
    render(<FactoryWindow />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    // A metadata-only relist on focus must not issue a second read for the same repository set.
    const beforeFocus = read.mock.calls.length;
    await act(async () => { fireEvent.focus(window); });
    expect(read).toHaveBeenCalledTimes(beforeFocus + 1);
    expect(read.mock.calls.at(-1)![0].recoveryRepositories).toEqual(explicit ? undefined : [repo]);
    if (explicit) expect(screen.queryByText(/Retry Verify/)).toBeNull();
    else expect(await screen.findByRole("button", { name: /Retry Verify/ })).toBeEnabled();
  });

  it("keeps a peer Verify failure reachable after the worker stops with no Backlog cards", async () => {
    const { item, retry: expected } = failedVerifyFixture();
    let running = true;
    let current = item;
    const advance = vi.fn(async () => {
      current = { ...item, run: { ...item.run!, failed: undefined, running: {
        stepId: "verify", startedAt: 1, claim: {
          ...expected.verifyRetry, claimId: "new", planDigest: "digest", projectKey: item.projectKey,
          worktreePath: item.worktreePath!, branch: item.branch!, baseBranch: "main",
        },
      } } };
      return { ok: true, action: "verifying" };
    });
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [LOCAL_PROJECT],
      readFactoryProject: async () => makeEmptyProjection(LOCAL_PROJECT.key),
      readFactoryLocalItems: async () => [{ ...current, agentRunning: running }],
      listThreadTodos: async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } }),
      advanceFactoryLocalStep: advance,
      openFactoryThread: vi.fn(),
      readFactoryWorkflowLibrary: async () => ({ workflows: [], snippets: [], assignments: {} }),
      onAgentEvent: () => () => undefined,
    });
    render(<FactoryWindow />);
    const drawer = await screen.findByTestId("factory-decision-card");
    expect(within(drawer).queryByRole("button", { name: /Retry Verify/ })).toBeNull();
    running = false;
    fireEvent.focus(window);
    const retry = { name: /Retry Verify at aaaaaaaaaa/ };
    expect(await within(drawer).findByRole("button", retry)).toBeEnabled();
    fireEvent.click(screen.getByRole("tab", { name: /^Backlog/ }));
    const button = await screen.findByRole("button", retry);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(advance).toHaveBeenCalledOnce());
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: "peer", ownerProjectKey: item.ownerProjectKey, backend: item.backend, threadId: "worker",
      ...expected,
    }));
    expect(await screen.findByText(/Verifying · .*aaaaaaaaaa/)).toBeVisible();
    expect(screen.queryByRole("button", retry)).toBeNull();
    current = { ...item, run: undefined };
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText(/Verifying ·/)).toBeNull());
  });

  async function approveReadyPr(
    currentHead: () => string,
    advanceFactoryLocalStep: () => Promise<unknown>,
    projection: () => FactoryProjectProjection = () => makeEmptyProjection(LOCAL_PROJECT.key),
    change?: (item: FactoryLocalItem) => void,
    button = /Approve ready PR at aaaaaaaaaa/,
  ) {
    const makeReadyItem = (headOid: string) => {
      const approved = { headOid, baseOid: "b".repeat(40), policyKey: "f".repeat(64) };
      const item = makeLocalPrePrItem({
        workflowId: "pr-late", prMode: "late", headOid, policyKey: approved.policyKey, worktreePath: "/fixture/worktree",
      });
      item.git.baseTipCommit = approved.baseOid;
      item.run = {
        backend: item.backend, threadId: item.threadId, workflowId: item.workflowId, resumedGates: [], updatedAt: NOW,
        done: [
          { ...approved, stepId: "review", reviewedHeadOid: headOid, at: NOW },
          { ...approved, stepId: "verify", at: NOW, verification: {
            commands: [{ command: "lint", exitCode: 0, outputDigest: "digest" }], signature: "sig", claimId: "claim",
          } },
        ],
      };
      item.disposition.nextStep!.step.id = "open_pr";
      item.plan = [item.disposition.nextStep!];
      change?.(item);
      return item;
    };
    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => projection()),
      readFactoryLocalItems: vi.fn(async () => [makeReadyItem(currentHead())]),
      advanceFactoryLocalStep,
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });
    render(<FactoryWindow />);
    const confirm = await screen.findByRole("button", { name: button });
    await act(async () => { fireEvent.click(confirm); });
  }

  it.each([
    { stepId: "verify", paused: false, button: /Retry Verify/ },
    { stepId: "verify", paused: true, button: /Continue to Open PR/ },
    { stepId: "open_pr", paused: false, button: /Retry Open PR/ },
  ] as const)("sends only displayed consent for $stepId, paused=$paused", async ({ stepId, paused, button }) => {
    const approval = { headOid: "a".repeat(40), baseOid: "b".repeat(40), policyKey: "f".repeat(64) };
    const advance = vi.fn(async () => ({ ok: true, action: "continued" }));
    await approveReadyPr(() => approval.headOid, advance, undefined, (item) => {
      if (paused) {
        item.disposition.pausedAfter = {
          status: "done", phase: "pre_pr", step: { id: stepId, kind: "verify", gate: "pause", label: "Verify" },
        };
        item.plan = [item.disposition.pausedAfter, ...item.plan];
      } else {
        const failed = { stepId, ...approval, reason: "Transient error", at: NOW };
        item.run!.failed = failed;
        if (stepId === "verify") item.run!.done = item.run!.done.filter((step) => step.stepId !== "verify");
        item.disposition.nextStep = {
          status: "blocked", phase: "pre_pr", blockedReason: failed.reason,
          step: { id: stepId, kind: stepId, gate: "auto", label: stepId === "verify" ? "Verify" : "Open PR" },
        };
        item.plan = [item.disposition.nextStep];
      }
    }, button);
    expect(advance).toHaveBeenCalledOnce();
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({
      stepId, approval, override: paused ? "continue_gate" : undefined, draft: undefined,
    }));
    await screen.findByTestId("factory-receipt-card");
  });

  it.each(["opening_pr", "opened_pr"])("reflects %s without inventing a PR number", async (action) => {
    await approveReadyPr(() => "a".repeat(40), async () => ({ ok: true, action }));
    const card = await screen.findByTestId("factory-receipt-card");
    if (action === "opening_pr") {
      expect(card).toHaveAttribute("data-state", "accepted");
      expect(card).toHaveTextContent(/Waiting for publication/);
    } else {
      expect(card).toHaveAttribute("data-state", "materialized");
      expect(card).toHaveTextContent("PR opened");
    }
  });

  it("opens the confirmed PR receipt at the matching projected pull request", async () => {
    let published = false;
    const prUrl = "https://github.com/acme/app/pull/88";
    const headOid = "a".repeat(40);
    await approveReadyPr(() => headOid, async () => {
      published = true;
      return { ok: true, action: "opened_pr", prNumber: 88, prUrl };
    }, () => ({
      ...makeEmptyProjection(LOCAL_PROJECT.key),
      pullRequests: published ? [{
        number: 88, title: "Reviewed publication", url: prUrl, lifecycle: "open", draft: false, firstParty: true,
        revision: { headOid, baseOid: "b".repeat(40) },
        activity: { checks: "passed", review: "approved", updatedAt: NOW },
        localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable: "mergeable" },
      }] : [],
    }));
    const card = await screen.findByTestId("factory-receipt-card");
    await waitFor(() => expect(card).toHaveAttribute("data-state", "materialized"));
    fireEvent.click(within(card).getByRole("button", { name: "Go to PR #88 opened" }));
    expect(await screen.findByTestId("factory-decision-drawer")).toHaveTextContent("Reviewed publication");
  });

  it("requires fresh consent at the new head after an uncertain publication", async () => {
    const advanceFactoryLocalStep = vi.fn(async () => { throw new Error("Connection lost"); });
    let head = "a".repeat(40);
    await approveReadyPr(() => head, advanceFactoryLocalStep);
    const pane = await screen.findByTestId("factory-receipt-pane");
    expect(advanceFactoryLocalStep).toHaveBeenCalledWith(expect.objectContaining({
      approval: { headOid: head, baseOid: "b".repeat(40), policyKey: "f".repeat(64) },
    }));
    head = "d".repeat(40);
    const inspect = await within(pane).findByRole("button", { name: "Review evidence" });
    await act(async () => { fireEvent.click(inspect); });
    const newApproval = await screen.findByRole("button", { name: /Approve ready PR at dddddddddd/ });
    expect(advanceFactoryLocalStep).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(newApproval); });
    await screen.findByTestId("factory-receipt-pane");
    expect(advanceFactoryLocalStep).toHaveBeenCalledTimes(2);
    expect(advanceFactoryLocalStep).toHaveBeenLastCalledWith(expect.objectContaining({
      approval: { headOid: head, baseOid: "b".repeat(40), policyKey: "f".repeat(64) },
    }));
  });

  it("routes timed-out approvals to evidence and never runs the old or a replacement handler", () => {
    window.sessionStorage.clear();
    vi.useFakeTimers();
    const { result } = renderHook(() => useFactoryActionReceipts());
    const actionKey = "workflow-approval:thread:open_pr";
    const replay = vi.fn();
    act(() => {
      result.current.begin({ actionKey, itemId: "thread", verb: "Open PR", itemTitle: "Branch", retryPolicy: "review_evidence" });
      result.current.registerRetryHandler(actionKey, replay);
    });
    act(() => { vi.advanceTimersByTime(FACTORY_HEALTH_THRESHOLDS_MS.receiptAckTimeoutMs + 2_500); });
    const receipt = result.current.receipts[0]!;
    expect(receipt.state).toBe("failed");
    act(() => { result.current.retryAndExecute(receipt.id); });
    const replacement = vi.fn();
    result.current.registerRetryHandler(actionKey, replacement);
    act(() => { result.current.retryAndExecute(receipt.id); });
    expect(replay).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(receipt.failure?.createdNothing).toBe(false);
    expect(result.current.receipts).toHaveLength(1);
    const restored = renderHook(() => useFactoryActionReceipts());
    expect(restored.result.current.receipts[0]?.retryPolicy).toBe("review_evidence");
    expect(restored.result.current.retry(receipt.id)).toBeUndefined();
    const refresh = vi.fn();
    const inspect = vi.fn();
    render(<FactoryActionReceipt receipt={receipt} variant="pane" onRefresh={refresh} onGoToResult={inspect} />);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review evidence" }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledWith("thread", receipt);
  });

  it("awaits Go-live backend commands before materializing, surfaces failures honestly, and omits invalid projectKey itemId", async () => {
    let failSetMode = true;
    const snap = makeDryRunSnapshot();
    const factoryDeliveryLoop = vi.fn(async (cmd: FactoryDeliveryLoopCommand) => {
      if (cmd.action === "set_mode" && failSetMode) {
        throw new Error("Refinery host rejected live mode");
      }
      if (cmd.action === "set_mode") {
        return { ...snap, config: { ...snap.config, mode: "live" as const } };
      }
      return snap;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => makeEmptyProjection(LOCAL_PROJECT.key)),
      readFactoryLocalItems: vi.fn(async () => []),
      listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
      factoryDeliveryLoop,
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);
    const backlogTab = await screen.findByRole("tab", { name: /^Backlog/ });
    await act(async () => {
      fireEvent.click(backlogTab);
    });

    // Open Go-live confirmation and trigger failed set_mode.
    const goLiveTrigger = await screen.findByTestId("factory-go-live-trigger");
    await act(async () => {
      fireEvent.click(goLiveTrigger);
    });
    const goLiveConfirm = await screen.findByTestId("factory-go-live-confirm");
    await act(async () => {
      fireEvent.click(goLiveConfirm);
      await Promise.resolve();
    });

    expect(factoryDeliveryLoop).toHaveBeenCalledWith(expect.objectContaining({ action: "set_mode", mode: "live" }));
    expect(screen.queryByText(/Delivery loop live/i)).toBeNull();
    expect(await screen.findByText(/Refinery host rejected live mode/)).toBeVisible();

    // Now allow set_mode("live") to succeed and verify receipt materializes cleanly without bogus projectKey itemId.
    failSetMode = false;
    const goLiveTrigger2 = await screen.findByTestId("factory-go-live-trigger");
    await act(async () => {
      fireEvent.click(goLiveTrigger2);
    });
    const goLiveConfirm2 = await screen.findByTestId("factory-go-live-confirm");
    await act(async () => {
      fireEvent.click(goLiveConfirm2);
      await Promise.resolve();
    });

    expect(await screen.findByText(/Delivery loop live · 1 queued to start/)).toBeVisible();
    // Switch to Queue and verify newest receipt is materialized with no broken "Go to" button pointing at primaryProject.key.
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /^Queue/ }));
    });
    const receiptCards = await screen.findAllByTestId("factory-receipt-card");
    const materializedCard = receiptCards.find((card) => card.getAttribute("data-state") === "materialized");
    expect(materializedCard).toBeDefined();
    expect(within(materializedCard!).queryByRole("button", { name: /^Go to/i })).toBeNull();
  });

  it("fetches federation/Refinery policies automatically outside Policy overlay and surfaces offline Refinery in Fleet Health and Stuck", async () => {
    const readFactoryFederationPolicies = vi.fn(async () => ({
      repositories: {
        "github.com/acme/app": makeOfflineRefineryPolicy("github.com/acme/app"),
      },
    }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => makeEmptyProjection(LOCAL_PROJECT.key)),
      readFactoryLocalItems: vi.fn(async () => []),
      readFactoryFederationPolicies,
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    await waitFor(() => {
      expect(readFactoryFederationPolicies).toHaveBeenCalledWith({
        repositoryKeys: ["github.com/acme/app"],
      });
    });

    // Without ever opening the Policy overlay, Fleet Health strip and Stuck show the offline Refinery.
    // The offline Refinery counts as needs you and is named in the Fleet popover.
    const fleetStrip = await screen.findByTestId("factory-fleet-health");
    expect(Number(within(fleetStrip).getByText(/^\d+$/, { selector: '[data-count="needs-you"]' }).textContent)).toBeGreaterThan(0);
    fireEvent.click(fleetStrip);
    expect(screen.getByTestId("factory-fleet-popover")).toHaveTextContent("Refinery · offline");
    fireEvent.click(fleetStrip);
    expect(screen.getByRole("region", { name: "Stuck" })).toHaveTextContent("Mac Mini");
  });

  it("can reverse a confirmed peer change when the policy refresh fails", async () => {
    const repositoryKey = "github.com/acme/app";
    const summary = makeOfflineRefineryPolicy(repositoryKey);
    const peer = summary.hosts[1]!;
    peer.status = "connected";
    peer.localMode = "off";
    peer.effectiveMode = "off";
    const setFactoryPeerAutopilotMode = vi.fn(async ({ mode }: { mode: string }) => ({
      ok: true,
      policy: { repositoryKey, ownerProjectKey: peer.ownerProjectKey, localMode: mode, effectiveMode: mode },
    }));
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [LOCAL_PROJECT],
      readFactoryProject: async () => makeEmptyProjection(LOCAL_PROJECT.key),
      readFactoryLocalItems: async () => [],
      readFactoryWorkflowLibrary: async () => ({ workflows: [], snippets: [], assignments: {} }),
      openFactoryThread: async () => undefined,
      readFactoryFederationPolicies: async () => {
        if (setFactoryPeerAutopilotMode.mock.calls.length) throw new Error("Refresh unavailable");
        return { repositories: { [repositoryKey]: summary } };
      },
      setFactoryPeerAutopilotMode,
      factoryAutopilot: async () => makeAutopilotSnapshot(LOCAL_PROJECT.key, "off"),
      factoryDeliveryLoop: async () => makeDryRunSnapshot(),
    });
    render(<FactoryWindow />);
    fireEvent.click(await screen.findByTestId("factory-autopilot-pill"));
    const group = await screen.findByRole("radiogroup", { name: "Autopilot mode on Mac Mini" });
    for (const label of ["Semi-auto", "Off"]) {
      const radio = within(group).getByRole("radio", { name: label });
      await act(async () => { fireEvent.click(radio); });
      expect(radio).toHaveAttribute("aria-checked", "true");
    }
    expect(setFactoryPeerAutopilotMode.mock.calls.map(([request]) => request.mode)).toEqual(["semi_auto", "off"]);
  });

  it.each(["off", "observe"] as const)("saves other setup controls under a repository ceiling of %s", async (ceiling) => {
    const snapshot = makeAutopilotSnapshot(LOCAL_PROJECT.key, ceiling);
    snapshot.localMode = "semi_auto";
    snapshot.policy.autopilot.repoMode = ceiling;
    snapshot.repoPolicyFound = true;
    const factoryAutopilot = vi.fn(async () => snapshot);
    const factoryDeliveryLoop = vi.fn(async () => makeDryRunSnapshot());
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [LOCAL_PROJECT],
      readFactoryProject: async () => makeEmptyProjection(LOCAL_PROJECT.key),
      readFactoryLocalItems: async () => [],
      readFactoryWorkflowLibrary: async () => ({ workflows: [], snippets: [], assignments: {} }),
      openFactoryThread: async () => undefined,
      factoryAutopilot,
      factoryDeliveryLoop,
    });
    render(<FactoryWindow />);
    const checklist = await screen.findByTestId("factory-setup-checklist");
    fireEvent.click(within(checklist).getByRole("button", { name: /Enable scoped authority/i }));
    const step = within(await screen.findByTestId("factory-setup-step-authority"));
    const plan = step.getByRole("row", { name: /Plan and suggest/ });
    expect(within(plan).getByRole("cell")).toHaveTextContent(ceiling === "off" ? "No" : "Yes");
    const stored = step.getByRole("radio", { name: /Semi-auto/i });
    expect(stored).toHaveAttribute("aria-checked", "true");
    expect(stored).toHaveAttribute("aria-disabled", "true");
    const save = step.getByRole("button", { name: /^Save/ });
    await act(async () => { fireEvent.click(save); });
    expect(factoryDeliveryLoop).toHaveBeenCalledWith(expect.objectContaining({ action: "set_mode", completeAuthoritySetup: true }));
    expect(factoryAutopilot).not.toHaveBeenCalledWith(expect.objectContaining({ action: "update_local_policy" }));
    fireEvent.click(within(screen.getByTestId("factory-setup-checklist")).getByRole("button", { name: /Enable scoped authority/i }));
    const reopened = within(await screen.findByTestId("factory-setup-step-authority"));
    const limited = reopened.getByRole("radio", { name: /Semi-auto/i });
    fireEvent.keyDown(limited, { key: "End" });
    expect(reopened.getByRole("radio", { name: ceiling === "off" ? /Off/i : /Observe/i })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(limited);
    expect(limited).toHaveAttribute("aria-checked", "false");
  });

  it.each(["single", "multiple", "all off"])("routes guided authority without choosing a peer implicitly (%s)", async (scenario) => {
    const multiple = scenario !== "single";
    const saveFactoryWorkflowLibrary = vi.fn(async (next) => next);
    const liveSnap = {
      ...makeDryRunSnapshot(REMOTE_PROJECT.key),
      config: {
        ...makeDryRunSnapshot(REMOTE_PROJECT.key).config,
        enrolled: true,
        mode: "live" as const,
      },
    };
    const factoryDeliveryLoop = vi.fn(async (cmd: FactoryDeliveryLoopCommand) => (
      cmd.action === "set_mode" && cmd.mode === "dry_run"
        ? makeDryRunSnapshot(cmd.projectKey)
        : liveSnap
    ));
    const setFactoryPeerAutopilotMode = vi.fn(async () => ({
      ok: true,
      policy: { ownerProjectKey: "directory:/srv/remote-app", repositoryKey: "github.com/acme/remote-app", localMode: "semi_auto" },
    }));
    const factoryAutopilot = vi.fn(async (cmd: { projectKey: string }) => makeAutopilotSnapshot(cmd.projectKey, "off"));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [REMOTE_PROJECT]),
      readFactoryProject: vi.fn(async () => makeEmptyProjection(REMOTE_PROJECT.key, "remote-app")),
      readFactoryLocalItems: vi.fn(async () => []),
      readFactoryFederationPolicies: vi.fn(async () => ({
        repositories: {
          "github.com/acme/remote-app": {
            ...makeOfflineRefineryPolicy("github.com/acme/remote-app"),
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
                ownerProjectKey: "directory:/srv/remote-app",
                localMode: "off", effectiveMode: "off",
              },
              ...(multiple ? [{
                instanceId: "second", instanceLabel: "Studio", isLocal: false, status: "connected",
                supportsRemotePolicy: true, canTogglePolicy: true, hasCheckout: true,
                localMode: scenario === "all off" ? "off" : "observe",
                effectiveMode: scenario === "all off" ? "off" : "observe", ownerProjectKey: "directory:/studio/remote-app",
              }] : []),
            ],
            assignment: undefined,
            authority: {
              repositoryKey: "github.com/acme/remote-app",
              role: "disabled",
              authorized: false,
              mode: "disabled",
              epoch: 0,
              reason: "refinery_disabled",
              detail: "Disabled",
            },
          },
        },
      })),
      setFactoryPeerAutopilotMode,
      factoryAutopilot,
      factoryDeliveryLoop,
      saveFactoryWorkflowLibrary,
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      openFactoryThread: vi.fn(async () => undefined),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    // Open Step 2 from setup checklist, pick PR Late, and save.
    const checklist = await screen.findByTestId("factory-setup-checklist");
    await act(async () => {
      fireEvent.click(within(checklist).getByRole("button", { name: /Choose workflow and intake/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /PR Late/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save and preview a dry run/i }));
      await Promise.resolve();
    });

    expect(saveFactoryWorkflowLibrary).toHaveBeenCalledWith(expect.objectContaining({
      assignments: expect.objectContaining({
        [REMOTE_PROJECT.key]: { workflowId: "pr-late" },
      }),
    }));
    expect(factoryDeliveryLoop).toHaveBeenCalledWith(expect.objectContaining({
      action: "set_trackers",
      projectKey: REMOTE_PROJECT.key,
    }));

    // Jump to Step 4, pick Semi-auto and keep delivery loop off -> routes to setFactoryPeerAutopilotMode + set_mode("dry_run").
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("factory-setup-checklist")).getByRole("button", { name: /Enable scoped authority/i }));
    });
    if (scenario === "all off") {
      const loop = screen.getByRole("switch", { name: /Delivery loop live/i });
      if (loop.getAttribute("aria-checked") === "true") fireEvent.click(loop);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save setup" })); });
      expect(factoryDeliveryLoop).toHaveBeenCalledWith({
        action: "set_mode", projectKey: REMOTE_PROJECT.key, mode: "dry_run", completeAuthoritySetup: true,
      });
      expect(setFactoryPeerAutopilotMode).not.toHaveBeenCalled();
      expect(factoryAutopilot).not.toHaveBeenCalledWith(expect.objectContaining({ action: "update_local_policy" }));
      return;
    }
    if (multiple) {
      expect(checklist).toHaveTextContent("Varies by machine");
      fireEvent.click(screen.getByRole("button", { name: "Choose a peer in Autopilot" }));
      const studio = await screen.findByRole("radiogroup", { name: "Autopilot mode on Studio" });
      expect(setFactoryPeerAutopilotMode).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(within(studio).getByRole("radio", { name: "Off" })); });
      expect(setFactoryPeerAutopilotMode).toHaveBeenCalledExactlyOnceWith({
        repositoryKey: "github.com/acme/remote-app", instanceId: "second", mode: "off", ownerProjectKey: "directory:/studio/remote-app",
      });
      expect(await screen.findByText(/Could not confirm the change on this peer/)).toBeVisible();
      return;
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: /Semi-auto/i }));
    });
    const loopSwitch = screen.getByRole("switch", { name: /Delivery loop live/i });
    if (loopSwitch.getAttribute("aria-checked") === "true") {
      await act(async () => {
        fireEvent.click(loopSwitch);
      });
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Save:.*Autopilot Semi-auto/i }));
      await Promise.resolve();
    });

    expect(setFactoryPeerAutopilotMode).toHaveBeenCalledWith(expect.objectContaining({
      repositoryKey: "github.com/acme/remote-app",
      instanceId: "outpost-lab",
      mode: "semi_auto",
      ownerProjectKey: "directory:/srv/remote-app",
    }));
    expect(factoryDeliveryLoop).toHaveBeenCalledWith(expect.objectContaining({
      action: "set_mode",
      projectKey: REMOTE_PROJECT.key,
      mode: "dry_run",
    }));
    expect(factoryAutopilot).not.toHaveBeenCalledWith(expect.objectContaining({ action: "update_local_policy" }));
  });

  it("never saves an intake receipt when the workflow write fails", async () => {
    const project = { ...LOCAL_PROJECT, isGitRepository: true, origin: undefined };
    const saveFactoryWorkflowLibrary = vi.fn(async () => { throw new Error("Disk unavailable"); });
    const factoryDeliveryLoop = vi.fn(async (_cmd: FactoryDeliveryLoopCommand) => ({
      ...makeDryRunSnapshot(project.key),
      config: { ...makeDryRunSnapshot(project.key).config, enrolled: false, enabledTrackers: ["local"] },
      configSources: { trackers: "profile", redMain: "default" },
    }));
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [project],
      readFactoryProject: async () => makeEmptyProjection(project.key),
      readFactoryLocalItems: async () => [],
      saveFactoryWorkflowLibrary,
      factoryDeliveryLoop,
      openFactoryThread: async () => {},
    });
    render(<FactoryWindow />);
    const workflow = await screen.findByTestId("factory-setup-step-workflow");
    await act(async () => {
      fireEvent.click(within(workflow).getByRole("button", { name: "Save and preview a dry run" }));
    });
    expect(saveFactoryWorkflowLibrary).toHaveBeenCalledOnce();
    expect(factoryDeliveryLoop).not.toHaveBeenCalledWith(expect.objectContaining({ action: "set_trackers" }));
    expect(workflow).toBeVisible();
    expect(screen.getByRole("button", { name: /Setup 1\/5/ })).toBeVisible();
  });

  it("I5: coming back from Settings reopens the held project's guided setup step after Factory moved elsewhere", async () => {
    const project = { ...LOCAL_PROJECT, isGitRepository: true, origin: undefined };
    const takeFactorySettingsRestore = vi.fn(async () => null as unknown);
    const ready: Array<() => void> = [];
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [project],
      readFactoryProject: async () => makeEmptyProjection(project.key),
      readFactoryLocalItems: async () => [],
      factoryDeliveryLoop: vi.fn(async (_cmd: FactoryDeliveryLoopCommand) => ({
        ...makeDryRunSnapshot(project.key),
        config: { ...makeDryRunSnapshot(project.key).config, enrolled: false, enabledTrackers: ["local"] },
        configSources: { trackers: "profile", redMain: "default" },
      })),
      openFactoryThread: async () => {},
      takeFactorySettingsRestore,
      onFactorySettingsRestoreReady: (callback: () => void) => {
        ready.push(callback);
        return () => {
          ready.splice(ready.indexOf(callback), 1);
        };
      },
    });
    render(<FactoryWindow />);
    // The first unfinished step opens by default; Connect was pressed on a later one.
    await screen.findByTestId("factory-setup-step-workflow");
    expect(screen.queryByTestId("factory-setup-step-authority")).toBeNull();

    // During the Settings detour the operator moved Factory to the Board.
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: /^Board/ }));
    });
    expect(screen.queryByTestId("factory-setup-step-workflow")).toBeNull();

    takeFactorySettingsRestore.mockResolvedValueOnce({ projectKey: project.key, view: "queue", step: "authority" });
    await act(async () => { ready[0]!(); });
    await waitFor(() => {
      expect(screen.getByTestId("factory-setup-step-authority")).toBeVisible();
    });
    expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("factory-setup-step-workflow")).toBeNull();
  });

  it("requires a new dry-run approval after a saved workflow or intake scope changes", () => {
    const project = { ...LOCAL_PROJECT, isGitRepository: true, origin: undefined };
    const snapshot = makeDryRunSnapshot(project.key);
    const { result, rerender } = renderHook((props: { workflowRevision: string; team: string }) => useFactoryGuidedWorkspace({
      primaryProject: project,
      deliveryLoopSnapshot: {
        ...snapshot,
        config: {
          ...snapshot.config, workflowSavedAt: NOW, linearTeamKey: props.team, enabledTrackers: ["local"],
        },
      },
      workflowRevision: props.workflowRevision,
      localItems: [],
      queueItems: [],
      readHealth: { sources: [] },
      readHealthBySource: {},
      attemptsByItem: {},
    }), { initialProps: { workflowRevision: "early", team: "AST" } });
    const dryRun = () => result.current.setupProgress?.steps.find((step) => step.id === "dry-run")?.state;
    act(() => result.current.markPlanReviewed(project.key, NOW));
    expect(dryRun()).toBe("done");
    rerender({ workflowRevision: "late", team: "AST" });
    expect(dryRun()).not.toBe("done");
    act(() => result.current.markPlanReviewed(project.key, NOW));
    expect(dryRun()).toBe("done");
    rerender({ workflowRevision: "late", team: "OPS" });
    expect(dryRun()).not.toBe("done");
  });

  it("reports no local work only after this checkout's items are read", async () => {
    const project = { ...LOCAL_PROJECT, isGitRepository: true, origin: undefined };
    const items = Promise.withResolvers<FactoryLocalItem[]>();
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [project],
      readFactoryProject: async () => makeEmptyProjection(project.key),
      readFactoryLocalItems: () => items.promise,
      openFactoryThread: async () => {},
    });
    render(<FactoryWindow />);
    const trigger = await screen.findByTestId("factory-scope");
    await act(async () => { fireEvent.click(trigger); });
    const scope = screen.getByTestId("factory-scope-menu");
    expect(within(scope).getByText(/Tracked · (Loading|Not loaded)/)).toBeVisible();
    expect(within(scope).queryByText("Tracked · No local work yet")).toBeNull();
    await act(async () => { items.resolve([]); });
    expect(within(scope).getByText("Tracked · No local work yet")).toBeVisible();
  });

  it("keeps Step 1 in reading while inventory is pending, crosses 5m/15m thresholds on clock tick while idle, and prunes untracked read health", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const runningItem = makeLocalPrePrItem({
      agentRunning: true,
      lastActivityAt: NOW,
    });

    const { result, rerender } = renderHook(
      (props: { hasInventory: boolean }) => useFactoryGuidedWorkspace({
        primaryProject: LOCAL_PROJECT,
        localMachineLabel: "This Mac",
        fleetEntry: props.hasInventory
          ? {
            projectKey: LOCAL_PROJECT.key,
            label: LOCAL_PROJECT.label,
            inventory: makeEmptyProjection(LOCAL_PROJECT.key),
            details: new Map(),
          }
          : { projectKey: LOCAL_PROJECT.key, label: LOCAL_PROJECT.label, details: new Map() },
        localItems: [runningItem],
        queueItems: [],
        readHealth: { sources: [] },
        readHealthBySource: {},
        attemptsByItem: {},
      }),
      { initialProps: { hasInventory: false } },
    );

    // While inventory is still pending, Step 1 is NOT done and receipt status is "reading".
    expect(result.current.setupReceipt?.status).toBe("reading");
    expect(result.current.setupProgress?.steps[0]!.state).not.toBe("done");
    expect(result.current.fleetHealth.workers[0]!.state).toBe("working");

    // Advance 6 minutes while idle -> periodic 30s tick moves worker from working -> stale!
    act(() => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    expect(result.current.fleetHealth.workers[0]!.state).toBe("stale");

    // Advance another 10 minutes (16m total) -> worker crosses 15m into stuck & appears in Stuck problems!
    act(() => {
      vi.advanceTimersByTime(10 * 60_000);
    });
    expect(result.current.fleetHealth.workers[0]!.state).toBe("stuck");
    expect(result.current.problems.some((p) => p.kind === "stalled")).toBe(true);

    // Once inventory arrives, Step 1 completes and lastDoneCount is persisted; a later regression clears dismissedAt.
    rerender({ hasInventory: true });
    expect(result.current.setupReceipt?.status).toBe("ok");
    expect(result.current.setupProgress?.steps[0]!.state).toBe("done");
    expect(readFactorySetupLocalState()[LOCAL_PROJECT.key]?.lastDoneCount).toBe(1);
    act(() => {
      result.current.dismissSetup(LOCAL_PROJECT.key);
    });
    expect(readFactorySetupLocalState()[LOCAL_PROJECT.key]?.dismissedAt).toBeDefined();
    expect(result.current.setupProgress?.dismissedAt).toBeDefined();
    rerender({ hasInventory: false });
    expect(result.current.setupProgress?.steps[0]!.state).not.toBe("done");
    expect(readFactorySetupLocalState()[LOCAL_PROJECT.key]?.dismissedAt).toBeUndefined();
    expect(result.current.setupProgress?.dismissedAt).toBeUndefined();

    // Read health prunes untracked projects cleanly.
    const readHook = renderHook(() => useFactoryReadHealth());
    act(() => {
      readHook.result.current.recordFailure({
        id: "inventory:directory:/removed/repo",
        label: "GitHub PRs",
        scopeLabel: "removed",
        error: "404 Not Found",
      });
      readHook.result.current.recordSuccess({
        id: `inventory:${LOCAL_PROJECT.key}`,
        label: "GitHub PRs",
        scopeLabel: "acme",
      });
    });
    expect(readHook.result.current.health.sources).toHaveLength(2);
    act(() => {
      readHook.result.current.pruneProjects(new Set([LOCAL_PROJECT.key]));
    });
    expect(readHook.result.current.health.sources).toHaveLength(1);
    expect(readHook.result.current.health.sources[0]!.ok).toBe(true);
  });

  it("names a local-only receipt's branch as the local branch Local delivery lands into", () => {
    const localOnlyProject: FactoryProjectOption = {
      key: "directory:/Users/dev/scratch",
      label: "scratch",
      path: "/Users/dev/scratch",
      isGitRepository: true,
      tracked: true,
    };
    const { result } = renderHook(() => useFactoryGuidedWorkspace({
      primaryProject: localOnlyProject,
      localMachineLabel: "This Mac",
      // A policy that fell back to the remote default ref still lands into local main.
      autopilotSnapshot: makeAutopilotSnapshot(localOnlyProject.key),
      localItems: [],
      queueItems: [],
      readHealth: { sources: [] },
      readHealthBySource: {},
      attemptsByItem: {},
    }));

    expect(result.current.setupReceipt?.localOnly).toBe(true);
    expect(result.current.setupReceipt?.checkout.branch).toBe("main");
  });

  it("handles Stuck problem recovery actions on background PRs via itemById and opens pre-filled fix Brief", async () => {
    const failedPrProjection: FactoryProjectProjection = {
      ...makeEmptyProjection(LOCAL_PROJECT.key),
      pullRequests: [
        {
          number: 88,
          title: "Fix flaky archive upload check",
          url: "https://github.com/acme/app/pull/88",
          lifecycle: "open",
          draft: true,
          firstParty: true,
          revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
          activity: {
            checks: "failed",
            review: "review_required",
            updatedAt: NOW - 25 * 60_000,
          },
          localState: {
            agentRunning: false,
            snoozed: false,
            settled: false,
            mergeable: "mergeable",
            threads: [{ threadRef: "pwragent://thread/thr-88?backend=codex", running: false, snoozed: false, settled: false, title: "Fix archive upload" }],
          },
        },
      ],
    };

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => failedPrProjection),
      readFactoryLocalItems: vi.fn(async () => []),
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(LOCAL_PROJECT.key, "semi_auto", [
        {
          id: "run-88",
          projectKey: LOCAL_PROJECT.key,
          prNumber: 88,
          repository: "acme/app",
          repositoryId: "github.com/acme/app",
          status: "waiting",
          stage: "verify",
          source: {
            kind: "manual_pr",
            repository: "acme/app",
            repositoryId: "github.com/acme/app",
            prNumber: 88,
            url: "https://github.com/acme/app/pull/88",
          },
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
          approvals: [],
          policy: makeAutopilotSnapshot(LOCAL_PROJECT.key, "semi_auto").policy,
          threads: {},
          steps: [],
          createdAt: NOW - 30 * 60_000,
          updatedAt: NOW - 25 * 60_000,
        } as unknown as FactoryAutopilotProjectSnapshot["runs"][number],
      ])),
      getNavigationLaunchpadConfig: vi.fn(async () => ({
        backend: "codex",
        availableBackends: ["codex"],
        modelsByBackend: { codex: [] },
        defaultModelByBackend: {},
      })),
      materializeDirectoryLaunchpad: vi.fn(async () => ({ threadId: "thr-fix", threadRef: "pwragent://thread/thr-fix?backend=codex" })),
      submitThreadReply: vi.fn(async () => ({ ok: true })),
      openFactoryThread: vi.fn(async () => undefined),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    const stuckRegion = await screen.findByRole("region", { name: "Stuck" });
    await act(async () => {
      fireEvent.click(within(stuckRegion).getByRole("button", { name: /#88 Fix flaky archive upload check/i }));
    });

    const detail = await screen.findByTestId("factory-problem-detail");
    const fixButton = within(detail).getByRole("button", { name: "Start fix thread" });
    await act(async () => {
      fireEvent.click(fixButton);
    });

    // Opening Start fix thread on a background PR opens the Brief overlay pre-filled for PR #88.
    expect(await screen.findByRole("dialog")).toHaveTextContent(/Fix failing CI checks on PR #88/i);
  });

  it("MBT/DST regression: preserves monotonic attempt numbering across dismiss, guards non-failed retry, and prevents same-ms receipt ID collisions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const { result } = renderHook(() => useFactoryActionReceipts());
    const handler = vi.fn();

    let first!: ReturnType<typeof result.current.begin>;
    let concurrent!: ReturnType<typeof result.current.begin>;
    act(() => {
      result.current.registerRetryHandler("open_pr:thr-1", handler);
      first = result.current.begin({ actionKey: "open_pr:thr-1", verb: "Open PR", itemTitle: "Add checksum", itemId: "item-1" });
      concurrent = result.current.begin({ actionKey: "open_pr:thr-1", verb: "Open PR", itemTitle: "Add checksum", itemId: "item-1" });
    });

    // Two begins in the same millisecond must never collide on ID.
    expect(first.id).not.toBe(concurrent.id);

    // Calling retryAndExecute on a non-failed (requested) receipt must be a no-op and not fire handler.
    let invalidRetry: unknown;
    act(() => {
      invalidRetry = result.current.retryAndExecute(first.id);
    });
    expect(invalidRetry).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();

    // Fail attempt 1, dismiss it, then begin again -> MUST be attempt 2+ and keep both attempts in history.
    act(() => {
      result.current.fail({
        id: first.id,
        failedAt: 1,
        code: "timeout",
        reason: "Timed out",
        createdNothing: true,
      });
    });
    act(() => {
      result.current.dismiss(first.id);
      result.current.dismiss(concurrent.id);
    });

    let afterDismiss!: ReturnType<typeof result.current.begin>;
    act(() => {
      afterDismiss = result.current.begin({ actionKey: "open_pr:thr-1", verb: "Open PR", itemTitle: "Add checksum", itemId: "item-1" });
      result.current.materialize(afterDismiss.id, { label: "PR #12 opened" });
    });
    expect(afterDismiss.attempt).toBeGreaterThanOrEqual(2);
    expect(result.current.attemptsForItem("item-1")).toHaveLength(2);
  });

  it("DST/scaling regression: fences stale out-of-order read health updates and preserves object identity on unchanged entries", () => {
    const { result } = renderHook(() => useFactoryReadHealth());

    act(() => {
      result.current.recordSuccess({
        id: "inventory:directory:/acme",
        label: "Pull requests",
        scopeLabel: "acme",
        observedAt: NOW,
      });
    });
    const afterSuccess = result.current.sourcesById;

    // Out-of-order stale failure (earlier timestamp) MUST NOT overwrite newer success.
    act(() => {
      result.current.recordFailure({
        id: "inventory:directory:/acme",
        label: "Pull requests",
        scopeLabel: "acme",
        error: "Stale timeout",
        attemptedAt: NOW - 5_000,
      });
    });
    expect(result.current.sourcesById["inventory:directory:/acme"]?.ok).toBe(true);
    expect(result.current.sourcesById).toBe(afterSuccess);

    // Identical repeated success MUST preserve sourcesById reference (O(1) no-op on unchanged projects).
    act(() => {
      result.current.recordSuccess({
        id: "inventory:directory:/acme",
        label: "Pull requests",
        scopeLabel: "acme",
        observedAt: NOW,
      });
    });
    expect(result.current.sourcesById).toBe(afterSuccess);
  });

  it("Parity & isolation regression: online remote pinned Refinery is active in fleetHealth and PR numbers never collide across projects", () => {
    const onlineRemotePolicy = {
      ...makeOfflineRefineryPolicy("github.com/acme/app"),
      hosts: [
        {
          instanceId: "local",
          instanceLabel: "This Mac",
          isLocal: true,
          status: "connected" as const,
          supportsRemotePolicy: true,
          canTogglePolicy: true,
          refineryEligible: true,
          hasCheckout: true,
        },
        {
          instanceId: "peer-mini",
          instanceLabel: "Mac Mini",
          isLocal: false,
          status: "connected" as const,
          supportsRemotePolicy: true,
          canTogglePolicy: true,
          refineryEligible: true,
          hasCheckout: true,
        },
      ],
      authority: {
        repositoryKey: "github.com/acme/app",
        role: "standby" as const,
        authorized: false,
        mode: "pinned" as const,
        activeHostInstanceId: "peer-mini",
        activeHostLabel: "Mac Mini",
        epoch: 2,
        reason: "pinned_remote" as const,
        detail: "Pinned to Mac Mini",
      },
    };

    const otherRepoFailedPr = {
      id: "other:pr:88",
      projectKey: "directory:/other-repo",
      section: "needs_you",
      hasOwningThread: false,
      row: {
        title: "Unrelated repo PR #88",
        pr: {
          number: 88,
          activity: { checks: "failed", updatedAt: NOW - 10 * 60_000 },
          localState: { agentRunning: false },
        },
      },
    } as unknown as Parameters<typeof useFactoryGuidedWorkspace>[0]["queueItems"][number];

    const { result } = renderHook(() => useFactoryGuidedWorkspace({
      primaryProject: LOCAL_PROJECT,
      localMachineLabel: "This Mac",
      autopilotSnapshot: makeAutopilotSnapshot(LOCAL_PROJECT.key, "semi_auto", [
        {
          id: "run-88",
          projectKey: LOCAL_PROJECT.key,
          prNumber: 88,
          repository: "acme/app",
          repositoryId: "github.com/acme/app",
          status: "waiting",
          stage: "verify",
          source: { kind: "manual_pr", repository: "acme/app", repositoryId: "github.com/acme/app", prNumber: 88, url: "https://github.com/acme/app/pull/88" },
          spec: { required: false, approved: false },
          review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
          approvals: [],
          policy: makeAutopilotSnapshot(LOCAL_PROJECT.key, "semi_auto").policy,
          threads: {},
          steps: [],
          createdAt: NOW - 30 * 60_000,
          updatedAt: NOW - 25 * 60_000,
        } as unknown as FactoryAutopilotProjectSnapshot["runs"][number],
      ]),
      federationPolicy: onlineRemotePolicy,
      fleetEntry: { projectKey: LOCAL_PROJECT.key, label: LOCAL_PROJECT.label, inventory: makeEmptyProjection(LOCAL_PROJECT.key), details: new Map() },
      localItems: [],
      queueItems: [otherRepoFailedPr],
      readHealth: { sources: [] },
      readHealthBySource: {},
      attemptsByItem: {},
    }));

    // An active Refinery coordinates the work. The authority summary and merge gate leave landing with the operator.
    expect(result.current.setupAuthority?.rows.find((r) => r.id === "land")?.health).toBe("ok");
    expect(result.current.setupGates.find((g) => g.id === "merge")?.autonomousMerge).toBe("none");
    expect(result.current.fleetHealth.refinery.state).toBe("active");

    // Project isolation: PR #88 in /other-repo MUST NOT match Project A's run #88!
    expect(result.current.problems.some((p) => p.subjectItemId === "other:pr:88")).toBe(false);
  });

  it("DST async-race regression: fences stale mount readFactoryLocalItems rejection arriving after a newer focus read succeeded", async () => {
    let rejectFirst!: (err: Error) => void;
    const firstRead = new Promise<FactoryLocalItem[]>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const freshItem = makeLocalPrePrItem({ title: "Fresh focus-read item" });
    let callCount = 0;
    const readFactoryLocalItems = vi.fn(() => {
      callCount += 1;
      return callCount === 1 ? firstRead : Promise.resolve([freshItem]);
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [LOCAL_PROJECT]),
      readFactoryProject: vi.fn(async () => makeEmptyProjection(LOCAL_PROJECT.key)),
      readFactoryLocalItems,
      factoryAutopilot: vi.fn(async () => makeAutopilotSnapshot(LOCAL_PROJECT.key, "off")),
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      openFactoryThread: vi.fn(async () => undefined),
      onAgentEvent: vi.fn(() => () => undefined),
    });

    render(<FactoryWindow />);

    // Wait for initial mount read (#1) to start, then trigger a newer focus read (#2) that succeeds first.
    await waitFor(() => expect(readFactoryLocalItems).toHaveBeenCalledTimes(1));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect((await screen.findAllByText("Fresh focus-read item")).length).toBeGreaterThan(0);

    // Now the stale initial mount read (#1) rejects late -> MUST NOT flip read health to failed or overwrite rows!
    await act(async () => {
      rejectFirst(new Error("Stale mount timeout"));
      await Promise.resolve();
    });

    expect(screen.getAllByText("Fresh focus-read item").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("factory-read-health-trigger")).toBeNull();
  });
});
