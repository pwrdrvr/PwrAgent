import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type {
  FactoryMergeRequest,
  FactoryMergeResult,
  FactoryQueueSnoozeRecord,
} from "@pwragent/shared/factory-proof";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
  FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import { partitionWalkthroughQueues } from "@pwragent/shared/factory-walkthrough";
import type { ThreadTodoStalenessThreadContext } from "@pwragent/shared/thread-todo-staleness";
import { ThreadTodosPanel } from "../../thread-todos/ThreadTodosPanel";
import type { ThreadTodosView } from "../../thread-todos/thread-todos-view";
import { FactoryWindow } from "../FactoryWindow";
import { FactoryViewBar, sortAndFilterFactoryScopeProjects } from "../FactoryViewBar";
import { buildFactoryRevertPrompt } from "../FactoryRevertPrModal";
import {
  isOperatorFocusFactory,
  MAX_FACTORY_QUEUE_PRS,
  type FactoryUiCommand,
  type FactoryUiCommandResult,
} from "@pwragent/shared/contracts/factory-tools";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import { buildFactoryFocusSnapshot, runFactoryUiCommand, type FactoryUiCommandContext } from "../factory-voice-focus";

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const MERGE_SHA = "c0ffee1234567890abcdef1234567890abcdef12";
const BASE_OID = "9".repeat(40);
const OBSERVED_AT = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const asterProject: FactoryProjectOption = {
  key: "directory:/example/aster",
  label: "Aster",
  path: "/example/aster",
  repositoryKey: "github.com/northwind-labs/aster",
  origin: { owner: "northwind-labs", repository: "aster" },
};

