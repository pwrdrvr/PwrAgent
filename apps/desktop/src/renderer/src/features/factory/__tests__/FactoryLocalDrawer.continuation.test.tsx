import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { FactoryLocalDrawer } from "../FactoryLocalDrawer";
import { buildFactoryQueueItem } from "../factory-queue-model";
import { localItemToFactoryRow } from "../factory-board";

afterEach(cleanup);

function makeContinuationLocalItem(overrides: Partial<FactoryLocalItem> = {}): FactoryLocalItem {
  return {
    key: "thread:m2-max:codex:thr-multi",
    projectKey: "directory:/example/pwragent",
    projectLabel: "PwrAgnt",
    repositoryKey: "github.com/pwrdrvr/pwragent",
    ownerProjectKey: "directory:/Users/m2max/repos/PwrAgnt",
    backend: "codex",
    threadId: "thr-multi",
    threadRef: "pwragent://thread/thr-multi?backend=codex&instanceId=m2-max",
    title: "Multi-wave engineering audit",
    peer: { instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" },
    branch: "feat/wave-1",
    detached: false,
    baseBranch: "main",
    headOid: "a".repeat(40),
    agentRunning: false,
    lastActivityAt: 1_795_000_000_000,
    git: {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseAheadCommitCount: 0,
    },
    review: { status: "none", open: 0, rounds: 0 },
    workflowId: "pr-late",
    workflowName: "PR Late (Standard)",
    prMode: "late",
    plan: [],
    disposition: {
      lane: "needs_you",
      reasonRank: 2,
      pill: "PR #42 merged",
      pillKind: "decision",
      reasonLine: "PR #42 merged · Start next chunk (2 steps left)",
      auto: false,
    },
    badges: [],
    continuationLoopEnabled: false,
    continuation: {
      status: "ready",
      trigger: "plan_steps",
      mergedPr: {
        prKey: "github.com/pwrdrvr/pwragent#42",
        prNumber: 42,
        prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
        title: "Wave 1 audit fixes",
        mergedAt: 1_794_999_000_000,
      },
      plan: {
        cardId: "todo-plan",
        cardTitle: "Audit Waves",
        cardKey: "plan",
        totalSteps: 4,
        completedSteps: 2,
        remainingSteps: 2,
        nextSteps: [
          "Wave 3: harden IPC mappers",
          "Wave 4: tighten SQLite budgets",
        ],
      },
      loopEnabled: false,
      waveCount: 1,
      autoEligible: false,
    },
    ...overrides,
  };
}

describe("Factory post-merge continuation queue & drawer UI", () => {
  it("routes a continuation-ready federated item into Needs you with host attribution", () => {
    const localItem = makeContinuationLocalItem();
    const row = localItemToFactoryRow(localItem);
    const queueItem = buildFactoryQueueItem({
      projectKey: localItem.projectKey,
      projectLabel: localItem.projectLabel,
      row,
    });
    expect(queueItem.section).toBe("needs_you");
    expect(queueItem.reasonLine).toBe("PR #42 merged · Start next chunk (2 steps left)");
    expect(queueItem.hostLabel).toBe("M2 Max");
    expect(queueItem.canDirectMerge).toBe(false);
  });

  it("renders continuation steps and dispatches Start next chunk, Dismiss, and Loop controls", () => {
    const localItem = makeContinuationLocalItem();
    const onControlContinuation = vi.fn();

    render(
      <FactoryLocalDrawer
        item={localItem}
        showRepo
        snippets={[]}
        skills={[]}
        drawerRef={createRef<HTMLElement>()}
        titleRef={createRef<HTMLHeadingElement>()}
        onClose={vi.fn()}
        onOpenThread={vi.fn()}
        onEditWorkflow={vi.fn()}
        onAdvanceStep={vi.fn()}
        onControlContinuation={onControlContinuation}
      />,
    );

    const card = screen.getByTestId("factory-continuation-card");
    expect(card).toHaveTextContent("PR #42 merged");
    expect(card).toHaveTextContent("Audit Waves");
    expect(card).toHaveTextContent("2 of 4 done · 2 remaining");
    expect(card).toHaveTextContent("Wave 3: harden IPC mappers");

    fireEvent.click(screen.getByTestId("factory-continuation-start"));
    expect(onControlContinuation).toHaveBeenLastCalledWith({
      action: "dispatch",
      prKey: "github.com/pwrdrvr/pwragent#42",
      prNumber: 42,
      prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
    });

    fireEvent.click(screen.getByTestId("factory-continuation-dismiss"));
    expect(onControlContinuation).toHaveBeenLastCalledWith({
      action: "dismiss",
      prKey: "github.com/pwrdrvr/pwragent#42",
      prNumber: 42,
      prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
    });

    fireEvent.click(screen.getByTestId("factory-continuation-loop-toggle"));
    expect(onControlContinuation).toHaveBeenLastCalledWith({
      action: "set_loop",
      loopEnabled: true,
    });
  });
});
