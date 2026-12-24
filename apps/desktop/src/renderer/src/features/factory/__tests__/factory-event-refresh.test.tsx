import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { classifyFactoryAgentEventRefresh } from "../factory-event-refresh";
import { FactoryWindow, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS } from "../FactoryWindow";

const projectKey = "directory:/example/pwragent";
const projectOption = {
  key: projectKey,
  label: "PwrAgnt",
  path: "/example/pwragent",
  tracked: true,
  origin: { owner: "pwrdrvr", repository: "PwrAgent" },
  repositoryKey: "github.com/pwrdrvr/pwragent",
};

function makeEmptyProjection(): FactoryProjectProjection {
  return {
    projectKey,
    inventory: "observed",
    truncated: false,
    authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
    repository: { host: "github.com", owner: "pwrdrvr", name: "PwrAgent", id: "repo-1", repositoryKey: "github.com/pwrdrvr/pwragent" },
    pullRequests: [],
  };
}

function makeRemoteLocalItem(): FactoryLocalItem {
  return {
    key: "thread:m2-max:acp:antigravity:m2-thr-1",
    projectKey,
    projectLabel: "PwrAgnt",
    repositoryKey: "github.com/pwrdrvr/pwragent",
    ownerProjectKey: "directory:/Users/m2max/code/PwrAgnt",
    backend: "acp:antigravity",
    threadId: "m2-thr-1",
    threadRef: "pwragent://thread/m2-thr-1?backend=acp%3Aantigravity&instanceId=m2-max",
    title: "Eval: Differential parity",
    peer: { instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" },
    worktreePath: "/Users/m2max/.pwragent/worktrees/wt1/PwrAgnt",
    branch: "feat/parity-audit",
    detached: false,
    baseBranch: "main",
    headOid: "a".repeat(40),
    agentRunning: false,
    lastActivityAt: 1_790_000_000_000,
    git: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
    },
    review: { status: "none", open: 0, rounds: 0 },
    workflowId: "pr-late",
    workflowName: "PR Late (Standard)",
    prMode: "late",
    plan: [
      {
        step: { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true },
        phase: "pre_pr",
        status: "done",
      },
      {
        step: { id: "review", kind: "review", label: "/review", gate: "auto", enabled: true },
        phase: "pre_pr",
        status: "current",
        subLabel: "Not run",
      },
    ],
    disposition: {
      lane: "needs_you",
      reasonRank: 2,
      pill: "Run /review",
      pillKind: "decision",
      reasonLine: "/review · Not run",
      auto: false,
      nextStep: {
        step: { id: "review", kind: "review", label: "/review", gate: "auto", enabled: true },
        phase: "pre_pr",
        status: "current",
        subLabel: "Not run",
      },
    },
    badges: [],
  };
}