function makePrProjection(
  prs: FactoryProjectProjection["pullRequests"],
  detailsByNumber: Record<number, { files: string[]; body?: string }> = {},
) {
  return async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
    const base: FactoryProjectProjection = {
      projectKey: request.projectKey,
      authority: { source: "local_owner_github", observedAt: OBSERVED_AT },
      inventory: "observed",
      repository: {
        host: "github.com",
        id: "R_aster",
        owner: "northwind-labs",
        name: "aster",
      },
      truncated: false,
      pullRequests: prs,
    };
    const prNumber = request.selection?.number;
    if (prNumber !== undefined) {
      const pr = prs.find((entry) => entry.number === prNumber);
      const detail = detailsByNumber[prNumber] ?? { files: ["src/health.ts"] };
      if (pr) {
        return {
          ...base,
          selected: {
            kind: "observed",
            evidence: {
              pullRequest: pr,
              revisionState: "current",
              revision: pr.revision ?? { headOid: HEAD_1, baseOid: BASE_OID },
              ci: pr.activity?.checks === "passed" ? "passed" : "pending",
              review: "absent",
              reviewCoverage: "complete",
              candidate: { kind: "none" },
              digest: `digest-${prNumber}`,
              receipts: [
                {
                  kind: "test",
                  name: "unit-tests",
                  source: "github",
                  status: pr.activity?.checks === "passed" ? "current" : "pending",
                },
              ],
            },
            change: {
              body: detail.body ?? "Summary of changes.",
              files: detail.files.map((path) => ({ path, additions: 10, deletions: 2 })),
              truncated: false,
              additions: detail.files.length * 10,
              deletions: detail.files.length * 2,
              changedFiles: detail.files.length,
              visualProof: false,
            },
          },
        };
      }
    }
    return base;
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Feature 1: Stale To-Do & Plan Checklist tray", () => {
  it("hides likely-stale cards from active counts, expands with concrete reasons, supports 1-click Tidy all stale and Keep active", async () => {
    const now = Date.now();
    const stalePlan: ThreadTodo = {
      id: "todo-plan-done",
      backend: "codex",
      threadId: "thread-locked",
      kind: "reminder",
      status: "open",
      title: "Plan: PWR-226 Agent memory",
      items: Array.from({ length: 8 }, (_, idx) => ({ id: `s${idx}`, text: `Step ${idx + 1}`, checked: true })),
      createdAt: now - 16 * DAY_MS,
      updatedAt: now - 16 * DAY_MS,
    };
    const staleLocked: ThreadTodo = {
      id: "todo-locked-obe",
      backend: "codex",
      threadId: "thread-locked",
      kind: "reminder",
      status: "open",
      title: "Check follow-up question",
      items: [{ id: "q1", text: "Confirm naming?", checked: false }],
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    };
    const activeCard: ThreadTodo = {
      id: "todo-active",
      backend: "codex",
      threadId: "thread-live",
      kind: "handoff",
      status: "open",
      title: "Implement metrics endpoint",
      items: [{ id: "a1", text: "Wire prometheus counter", checked: false }],
      createdAt: now - DAY_MS,
      updatedAt: now - DAY_MS,
    };

    const stalenessMap = new Map<string, ThreadTodoStalenessThreadContext>([
      [
        buildThreadIdentityKey("codex", "thread-locked"),
        {
          threadKey: buildThreadIdentityKey("codex", "thread-locked"),
          running: false,
          locked: true,
          prs: [{ number: 4015, lifecycleState: "merged", mergedAt: now - 16 * DAY_MS }],
        },
      ],
      [
        buildThreadIdentityKey("codex", "thread-live"),
        {
          threadKey: buildThreadIdentityKey("codex", "thread-live"),
          running: false,
          prs: [{ number: 5100, lifecycleState: "open" }],
        },
      ],
    ]);

    const resolveBatch = vi.fn(async () => ({ todos: [stalePlan, staleLocked] }));
    const view: ThreadTodosView = {
      open: [activeCard, stalePlan, staleLocked],
      openByThreadKey: new Map([
        [buildThreadIdentityKey("codex", "thread-live"), [activeCard]],
        [buildThreadIdentityKey("codex", "thread-locked"), [stalePlan, staleLocked]],
      ]),
      revision: 1,
      runningIds: new Set(),
      instances: [],
      threadTitle: (todo) => (todo.threadId === "thread-locked" ? "PWR-226 Memory" : "Metrics work"),
      resolve: vi.fn(async () => undefined),
      resolveBatch,
      threadStalenessByKey: stalenessMap,
      setItemChecked: vi.fn(async () => undefined),
      run: vi.fn(async () => undefined),
      openThread: vi.fn(),
      openStartedThread: vi.fn(),
      waits: [],
      waitsByThreadKey: new Map(),
      seenKeys: new Set(),
      markSeen: vi.fn(),
      respond: vi.fn(async () => undefined),
      dismissQuestion: vi.fn(async () => undefined),
      dismissedQuestionKeys: new Set(),
      openWait: vi.fn(),
      threadTitleForKey: () => "Thread",
      threadProjectForKey: () => undefined,
    };

    render(
      <ThreadTodosPanel
        threadKey={buildThreadIdentityKey("codex", "thread-live")}
        view={view}
      />,
    );

    // Switch to All lens so both active & stale cards are in scope.
    fireEvent.click(screen.getByRole("tab", { name: /^All,/ }));

    // Active lens badge counts ONLY the 1 active card (excluding the 2 stale cards!).
    expect(screen.getByRole("tab", { name: /All, 1 open/ })).toBeVisible();
    expect(screen.getByText("Implement metrics endpoint")).toBeVisible();

    // Collapsed Likely stale (2) tray appears with 1-click Tidy all stale (2).
    const tray = screen.getByTestId("stale-todos-tray");
    expect(tray).toHaveAttribute("data-expanded", "false");
    expect(screen.queryByText("Plan: PWR-226 Agent memory")).not.toBeInTheDocument();

    // Expand tray -> concrete reasons are visible.
    fireEvent.click(screen.getByTestId("stale-todos-tray-toggle"));
    expect(tray).toHaveAttribute("data-expanded", "true");
    expect(screen.getByText("Plan: PWR-226 Agent memory")).toBeVisible();
    expect(screen.getByText(/All 8 steps checked.*PR #4015 merged.*thread locked/)).toBeVisible();
    expect(screen.getByText(/^PR #4015 merged · thread locked$/)).toBeVisible();

    // Clicking Keep active on the locked OBE card immediately restores it to the active list!
    const rows = within(tray).getAllByTestId("stale-todo-row");
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "Keep active" }));
    expect(screen.getByRole("tab", { name: /All, 2 open/ })).toBeVisible();
    expect(within(tray).getAllByTestId("stale-todo-row")).toHaveLength(1);

    // Clicking Tidy all stale (1) calls resolveBatch with suggested resolution "done" + allowOpenItems.
    fireEvent.click(screen.getByTestId("stale-todos-tray-tidy-all"));
    await waitFor(() => expect(resolveBatch).toHaveBeenCalledTimes(1));
    expect(resolveBatch).toHaveBeenCalledWith([
      { id: "todo-plan-done", status: "done", allowOpenItems: true },
    ]);
  });
});

