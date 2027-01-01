import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  type FactoryLaunchUxActionState,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import { FactoryLocalDrawer } from "../FactoryLocalDrawer";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const POLICY_KEY = "policy-v1";

function buildDrawerItem(
  uxAction: FactoryLaunchUxActionState | undefined,
  overrides?: Partial<FactoryLocalItem>,
): FactoryLocalItem {
  const workflow = BUILTIN_FACTORY_WORKFLOWS.find((entry) => entry.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
  const headOid = overrides?.headOid ?? uxAction?.headOid ?? HEAD;
  const git = {
    dirtyFiles: 0,
    dirtyAdditions: 12,
    dirtyDeletions: 2,
    untrackedFiles: 0,
    unpushedCommits: 1,
    baseTipCommit: BASE,
    baseAheadCommitCount: 1,
    baseBehindCommitCount: 0,
    isBehindBase: false,
    ...(overrides?.git ?? {}),
  };
  const review = { status: "none" as const, open: 0, rounds: 0 };
  const { plan, badges } = deriveLocalPrePrPlan(
    {
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      policyKey: POLICY_KEY,
      branchReady: true,
      headOid,
      agentRunning: false,
      git,
      review,
    },
    workflow.steps,
  );
  const disposition = disposeLocalThread({
    plan,
    autopilotMode: "semi_auto",
    headOid,
    agentRunning: false,
    uxAction,
  });
  return {
    key: "thread:codex:t-ux",
    projectKey: "directory:/repo",
    projectLabel: "PwrAgnt",
    ownerProjectKey: "directory:/repo",
    backend: "codex",
    threadId: "t-ux",
    threadRef: "pwragent://thread/t-ux?backend=codex",
    title: "Add UX drawer control",
    worktreePath: "/repo/wt",
    branch: "feat/ux-control",
    detached: false,
    baseBranch: "main",
    headOid,
    agentRunning: false,
    lastActivityAt: 1_790_000_000_000,
    git,
    review,
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    workflowName: workflow.name,
    policyKey: POLICY_KEY,
    prMode: "late",
    plan,
    disposition,
    badges,
    ...(uxAction ? { uxAction } : {}),
    ...overrides,
  };
}

function renderDrawer(item: FactoryLocalItem, onRunUxAction = vi.fn(), onOpenThread = vi.fn()) {
  return render(
    <FactoryLocalDrawer
      item={item}
      showRepo={false}
      snippets={[]}
      skills={[]}
      drawerRef={createRef()}
      titleRef={createRef()}
      onClose={vi.fn()}
      onOpenThread={onOpenThread}
      onEditWorkflow={vi.fn()}
      onAdvanceStep={vi.fn()}
      onRunUxAction={onRunUxAction}
    />,
  );
}

describe("FactoryLaunchUxActionCard in FactoryLocalDrawer", () => {
  afterEach(() => {
    cleanup();
  });

  it("explains why a clean restart is necessary, requires separate consent checkbox, and supports decline", () => {
    const onRunUxAction = vi.fn();
    const item = buildDrawerItem({
      kind: "restart_design",
      policy: "auto",
      headOid: HEAD,
      baseOid: BASE,
      policyKey: POLICY_KEY,
      restartBaselineOid: BASE,
      preservedCommitCount: 2,
      lateDesign: false,
      explanation: "This branch already touches UI files. A clean restart is necessary because Factory never backdates evidence.",
    });

    renderDrawer(item, onRunUxAction);

    expect(screen.getByTestId("factory-ux-action-card")).toHaveTextContent(/clean restart is necessary/i);
    expect(screen.getByTestId("factory-ux-action-card")).toHaveTextContent(/UX review: auto\. This action does not change it/i);

    // Clicking Prepare opens separate consent; Decline triggers nothing.
    fireEvent.click(screen.getByTestId("factory-ux-prepare-restart"));
    const confirmBtn = screen.getByTestId("factory-ux-confirm-restart");
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(screen.getByTestId("factory-ux-decline"));
    expect(onRunUxAction).not.toHaveBeenCalled();

    // Re-open, check separate consent checkbox, then confirm.
    fireEvent.click(screen.getByTestId("factory-ux-prepare-restart"));
    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    expect(screen.getByTestId("factory-ux-confirm-restart")).toBeEnabled();
    fireEvent.click(screen.getByTestId("factory-ux-confirm-restart"));

    expect(onRunUxAction).toHaveBeenCalledTimes(1);
    expect(onRunUxAction).toHaveBeenCalledWith({
      action: "restart_baseline",
      projectKey: "directory:/repo",
      backend: "codex",
      threadId: "t-ux",
      restartConsent: {
        headOid: HEAD,
        baseOid: BASE,
        policyKey: POLICY_KEY,
        baselineOid: BASE,
      },
    });
  });

  it("offers explicit operator approval for Claude opus[1m] high upfront design and resets confirmation on head change", () => {
    const onRunUxAction = vi.fn();
    const initial = buildDrawerItem({
      kind: "start_design",
      policy: "required",
      headOid: BASE,
      baseOid: BASE,
      policyKey: POLICY_KEY,
      preservedRef: "refs/pwragent/ux-preserved/feat-ux-control-aaaaaaaaaaaa-1234",
      preservedHeadOid: HEAD,
      explanation: "Clean planning baseline ready.",
    }, { headOid: BASE });

    const { rerender } = renderDrawer(initial, onRunUxAction);
    expect(screen.getByTestId("factory-ux-action-card")).toHaveTextContent("refs/pwragent/ux-preserved/feat-ux-control-aaaaaaaaaaaa-1234");

    fireEvent.click(screen.getByTestId("factory-ux-prepare-design"));
    expect(screen.getByTestId("factory-ux-confirm")).toHaveTextContent(/paid Claude turn.*opus\[1m\] at high effort/i);

    // Head changes while approval box is open -> stale confirmation closes automatically!
    const movedHead = "c".repeat(40);
    const updated = buildDrawerItem({
      kind: "start_design",
      policy: "required",
      headOid: movedHead,
      baseOid: BASE,
      policyKey: POLICY_KEY,
      explanation: "Clean planning baseline ready.",
    }, { headOid: movedHead });
    rerender(
      <FactoryLocalDrawer
        item={updated}
        showRepo={false}
        snippets={[]}
        skills={[]}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onOpenThread={vi.fn()}
        onEditWorkflow={vi.fn()}
        onAdvanceStep={vi.fn()}
        onRunUxAction={onRunUxAction}
      />,
    );
    expect(screen.queryByTestId("factory-ux-confirm")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("factory-ux-prepare-design"));
    fireEvent.click(screen.getByTestId("factory-ux-confirm-design"));
    expect(onRunUxAction).toHaveBeenCalledWith({
      action: "start_design",
      projectKey: "directory:/repo",
      backend: "codex",
      threadId: "t-ux",
      approval: {
        headOid: movedHead,
        baseOid: BASE,
        policyKey: POLICY_KEY,
      },
    });
  });

  it("offers same-child review approval, opens UX child, hides launch buttons while pending, and hides card for remote peers", () => {
    const onRunUxAction = vi.fn();
    const onOpenThread = vi.fn();
    const reviewItem = buildDrawerItem({
      kind: "review_implementation",
      policy: "auto",
      headOid: HEAD,
      baseOid: BASE,
      policyKey: POLICY_KEY,
      childThreadId: "claude-child-7",
      childThreadRef: "pwragent://thread/claude-child-7?backend=claude",
      designHeadOid: BASE,
      designTurnId: "design-turn-7",
      explanation: "Upfront UX design passed. Approve follow-up review in the same child.",
    });

    const { rerender } = renderDrawer(reviewItem, onRunUxAction, onOpenThread);
    fireEvent.click(screen.getByRole("button", { name: /Open UX thread/i }));
    expect(onOpenThread).toHaveBeenCalledWith("pwragent://thread/claude-child-7?backend=claude");

    fireEvent.click(screen.getByTestId("factory-ux-prepare-review"));
    fireEvent.click(screen.getByTestId("factory-ux-confirm-review"));
    expect(onRunUxAction).toHaveBeenCalledWith({
      action: "review_implementation",
      projectKey: "directory:/repo",
      backend: "codex",
      threadId: "t-ux",
      approval: {
        headOid: HEAD,
        baseOid: BASE,
        policyKey: POLICY_KEY,
        childThreadId: "claude-child-7",
        designTurnId: "design-turn-7",
        designHeadOid: BASE,
      },
    });

    // Pending state shows Open UX child and no approval button.
    const pendingItem = buildDrawerItem({
      kind: "pending",
      policy: "auto",
      headOid: HEAD,
      baseOid: BASE,
      policyKey: POLICY_KEY,
      childThreadId: "claude-child-7",
      childThreadRef: "pwragent://thread/claude-child-7?backend=claude",
      explanation: "Claude opus[1m] is running.",
    });
    rerender(
      <FactoryLocalDrawer
        item={pendingItem}
        showRepo={false}
        snippets={[]}
        skills={[]}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onOpenThread={onOpenThread}
        onEditWorkflow={vi.fn()}
        onAdvanceStep={vi.fn()}
        onRunUxAction={onRunUxAction}
      />,
    );
    expect(screen.queryByTestId("factory-ux-prepare-design")).not.toBeInTheDocument();
    expect(screen.queryByTestId("factory-ux-prepare-review")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Open UX thread/i })).toBeInTheDocument();

    // Remote peer never shows the local approval card.
    const peerItem = buildDrawerItem(reviewItem.uxAction, {
      peer: { instanceId: "remote-1", instanceLabel: "Studio" },
    });
    rerender(
      <FactoryLocalDrawer
        item={peerItem}
        showRepo={false}
        snippets={[]}
        skills={[]}
        drawerRef={createRef()}
        titleRef={createRef()}
        onClose={vi.fn()}
        onOpenThread={onOpenThread}
        onEditWorkflow={vi.fn()}
        onAdvanceStep={vi.fn()}
        onRunUxAction={onRunUxAction}
      />,
    );
    expect(screen.queryByTestId("factory-ux-action-card")).not.toBeInTheDocument();
  });

  const restart: FactoryLaunchUxActionState = {
    kind: "restart_design",
    policy: "auto",
    headOid: HEAD,
    baseOid: BASE,
    policyKey: POLICY_KEY,
    restartBaselineOid: BASE,
    preservedCommitCount: 2,
    explanation: "A clean restart is necessary.",
  };

  it("moves focus into the confirmation and back to the button that opened it", () => {
    renderDrawer(buildDrawerItem(restart));
    screen.getByTestId("factory-ux-prepare-restart").focus();
    fireEvent.click(screen.getByTestId("factory-ux-prepare-restart"));
    const confirmation = screen.getByRole("group", { name: /^Restart feat\/ux-control from b{10}\?$/ });
    expect(confirmation).toHaveFocus();

    screen.getByTestId("factory-ux-decline").focus();
    fireEvent.click(screen.getByTestId("factory-ux-decline"));
    expect(screen.getByTestId("factory-ux-prepare-restart")).toHaveFocus();
  });

  it("does not carry restart consent over to a different baseline", () => {
    const props = {
      showRepo: false, snippets: [], skills: [], drawerRef: createRef<HTMLElement>(), titleRef: createRef<HTMLHeadingElement>(),
      onClose: vi.fn(), onOpenThread: vi.fn(), onEditWorkflow: vi.fn(), onAdvanceStep: vi.fn(), onRunUxAction: vi.fn(),
    };
    const { rerender } = render(<FactoryLocalDrawer {...props} item={buildDrawerItem(restart)} />);
    fireEvent.click(screen.getByTestId("factory-ux-prepare-restart"));
    fireEvent.click(screen.getByRole("checkbox"));
    rerender(<FactoryLocalDrawer {...props} item={buildDrawerItem({ ...restart, restartBaselineOid: "c".repeat(40) })} />);
    expect(screen.queryByTestId("factory-ux-confirm")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("factory-ux-prepare-restart"));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByTestId("factory-ux-confirm-restart")).toBeDisabled();
  });

  it("says why an action is unavailable", () => {
    const clean = buildDrawerItem(restart);
    const cases: Array<[Partial<FactoryLocalItem>, RegExp]> = [
      [{ agentRunning: true }, /current turn in this thread/i],
      [{ git: { ...clean.git, dirtyFiles: 2, untrackedFiles: 1 } }, /the 3 uncommitted files/i],
      [{ git: { ...clean.git, rebaseInProgress: true } }, /finish or abort the rebase/i],
      [{
        run: {
          backend: "codex", threadId: "t-ux", workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, done: [], resumedGates: [], updatedAt: 1,
          running: { stepId: "investigate", startedAt: 1, turnId: "paid" },
        },
      }, /running Factory step/i],
    ];
    for (const [overrides, reason] of cases) {
      renderDrawer({ ...clean, ...overrides });
      expect(screen.getByTestId("factory-ux-action-card")).toHaveTextContent(reason);
      expect(screen.getByTestId("factory-ux-prepare-restart")).toBeDisabled();
      cleanup();
    }
  });

  it("keeps one primary button while the UX action needs the operator", () => {
    const child = { childThreadId: "child", childThreadRef: "pwragent://thread/child?backend=claude" };
    const states: FactoryLaunchUxActionState[] = [
      restart,
      { ...restart, kind: "start_design" },
      { ...restart, ...child, kind: "review_implementation", designHeadOid: BASE, designTurnId: "turn" },
      { ...restart, ...child, kind: "pending", stalled: true },
      { ...restart, ...child, kind: "pending" },
    ];
    for (const state of states) {
      const { container } = renderDrawer(buildDrawerItem(state));
      expect(container.querySelectorAll(".button--primary"), state.kind).toHaveLength(1);
      cleanup();
    }
  });
});