describe("classifyFactoryAgentEventRefresh", () => {
  const known = {
    prThreadIds: new Set(["pr-thr-1"]),
    localThreadIds: new Set(["local-thr-1"]),
  };

  it("unwraps remote navigation/invalidated envelopes via sourceMethod and batch threadIds", () => {
    const gitEvent = {
      federationTarget: { scope: "remote" as const, instanceId: "m2-max" },
      notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "navigation/threadGitWorkingState/updated", worktreePath: "/wt" },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(gitEvent, known)).toEqual({
      refreshPrProjection: false,
      refreshLocalItems: true,
    });

    const batchSettleEvent = {
      federationTarget: { scope: "remote" as const, instanceId: "m2-max" },
      notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "thread/settled/updated", threadIds: ["pr-thr-1", "other-thr"] },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(batchSettleEvent, known)).toEqual({
      refreshPrProjection: true,
      refreshLocalItems: true,
    });

    const remotePrEvent = {
      federationTarget: { scope: "remote" as const, instanceId: "m2-max" },
      notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "thread/pullRequests/updated", threadId: "m2-new" },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(remotePrEvent, known)).toEqual({
      refreshPrProjection: true,
      refreshLocalItems: true,
    });

    const remoteTurnEvent = {
      federationTarget: { scope: "remote" as const, instanceId: "m2-max" },
      notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "turn/completed", threadId: "m2-new" },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(remoteTurnEvent, known)).toEqual({
      refreshPrProjection: false,
      refreshLocalItems: true,
    });
  });

  it("refreshes both PR projections and pre-PR items on peer connectivity transitions", () => {
    const peerEvent = {
      notification: {
        method: "federation/peerStatus/changed",
        params: { instanceId: "m2-max", status: "connected" },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(peerEvent, known)).toEqual({
      refreshPrProjection: true,
      refreshLocalItems: true,
      stopAfterRefresh: true,
    });
  });

  it("refreshes local items when a local thread/todos/changed event targets a thread in prThreadIds", () => {
    const postMergeTodoEvent = {
      notification: {
        method: "thread/todos/changed",
        params: { backend: "codex", threadId: "pr-thr-1", at: 1_790_000_000_000 },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(postMergeTodoEvent, known)).toEqual({
      refreshPrProjection: true,
      refreshLocalItems: true,
    });
  });

  it("ignores unrelated local turns and remote factory/reviewCoverage/updated noise", () => {
    const unrelatedLocalTurn = {
      notification: {
        method: "turn/started",
        params: { threadId: "voice-manager-thr" },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(unrelatedLocalTurn, known)).toEqual({
      refreshPrProjection: false,
      refreshLocalItems: false,
    });

    const remoteCoverageNoise = {
      federationTarget: { scope: "remote" as const, instanceId: "m2-max" },
      notification: {
        method: "factory/reviewCoverage/updated",
        params: { projectKey },
      },
    } as unknown as AgentEvent;
    expect(classifyFactoryAgentEventRefresh(remoteCoverageNoise, known)).toEqual({
      refreshPrProjection: false,
      refreshLocalItems: false,
    });
  });
});

describe("FactoryWindow federated remote refresh & action routing", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("drops the selected #5779 local drawer on a status-only squash merge despite a late focus read", async () => {
    vi.useFakeTimers();
    const id = "01a2a694-cdcf-7f80-879d-05bd4c1f46a7";
    const item: FactoryLocalItem = {
      ...makeRemoteLocalItem(), key: `thread:codex:${id}`, threadId: id, threadRef: `pwragent://thread/codex/${id}`,
      title: "Token Renewal Message Mismatch", backend: "codex", peer: undefined, ownerProjectKey: projectKey,
      branch: undefined, detached: true, headOid: "69d4db945c5418cd1eb2eec21e45415ccc96b3d3",
    };
    const stale = Promise.withResolvers<FactoryLocalItem[]>();
    const readLocals = vi.fn(async (): Promise<FactoryLocalItem[]> => [])
      .mockResolvedValueOnce([item]).mockReturnValueOnce(stale.promise);
    let emit!: (event: AgentEvent) => void;
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [projectOption], openFactoryThread: vi.fn(), readFactoryProject: async () => makeEmptyProjection(),
      readFactoryLocalItems: readLocals, onAgentEvent: (cb: typeof emit) => { emit = cb; return () => {}; },
    });
    render(<FactoryWindow />);
    await act(async () => {});
    fireEvent.click(screen.getAllByText(item.title)[0]!);
    expect(screen.getByTestId("factory-local-drawer")).toHaveTextContent(item.title);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(readLocals).toHaveBeenCalledTimes(2);
    act(() => emit({
      backend: "codex", notification: { method: "pullRequest/status/updated", params: {
        prKey: "github.com/pwrdrvr/pwragent#5779",
        pr: { provider: "github.com", org: "pwrdrvr", repo: "PwrAgent", number: 5779,
          url: "https://github.com/pwrdrvr/PwrAgent/pull/5779", state: "passing", lifecycleState: "merged", headSha: item.headOid },
      } },
    } as AgentEvent));
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS + 50); });
    await act(async () => { stale.resolve([item]); });
    expect(readLocals).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId("factory-local-drawer")).toBeNull();
    expect(screen.queryAllByText(item.title)).toHaveLength(0);
  });

  it.each(["pr-late", "repo"])("refreshes remote items and routes only peer-safe actions for %s", async (workflowId) => {
    vi.useFakeTimers();
    let emitEvent: ((event: AgentEvent) => void) | undefined;
    const remote = makeRemoteLocalItem();
    remote.workflowId = workflowId;
    if (workflowId === "repo") remote.workflowName = "Team review";
    const readFactoryLocalItems = vi.fn(async () => [remote]);
    const advanceFactoryLocalStep = vi.fn(async () => ({ ok: true as const, action: "started_review" }));
    const readFactoryProject = vi.fn(async () => makeEmptyProjection());

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [projectOption]),
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      readFactoryLocalItems,
      advanceFactoryLocalStep,
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn((cb: (event: AgentEvent) => void) => {
        emitEvent = cb;
        return () => {
          emitEvent = undefined;
        };
      }),
    });

    render(<FactoryWindow />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(readFactoryLocalItems).toHaveBeenCalledTimes(1);

    // 1. Remote navigation/invalidated wrapping git working state triggers debounced refresh.
    act(() => {
      emitEvent?.({
        backend: "acp:antigravity",
        federationTarget: { scope: "remote", instanceId: "m2-max" },
        notification: {
          method: "navigation/invalidated",
          params: { sourceMethod: "navigation/threadGitWorkingState/updated", worktreePath: "/wt" },
        },
      } as unknown as AgentEvent);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS + 50);
    });
    expect(readFactoryLocalItems).toHaveBeenCalledTimes(2);

    // 2. Peer connectivity change refreshes pre-PR items.
    act(() => {
      emitEvent?.({
        backend: "codex",
        notification: {
          method: "federation/peerStatus/changed",
          params: { instanceId: "m2-max", status: "connected" },
        },
      } as unknown as AgentEvent);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS + 50);
    });
    expect(readFactoryLocalItems).toHaveBeenCalledTimes(3);

    // 3. Clicking the primary step button forwards instanceId and ownerProjectKey to the owning peer.
    await act(async () => {
      await Promise.resolve();
    });
    if (workflowId === "pr-late") {
      expect(screen.queryByRole("button", { name: "Run /review" })).toBeNull();
      expect(screen.getByRole("button", { name: "Open thread" })).toBeEnabled();
      expect(advanceFactoryLocalStep).not.toHaveBeenCalled();
      return;
    }
    const actionButton = screen.getByRole("button", { name: "Run /review" });
    await act(async () => {
      fireEvent.click(actionButton);
      await Promise.resolve();
    });
    expect(advanceFactoryLocalStep).toHaveBeenCalledWith(
      expect.objectContaining({
        projectKey,
        backend: "acp:antigravity",
        threadId: "m2-thr-1",
        stepId: "review",
        instanceId: "m2-max",
        ownerProjectKey: "directory:/Users/m2max/code/PwrAgnt",
      }),
    );
  });

  it("shows a user-facing toast when Start next chunk returns ineligible", async () => {
    const continuationItem: FactoryLocalItem = {
      ...makeRemoteLocalItem(),
      disposition: {
        lane: "needs_you",
        reasonRank: 1,
        pill: "Start next chunk",
        pillKind: "decision",
        reasonLine: "PR #88 merged · 2 steps left",
        auto: false,
      },
      continuation: {
        status: "ready",
        trigger: "plan_steps",
        mergedPr: {
          prKey: "github.com/pwrdrvr/pwragent#88",
          prNumber: 88,
          prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/88",
        },
        plan: {
          cardId: "todo-1",
          cardTitle: "Audit plan",
          cardKey: "plan",
          totalSteps: 3,
          completedSteps: 1,
          remainingSteps: 2,
          nextSteps: ["Wave 2"],
        },
        loopEnabled: false,
        waveCount: 1,
        autoEligible: false,
      },
    };
    const controlFactoryThreadContinuation = vi.fn(async () => ({
      ok: true as const,
      action: "dispatch" as const,
      status: "ineligible" as const,
      waveCount: 1,
    }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: vi.fn(async () => [projectOption]),
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject: vi.fn(async () => makeEmptyProjection()),
      readFactoryLocalItems: vi.fn(async () => [continuationItem]),
      controlFactoryThreadContinuation,
      readFactoryWorkflowLibrary: vi.fn(async () => ({ workflows: [], snippets: [], assignments: {} })),
      onAgentEvent: vi.fn(() => () => {}),
    });

    render(<FactoryWindow />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const startButtons = screen.getAllByRole("button", { name: "Start next chunk" });
    await act(async () => {
      fireEvent.click(startButtons[0]!);
      await Promise.resolve();
    });

    expect(controlFactoryThreadContinuation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "dispatch",
        prNumber: 88,
      }),
    );
    expect(
      screen.getAllByText(/no longer eligible to start the next chunk/i).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId("factory-receipt-card")).toHaveTextContent(/no longer eligible to start the next chunk/i);
  });
});