describe("Feature 2 & 4: Persistent Queue Snooze & Full Revert PR Modal in FactoryWindow", () => {
  it("hydrates persisted snoozes on mount, supports Unsnooze, and persists new snoozes", async () => {
    const persisted: FactoryQueueSnoozeRecord[] = [
      {
        repositoryKey: "github.com/northwind-labs/aster",
        prNumber: 518,
        headOid: HEAD_1,
        snoozedUntil: Date.now() + DAY_MS,
        snoozedAt: Date.now() - 60_000,
      },
    ];
    const snoozePr = vi.fn(async (req) => ({ ...req, snoozedUntil: req.snoozedUntil ?? Date.now() + DAY_MS, snoozedAt: Date.now() }));
    const unsnoozePr = vi.fn(async () => ({ removed: true }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [asterProject],
      readFactoryProject: makePrProjection([
        {
          number: 518,
          title: "Ready PR snoozed before restart",
          url: "https://github.com/northwind-labs/aster/pull/518",
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_1, baseOid: BASE_OID },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/health.ts"] },
          localState: {
            mergeable: "mergeable",
            managedReview: "settled",
            agentRunning: false,
            snoozed: false,
            settled: false,
            openReviewFindings: 0,
            reviewCoverage: {
              verdict: "covered",
              mode: "exact_head",
              currentHead: HEAD_1,
              reviewedHead: HEAD_1,
              reasonCode: "exact_head",
              reason: "Reviewed at head",
              judgedBy: "exact",
            },
            threads: [],
          },
        },
        {
          number: 519,
          title: "Second open PR",
          url: "https://github.com/northwind-labs/aster/pull/519",
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_2, baseOid: BASE_OID },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/retry.ts"] },
          localState: {
            mergeable: "mergeable",
            managedReview: "settled",
            agentRunning: false,
            snoozed: false,
            settled: false,
            openReviewFindings: 0,
            reviewCoverage: {
              verdict: "covered",
              mode: "exact_head",
              currentHead: HEAD_2,
              reviewedHead: HEAD_2,
              reasonCode: "exact_head",
              reason: "Reviewed at head",
              judgedBy: "exact",
            },
            threads: [],
          },
        },
      ]),
      openFactoryThread: vi.fn(async () => undefined),
      mergeFactoryPullRequest: vi.fn(async () => ({ ok: true, mergeCommitSha: MERGE_SHA })),
      listFactoryQueueSnoozes: vi.fn(async () => persisted),
      snoozeFactoryPullRequest: snoozePr,
      unsnoozeFactoryPullRequest: unsnoozePr,
    });

    render(<FactoryWindow />);

    // Wait for hydrated snooze to render #518 as Snoozed in the decision card.
    const unsnoozeBtn = await screen.findByTestId("factory-decision-unsnooze");
    expect(unsnoozeBtn).toBeVisible();

    // Queue count excludes snoozed #518, so only #519 counts as open (1).
    expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveTextContent("1");

    // Clicking Unsnooze calls unsnoozeFactoryPullRequest and restores Ready-to-land Merge button.
    fireEvent.click(unsnoozeBtn);
    await waitFor(() => expect(unsnoozePr).toHaveBeenCalledWith({
      repositoryKey: "github.com/northwind-labs/aster",
      prNumber: 518,
    }));
    expect(await screen.findByTestId("factory-decision-primary")).toHaveTextContent(/Squash merge #518/);

    // Re-snoozing calls snoozeFactoryPullRequest with exact repo key, PR number, and head OID.
    fireEvent.click(within(screen.getByTestId("factory-decision-card")).getByRole("button", { name: /^Snooze/i }));
    await waitFor(() => expect(snoozePr).toHaveBeenCalledWith(expect.objectContaining({
      repositoryKey: "github.com/northwind-labs/aster",
      prNumber: 518,
      headOid: HEAD_1,
    })));
  });

  it("opens full Revert PR confirmation modal on merged tombstone, enforces migration ack, launches isolated worktree, and prevents duplicate dispatch", async () => {
    const mergePr = vi.fn(async (req: FactoryMergeRequest): Promise<FactoryMergeResult> => ({
      ok: true,
      prNumber: req.prNumber,
      headOid: req.expectedHeadOid,
      mergeCommitSha: MERGE_SHA,
    }));
    const materialize = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "revert-thread-42",
      executionMode: "default" as const,
      workMode: "worktree" as const,
    }));
    const openThread = vi.fn(async () => undefined);

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [asterProject],
      readFactoryProject: makePrProjection(
        [
          {
            number: 519,
            title: "Add SQLite migration 042",
            url: "https://github.com/northwind-labs/aster/pull/519",
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD_1, baseOid: BASE_OID },
            activity: {
              checks: "passed",
              review: "approved",
              changedFiles: ["migrations/042_audit_log.sql"],
              rollbackKind: "careful_migration",
            },
            localState: {
              mergeable: "mergeable",
              managedReview: "settled",
              agentRunning: false,
              snoozed: false,
              settled: false,
              openReviewFindings: 0,
              reviewCoverage: {
                verdict: "covered",
                mode: "exact_head",
                currentHead: HEAD_1,
                reviewedHead: HEAD_1,
                reasonCode: "exact_head",
                reason: "Reviewed at head",
                judgedBy: "exact",
              },
              threads: [],
            },
          },
        ],
        {
          519: {
            files: ["migrations/042_audit_log.sql"],
            body: "ALTER TABLE audit_log ADD COLUMN trace_id TEXT;",
          },
        },
      ),
      openFactoryThread: openThread,
      mergeFactoryPullRequest: mergePr,
      getNavigationLaunchpadConfig: vi.fn(async () => ({
        defaults: { backend: "codex", executionMode: "default", workMode: "local" },
      })),
      materializeDirectoryLaunchpad: materialize,
    });

    render(<FactoryWindow />);

    // Ack migration & merge PR #519 to reach merged tombstone.
    const ackCheckbox = await screen.findByRole("checkbox");
    fireEvent.click(ackCheckbox);
    fireEvent.click(screen.getByTestId("factory-decision-primary"));
    const revertTrigger = await screen.findByTestId("factory-revert-pr-trigger");

    // Click Revert PR -> opens dedicated FactoryRevertPrModal pinned to exact mergeCommitSha.
    fireEvent.click(revertTrigger);
    const modal = await screen.findByTestId("factory-revert-pr-modal");
    expect(within(modal).getByTestId("factory-revert-sha")).toHaveTextContent(MERGE_SHA.slice(0, 7));

    // Migration PR requires safety acknowledgement before Start revert PR is enabled.
    const submitBtn = within(modal).getByTestId("factory-revert-pr-submit");
    expect(submitBtn).toBeDisabled();

    fireEvent.change(within(modal).getByLabelText(/Why are we reverting/i), {
      target: { value: "Canary schema timeout" },
    });
    const safetyAck = within(modal).getByTestId("factory-revert-ack").querySelector("input")!;
    fireEvent.click(safetyAck);
    expect(submitBtn).toBeEnabled();

    // Launch isolated worktree revert PR.
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => expect(materialize).toHaveBeenCalledTimes(1));
    const callArg = (materialize.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(callArg.requiredWorkMode).toBe("worktree");
    expect((callArg.launchpad as { workMode: string }).workMode).toBe("worktree");
    const promptText = (callArg.input as Array<{ text: string }>)[0]!.text;
    expect(promptText).toContain(`git revert -m 1 ${MERGE_SHA}`);
    expect(promptText).toContain("Canary schema timeout");
    expect(promptText).toContain("Stop at Human Review");

    // Modal shows live started receipt; clicking Open revert thread routes to created thread.
    const openBtn = await within(modal).findByTestId("factory-revert-open-thread");
    fireEvent.click(openBtn);
    expect(openThread).toHaveBeenCalledWith("pwragent://thread/revert-thread-42?backend=codex");

    // Back on the merged tombstone: Revert PR button is replaced by Open revert thread (no duplicate dispatch!).
    expect(screen.queryByTestId("factory-revert-pr-trigger")).not.toBeInTheDocument();
    expect(screen.getByTestId("factory-open-revert-thread")).toBeVisible();
  });

  it("buildFactoryRevertPrompt pins exact SHA, base branch, and Human Review stop rule", () => {
    const prompt = buildFactoryRevertPrompt({
      prNumber: 700,
      prTitle: "Refactor cache eviction",
      prUrl: "https://github.com/northwind-labs/aster/pull/700",
      baseRef: "main",
      mergeCommitSha: MERGE_SHA,
      reason: "Memory spike in staging",
    });
    expect(prompt).toContain(MERGE_SHA);
    expect(prompt).toContain("git revert -m 1");
    expect(prompt).toContain("Memory spike in staging");
    expect(prompt).toContain("Stop at Human Review");
  });
});

describe("Feature 3: Director Voice runFactoryUiCommand in Queue mode", () => {
  it("switches into queue/backlog modes and steps queue items without leaving Queue mode", async () => {
    const row1 = {
      key: "pr:518",
      lane: "Needs you" as const,
      title: "First ready PR",
      reason: "CI passed",
      context: "northwind-labs/aster",
      pr: {
        number: 518,
        title: "First ready PR",
        url: "https://github.com/northwind-labs/aster/pull/518",
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
        revision: { headOid: HEAD_1, baseOid: BASE_OID },
      },
    };
    const row2 = {
      key: "pr:519",
      lane: "Needs you" as const,
      title: "Second PR",
      reason: "Needs review",
      context: "northwind-labs/aster",
      pr: {
        number: 519,
        title: "Second PR",
        url: "https://github.com/northwind-labs/aster/pull/519",
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
        revision: { headOid: HEAD_2, baseOid: BASE_OID },
      },
    };

    const setHomeView = vi.fn();
    const select = vi.fn();
    const onFactoryFocusChange = vi.fn();

    const ctx: FactoryUiCommandContext = {
      projectOptions: [asterProject],
      projectKey: asterProject.key,
      currentRepositorySlug: "northwind-labs/aster",
      currentMode: "queue",
      rows: [row1, row2],
      queueRows: [row1, row2],
      selectedRow: row1,
      focusedRow: row1,
      walkthroughPartition: partitionWalkthroughQueues([], { now: OBSERVED_AT }),
      queueSummary: {
        readyCount: 1,
        cantUndoCount: 0,
        blockedCount: 0,
        needsReviewCount: 1,
        backgroundCount: 0,
        readyPrNumbers: [518],
        needsYouPrNumbers: [519],
      },
      setHomeView,
      selectProject: vi.fn(),
      select,
      setSelection: vi.fn(),
      setTask: vi.fn(),
      setWalkthroughQueue: vi.fn(),
      setSelectedTodoId: vi.fn(),
      markPassed: vi.fn(),
      readPr: vi.fn(),
      onTogglePolicy: vi.fn(),
      onFactoryFocusChange,
    };

    // Step next while in Queue mode -> stays in Queue mode, selects PR #519, preserves queueSummary!
    const nextRes = await runFactoryUiCommand(
      { requestId: "req-1", kind: "focus_item", args: { advance: "next" } },
      ctx,
    );
    expect(nextRes.response.ok).toBe(true);
    if (nextRes.response.ok) {
      expect(nextRes.response.data.focus.factory?.mode).toBe("queue");
      expect(nextRes.response.data.focus.factory?.focusedPr?.number).toBe(519);
      expect(nextRes.response.data.focus.factory?.queueSummary?.readyCount).toBe(1);
    }
    expect(select).toHaveBeenCalledWith(row2);

    // Switch to Backlog mode -> calls setHomeView("backlog").
    const backlogRes = await runFactoryUiCommand(
      { requestId: "req-2", kind: "focus_item", args: { mode: "backlog" } },
      ctx,
    );
    expect(backlogRes.response.ok).toBe(true);
    expect(setHomeView).toHaveBeenCalledWith("backlog");
  });

  it("FactoryWindow voice command runner switches to board/backlog without clobbering back to queue and updates the right selection on compound commands", async () => {
    const pr518 = {
      number: 518,
      title: "First ready PR",
      url: "https://github.com/northwind-labs/aster/pull/518",
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD_1, baseOid: BASE_OID },
      activity: { checks: "passed" as const, review: "approved" as const, changedFiles: ["src/health.ts"] },
      localState: {
        mergeable: "mergeable" as const,
        agentRunning: false,
        snoozed: false,
        settled: false,
        openReviewFindings: 0,
        reviewCoverage: {
          verdict: "covered" as const,
          mode: "exact_head" as const,
          currentHead: HEAD_1,
          reviewedHead: HEAD_1,
          reasonCode: "exact_head" as const,
          reason: "Reviewed",
          judgedBy: "exact" as const,
        },
        threads: [],
      },
    };
    const pr519 = {
      number: 519,
      title: "Second PR needing review",
      url: "https://github.com/northwind-labs/aster/pull/519",
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid: HEAD_2, baseOid: BASE_OID },
      activity: { checks: "passed" as const, review: "review_required" as const, changedFiles: ["src/retry.ts"] },
      localState: {
        mergeable: "mergeable" as const,
        agentRunning: false,
        snoozed: false,
        settled: false,
        openReviewFindings: 0,
        threads: [],
      },
    };

    const focusSnapshots: OperatorFocusSnapshot[] = [];
    const commandResults: FactoryUiCommandResult[] = [];
    let emitCommand: ((command: FactoryUiCommand) => void) | undefined;
    const snoozes: FactoryQueueSnoozeRecord[] = [
      {
        repositoryKey: "github.com/northwind-labs/aster",
        prNumber: 518,
        headOid: HEAD_1,
        snoozedUntil: Date.now() + 60 * 60 * 1000,
        snoozedAt: Date.now(),
      },
    ];

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [asterProject],
      readFactoryProject: makePrProjection([pr518, pr519]),
      openFactoryThread: vi.fn(async () => undefined),
      listFactoryQueueSnoozes: vi.fn(async () => snoozes),
      snoozeFactoryPullRequest: vi.fn(async () => snoozes[0]!),
      unsnoozeFactoryPullRequest: vi.fn(async () => ({ removed: true })),
      onFactoryUiCommand: (listener: (command: FactoryUiCommand) => void) => {
        emitCommand = listener;
        return () => { emitCommand = undefined; };
      },
      reportFactoryUiCommandResult: (result: FactoryUiCommandResult) => {
        commandResults.push(result);
      },
      publishOperatorFocus: vi.fn(async (snapshot: OperatorFocusSnapshot) => {
        focusSnapshots.push(snapshot);
      }),
    });

    render(<FactoryWindow />);

    await waitFor(() => {
      expect(emitCommand).toBeDefined();
      expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
      // PR #518 is hydrated as snoozed, so voiceQueueSummary must exclude it from readyCount / readyPrNumbers.
      const latest = focusSnapshots.at(-1)?.factory;
      expect(latest?.mode).toBe("queue");
      expect(latest?.queueSummary?.readyCount).toBe(0);
      expect(latest?.queueSummary?.readyPrNumbers).toBeUndefined();
      expect(latest?.queueSummary?.needsYouPrNumbers).toEqual([519]);
    });

    // Switching to Board must NOT be clobbered back to Queue by setWalkthroughQueue(undefined).
    act(() => {
      emitCommand!({ requestId: "cmd-board", kind: "focus_item", args: { mode: "board" } });
    });
    await waitFor(() => {
      expect(commandResults.find((r) => r.requestId === "cmd-board")?.response.ok).toBe(true);
      expect(screen.getByRole("tab", { name: /^Board/ })).toHaveAttribute("aria-selected", "true");
    });

    // Switching to Backlog must NOT be clobbered back to Queue.
    act(() => {
      emitCommand!({ requestId: "cmd-backlog", kind: "focus_item", args: { mode: "backlog" } });
    });
    await waitFor(() => {
      expect(commandResults.find((r) => r.requestId === "cmd-backlog")?.response.ok).toBe(true);
      expect(screen.getByRole("tab", { name: /^Backlog/ })).toHaveAttribute("aria-selected", "true");
    });

    // Compound switch from Backlog -> Queue + PR #519 must switch to Queue AND select PR #519 in the Queue drawer.
    act(() => {
      emitCommand!({ requestId: "cmd-queue-pr", kind: "focus_item", args: { mode: "queue", prNumber: 519 } });
    });
    await waitFor(() => {
      expect(commandResults.find((r) => r.requestId === "cmd-queue-pr")?.response.ok).toBe(true);
      expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
      expect(focusSnapshots.at(-1)?.factory?.mode).toBe("queue");
      expect(focusSnapshots.at(-1)?.factory?.focusedPr?.number).toBe(519);
    });
  });

  it("buildFactoryFocusSnapshot bounds queueSummary PR arrays to MAX_FACTORY_QUEUE_PRS and keeps isOperatorFocusFactory valid", () => {
    const oversized = Array.from({ length: MAX_FACTORY_QUEUE_PRS + 50 }, (_, idx) => idx + 1);
    const snapshot = buildFactoryFocusSnapshot({
      projectKey: asterProject.key,
      repository: "northwind-labs/aster",
      mode: "queue",
      queueRows: [],
      queueSummary: {
        readyCount: oversized.length,
        cantUndoCount: 0,
        blockedCount: 0,
        needsReviewCount: oversized.length,
        backgroundCount: 0,
        readyPrNumbers: [0, -5, 1, 1, ...oversized],
        needsYouPrNumbers: [-1, ...oversized],
      },
    });
    expect(isOperatorFocusFactory(snapshot.factory)).toBe(true);
    expect(snapshot.factory?.queueSummary?.readyPrNumbers).toHaveLength(MAX_FACTORY_QUEUE_PRS);
    expect(snapshot.factory?.queueSummary?.needsYouPrNumbers).toHaveLength(MAX_FACTORY_QUEUE_PRS);
    expect(snapshot.factory?.queueSummary?.readyPrNumbers?.[0]).toBe(1);
  });
});

describe("Factory project scope picker: scrollable, sorted by activity/recency, and filterable", () => {
  const makeProject = (name: string, owner = "northwind-labs"): FactoryProjectOption => ({
    key: `directory:/example/${name}`,
    label: name,
    path: `/example/${name}`,
    repositoryKey: `github.com/${owner}/${name.toLowerCase()}`,
    origin: { owner, repository: name.toLowerCase() },
  });

  it("sorts descending by reviewable items, then total items, then last activity, then recency, then alphabetically", () => {
    const projects = [
      makeProject("zeta-dormant"),
      makeProject("alpha-dormant"),
      makeProject("beta-recent"),
      makeProject("gamma-background"),
      makeProject("PwrAgnt"),
      makeProject("streaming-sitemaps"),
      makeProject("active-tie-older"),
      makeProject("active-tie-newer"),
    ];
    const sorted = sortAndFilterFactoryScopeProjects({
      projects,
      query: "",
      projectReviewCounts: new Map([
        ["directory:/example/streaming-sitemaps", 16],
        ["directory:/example/PwrAgnt", 8],
        ["directory:/example/active-tie-older", 4],
        ["directory:/example/active-tie-newer", 4],
      ]),
      projectItemCounts: new Map([
        ["directory:/example/streaming-sitemaps", 16],
        ["directory:/example/PwrAgnt", 10],
        ["directory:/example/active-tie-older", 4],
        ["directory:/example/active-tie-newer", 4],
        ["directory:/example/gamma-background", 3],
      ]),
      projectLastActivityAt: new Map([
        ["directory:/example/active-tie-older", 1_700_000_000_000],
        ["directory:/example/active-tie-newer", 1_800_000_000_000],
      ]),
      recentProjectKeys: ["directory:/example/beta-recent"],
    });

    expect(sorted.map((p) => p.label)).toEqual([
      "streaming-sitemaps",
      "PwrAgnt",
      "active-tie-newer",
      "active-tie-older",
      "gamma-background",
      "beta-recent",
      "alpha-dormant",
      "zeta-dormant",
    ]);
  });

  it("filters across 30+ projects in a dedicated scrollable list, prioritizes prefix matches, and selects top match on Enter", () => {
    const manyProjects: FactoryProjectOption[] = [
      ...Array.from({ length: 28 }, (_, idx) => makeProject(`dormant-repo-${String(idx + 1).padStart(2, "0")}`)),
      makeProject("docs.pwrsnap.com"),
      makeProject("PwrAgnt"),
      makeProject("streaming-sitemaps"),
    ];
    const onSelectScope = vi.fn();
    const onToggleScopeMenu = vi.fn();

    render(
      <FactoryViewBar
        scope="all"
        projects={manyProjects}
        projectItemCounts={new Map([
          ["directory:/example/streaming-sitemaps", 16],
          ["directory:/example/PwrAgnt", 5],
        ])}
        projectReviewCounts={new Map([
          ["directory:/example/streaming-sitemaps", 12],
          ["directory:/example/PwrAgnt", 5],
        ])}
        totalItemCount={21}
        scopeOpen
        onToggleScopeMenu={onToggleScopeMenu}
        onSelectScope={onSelectScope}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={17}
        backlogCount={0}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />,
    );

    // Filter input receives focus on open and the project list renders inside the scrollable container.
    const filterInput = screen.getByTestId("factory-scope-filter");
    expect(filterInput).toHaveFocus();
    const list = screen.getByTestId("factory-scope-list");
    const trackedRows = () => [...list.querySelectorAll("[data-scope-filter-state]")];
    const initialRows = trackedRows();
    expect(initialRows).toHaveLength(31);
    expect(initialRows[0]).toHaveTextContent("streaming-sitemaps");
    expect(initialRows[1]).toHaveTextContent("PwrAgnt");

    // Typing "pwr" filters down to matching repos with prefix match ("PwrAgnt") ranked #1 above "docs.pwrsnap.com".
    fireEvent.change(filterInput, { target: { value: "pwr" } });
    const filteredRows = trackedRows();
    expect(filteredRows.map((el) => el.textContent?.trim())).toEqual([
      "PwrAgnt 5 PRs",
      // No count was read for it, so it must not claim to be empty.
      "docs.pwrsnap.com Not loaded",
    ]);

    // Pressing Enter selects the top match ("PwrAgnt") and closes the menu.
    fireEvent.keyDown(filterInput, { key: "Enter" });
    expect(onSelectScope).toHaveBeenCalledWith("directory:/example/PwrAgnt");
    expect(onToggleScopeMenu).toHaveBeenCalledWith(false);
  });

  it("lists each untracked repository once, says when a count is missing, and offers Clear while a project is selected", () => {
    const checkout = (folder: string, name: string, owner: string, tracked: boolean): FactoryProjectOption => ({
      key: `directory:${folder}/${name}`,
      label: name,
      path: `${folder}/${name}`,
      tracked,
      ...(tracked ? {} : { requiresRegistration: true as const }),
      repositoryKey: `github.com/${owner}/${name}`.toLowerCase(),
      origin: { owner, repository: name },
    });
    const projects = [
      checkout("/Users/dev/finicky-src", "finicky", "northwind-labs", true),
      checkout("/Users/dev/sitemaps", "streaming-sitemaps", "northwind-labs", true),
      checkout("/Users/dev/.pwragent/worktrees/aa11", "PwrAgnt", "pwrdrvr", false),
      checkout("/Users/dev/pwrdrvr", "PwrAgnt", "pwrdrvr", false),
      checkout("/Users/dev/.pwragent/worktrees/bb22", "PwrAgnt", "pwrdrvr", false),
      // Another checkout of a tracked repository is not offered again.
      checkout("/Users/dev/.pwragent/worktrees/cc33", "finicky", "northwind-labs", false),
    ];
    const onSelectScope = vi.fn();
    const onTrackProject = vi.fn();

    render(
      <FactoryViewBar
        scope="directory:/Users/dev/finicky-src/finicky"
        selectedProjectKeys={new Set(["directory:/Users/dev/finicky-src/finicky"])}
        projects={projects}
        projectItemCounts={new Map()}
        projectReadErrors={new Map([["directory:/Users/dev/finicky-src/finicky", "GitHub rate limit"]])}
        totalItemCount={0}
        scopeOpen
        onToggleScopeMenu={vi.fn()}
        onSelectScope={onSelectScope}
        onTrackProject={onTrackProject}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={0}
        backlogCount={0}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />,
    );

    expect(screen.getByTestId("factory-scope")).toHaveTextContent("+1 untracked");
    const list = screen.getByTestId("factory-scope-list");
    expect([...list.querySelectorAll(".factory-scope-row")].map((el) => el.textContent?.trim())).toEqual([
      "finicky Couldn't load",
      "streaming-sitemaps Not loaded",
      "PwrAgnt pwrdrvr/PwrAgnt 3 checkouts",
    ]);
    expect(within(list).getByRole("button", { name: /^finicky Couldn't load, selected\./ }))
      .toHaveAttribute("data-scope-filter-state", "include");

    // Tracking the repository registers its primary clone, not a worktree.
    fireEvent.click(within(list).getByRole("button", { name: "PwrAgnt pwrdrvr/PwrAgnt 3 checkouts, not tracked. Click to track it." }));
    expect(onTrackProject).toHaveBeenCalledWith(expect.objectContaining({ path: "/Users/dev/pwrdrvr/PwrAgnt" }));

    // Clear drops the selection and shows every tracked project.
    fireEvent.click(screen.getByRole("button", { name: "Clear project selection" }));
    expect(onSelectScope).toHaveBeenCalledWith("all");
  });

  it("offers Clear only while a tracked project is selected or hidden", () => {
    const tracked: FactoryProjectOption = { key: "directory:/example/aster", label: "aster", path: "/example/aster", tracked: true };
    const renderBar = (scopeFilter: { include: string[]; exclude: string[] }) => render(
      <FactoryViewBar
        scope="all"
        scopeFilter={scopeFilter}
        projects={[tracked]}
        projectItemCounts={new Map([[tracked.key, 2]])}
        totalItemCount={2}
        scopeOpen
        onToggleScopeMenu={vi.fn()}
        onSelectScope={vi.fn()}
        onCycleScopeProject={vi.fn()}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={0}
        backlogCount={0}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />,
    );

    // A saved key for a project that is no longer tracked selects nothing.
    const stale = renderBar({ include: ["directory:/example/untracked"], exclude: [] });
    expect(screen.queryByRole("button", { name: "Clear project selection" })).toBeNull();
    expect(screen.getByRole("button", { name: /^aster 2 PRs, shown\./ })).toBeVisible();
    stale.unmount();

    renderBar({ include: [], exclude: [tracked.key] });
    expect(screen.getByRole("button", { name: "Clear project selection" })).toBeVisible();
  });

  it("names every tracked row by its visible text first, in every filter state (WCAG 2.5.3)", () => {
    const project = (name: string): FactoryProjectOption => ({
      key: `directory:/example/${name}`, label: name, path: `/example/${name}`, tracked: true,
    });
    const projects = ["aster", "birch", "cedar", "juniper"].map(project);
    render(
      <FactoryViewBar
        scope="all"
        scopeFilter={{ include: [projects[0]!.key], exclude: [projects[1]!.key] }}
        projects={projects}
        projectItemCounts={new Map([[projects[0]!.key, 1], [projects[1]!.key, 3]])}
        projectReadErrors={new Map([[projects[2]!.key, "GitHub rate limit"]])}
        totalItemCount={4}
        scopeOpen
        onToggleScopeMenu={vi.fn()}
        onSelectScope={vi.fn()}
        onCycleScopeProject={vi.fn()}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={0}
        backlogCount={0}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />,
    );

    const rows = [...screen.getByTestId("factory-scope-list").querySelectorAll<HTMLElement>("[data-scope-filter-state]")];
    expect(rows.map((row) => row.dataset.scopeFilterState).sort()).toEqual(["exclude", "include", "neutral", "neutral"]);
    for (const row of rows) {
      // What a speech-input user reads off the row: its text, minus decorative marks.
      const shown = row.cloneNode(true) as HTMLElement;
      for (const hidden of shown.querySelectorAll("[aria-hidden='true']")) hidden.remove();
      const visibleText = (shown.textContent ?? "").replace(/\s+/g, " ").trim();
      expect(row.getAttribute("aria-label")?.startsWith(`${visibleText},`)).toBe(true);
    }
  });

  it("offers untracked repositories as themed buttons, with no native checkbox, and ignores clicks while tracking", () => {
    const untracked = (name: string): FactoryProjectOption => ({
      key: `directory:/example/${name}`,
      label: name,
      path: `/example/${name}`,
      tracked: false,
      requiresRegistration: true,
      origin: { owner: "example-org", repository: name },
    });
    const larch = untracked("larch");
    const spruce = untracked("spruce");
    const projects: FactoryProjectOption[] = [
      { key: "directory:/example/aster", label: "aster", path: "/example/aster", tracked: true },
      larch,
      spruce,
      { key: "directory:/example/scratch", label: "scratch-notes", path: "/example/scratch", tracked: false, requiresRegistration: true },
    ];
    const onTrackProject = vi.fn();
    const renderBar = (trackingProjectKey?: string) => render(
      <FactoryViewBar
        scope="all"
        projects={projects}
        projectItemCounts={new Map()}
        totalItemCount={0}
        scopeOpen
        onToggleScopeMenu={vi.fn()}
        onSelectScope={vi.fn()}
        onTrackProject={onTrackProject}
        trackingProjectKey={trackingProjectKey}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={0}
        backlogCount={0}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />,
    );

    const view = renderBar(larch.key);
    const menu = screen.getByTestId("factory-scope-menu");
    // "Do not use browser-default controls in shipped UI" (apps/desktop/CLAUDE.md).
    expect(menu.querySelectorAll("input[type='checkbox']")).toHaveLength(0);
    expect(within(menu).getByText("Can't track · 1")).toBeVisible();

    // Each row's name opens with its visible text (WCAG 2.5.3).
    for (const row of menu.querySelectorAll<HTMLElement>(".factory-scope-row--track")) {
      const shown = row.cloneNode(true) as HTMLElement;
      for (const hidden of shown.querySelectorAll("[aria-hidden='true']")) hidden.remove();
      const visibleText = (shown.textContent ?? "").replace(/\s+/g, " ").trim();
      expect(row.getAttribute("aria-label")?.startsWith(`${visibleText},`)).toBe(true);
    }

    // The row being tracked stays focusable but ignores clicks.
    const busyRow = within(menu).getByRole("button", { name: "larch example-org/larch Tracking…, not tracked yet." });
    expect(busyRow).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(busyRow);
    expect(onTrackProject).not.toHaveBeenCalled();

    // Another row still tracks its repository in one click.
    fireEvent.click(within(menu).getByRole("button", { name: "spruce example-org/spruce, not tracked. Click to track it." }));
    expect(onTrackProject).toHaveBeenCalledWith(spruce);
    view.unmount();
  });
});
