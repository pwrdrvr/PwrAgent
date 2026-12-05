import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FactoryWindow, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS } from "../FactoryWindow";

const projectKey = "directory:/example/aster";
const repo = { host: "github.com", owner: "northwind-labs", name: "Aster", id: "repo-A" } as const;
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const reviewedHead = "1".repeat(40);
const observedAt = 1_790_000_000_000;
const aster = { key: projectKey, label: "Aster", path: "/example/aster", origin: { owner: repo.owner, repository: repo.name } };

type Verdict = "pending" | "covered" | "rejected";
type Command =
  | { kind: "verdict"; pr: 1 | 2; verdict: "covered" | "rejected" }
  | { kind: "noise"; source: "other_project" | "remote" }
  | { kind: "tick"; ms: 50 | 150 }
  | { kind: "finish_read"; ok: boolean }
  | { kind: "select_pr"; pr: 1 | 2 }
  | { kind: "refresh" }
  | { kind: "online"; value: boolean };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("verdict" as const),
    pr: fc.constantFrom<1 | 2>(1, 2),
    verdict: fc.constantFrom<"covered" | "rejected">("covered", "rejected"),
  }) },
  { weight: 1, arbitrary: fc.record({
    kind: fc.constant("noise" as const),
    source: fc.constantFrom<"other_project" | "remote">("other_project", "remote"),
  }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("tick" as const),
    ms: fc.constantFrom<50 | 150>(50, 150),
  }) },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("finish_read" as const),
    ok: fc.boolean(),
  }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("select_pr" as const),
    pr: fc.constantFrom<1 | 2>(1, 2),
  }) },
  { weight: 1, arbitrary: fc.constant({ kind: "refresh" as const }) },
  { weight: 1, arbitrary: fc.record({
    kind: fc.constant("online" as const),
    value: fc.boolean(),
  }) },
);

function coverageFor(prNumber: number, verdict: Verdict) {
  if (verdict === "pending") {
    return {
      mode: "substantial" as const,
      verdict: "needs_review" as const,
      reasonCode: "decision_model_pending" as const,
      reason: "Checking whether the review covers the new head",
      reviewedHead,
      currentHead: headOid,
      judgedBy: "pending" as const,
    };
  }
  if (verdict === "covered") {
    return {
      mode: "substantial" as const,
      verdict: "covered" as const,
      reasonCode: "decision_model_covered" as const,
      reason: `PR #${prNumber} covered by model`,
      reviewedHead,
      currentHead: headOid,
      judgedBy: "decision_model" as const,
    };
  }
  return {
    mode: "substantial" as const,
    verdict: "needs_review" as const,
    reasonCode: "decision_model_rejected" as const,
    reason: `PR #${prNumber} needs re-review`,
    reviewedHead,
    currentHead: headOid,
    judgedBy: "decision_model" as const,
  };
}

function buildProjection(verdicts: Record<1 | 2, Verdict>, selectedNumber?: number): FactoryProjectProjection {
  const prs = ([1, 2] as const).map((number) => {
    const verdict = verdicts[number];
    return {
      number,
      title: `Work item ${number}`,
      url: `https://github.com/northwind-labs/Aster/pull/${number}`,
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid, baseOid },
      activity: { checks: "passed" as const },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        ...(verdict === "covered" ? { managedReview: "settled" as const } : {}),
        reviewCoverage: coverageFor(number, verdict),
      },
    };
  });
  const base: FactoryProjectProjection = {
    projectKey,
    repository: repo,
    authority: { source: "local_owner_github", observedAt },
    inventory: "observed",
    truncated: false,
    pullRequests: prs,
  };
  if (!selectedNumber) return base;
  const pullRequest = prs[selectedNumber - 1]!;
  return {
    ...base,
    selected: {
      kind: "observed",
      evidence: {
        pullRequest,
        revision: { headOid, baseOid },
        revisionState: "current",
        ci: "passed",
        review: "absent",
        reviewCoverage: "complete",
        candidate: { kind: "none" },
        digest: `pr-${selectedNumber}`,
        receipts: [{ kind: "test", name: `ci-pr-${selectedNumber}`, source: "github", status: "current", headOid }],
      },
    },
  };
}

async function replay(commands: readonly Command[]): Promise<void> {
  vi.useFakeTimers();
  let onlineState = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => onlineState);

  const verdicts: Record<1 | 2, Verdict> = { 1: "pending", 2: "pending" };
  let activeRead: {
    request: FactoryProjectReadRequest;
    snapshot: Record<1 | 2, Verdict>;
    startedAtNotification: number;
    resolver: ReturnType<typeof Promise.withResolvers<FactoryProjectProjection>>;
  } | undefined;
  let completedScopeReads = 0;
  let totalScopeReads = 0;
  let lastScopeReadFailed = false;
  let redundantReads = 0;
  let lastSucceededReadNotifiedAt = 0;
  let notificationCount = 0;
  const detailRequested = new Set<number>();
  const detailLoaded = new Set<number>();

  const readFactoryProject = vi.fn((request: FactoryProjectReadRequest) => {
    const resolver = Promise.withResolvers<FactoryProjectProjection>();
    const startedAtNotification = notificationCount;
    if (request.selection) {
      detailRequested.add(request.selection.number);
    } else {
      totalScopeReads += 1;
      // A coverage-triggered re-read is redundant if an inventory read that started
      // after the latest notification already succeeded.
      if (request.waitForReviewCoverage === false && lastSucceededReadNotifiedAt >= notificationCount) {
        redundantReads += 1;
      }
    }
    activeRead = {
      request,
      snapshot: { ...verdicts },
      startedAtNotification,
      resolver,
    };
    return resolver.promise;
  });

  const listeners = new Set<(event: AgentEvent) => void>();
  const emit = (event: AgentEvent) => {
    for (const listener of listeners) listener(event);
  };

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject,
    onAgentEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });

  const finishActiveRead = async (ok: boolean) => {
    if (!activeRead) return;
    const current = activeRead;
    activeRead = undefined;
    await act(async () => {
      if (ok) {
        lastSucceededReadNotifiedAt = Math.max(lastSucceededReadNotifiedAt, current.startedAtNotification);
        if (current.request.selection) detailLoaded.add(current.request.selection.number);
        else {
          completedScopeReads += 1;
          lastScopeReadFailed = false;
        }
        current.resolver.resolve(buildProjection(current.snapshot, current.request.selection?.number));
      } else {
        if (!current.request.selection) lastScopeReadFailed = true;
        current.resolver.reject(new Error("transient read failure"));
      }
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
  };

  try {
    // Start on Board view so auto-selection in Queue doesn't preempt the test's explicit select_pr commands.
    window.localStorage.setItem("pwragent.factory.viewPreferences", JSON.stringify({ homeView: "board", viewMode: "kanban", scope: "all" }));
    render(<FactoryWindow />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    await finishActiveRead(true);

    let selectedPr: 1 | 2 | undefined;

    for (const cmd of commands) {
      switch (cmd.kind) {
        case "verdict": {
          verdicts[cmd.pr] = cmd.verdict;
          notificationCount += 1;
          act(() => {
            emit({
              backend: "codex",
              notification: {
                method: "factory/reviewCoverage/updated",
                params: {
                  projectKey,
                  prKey: `github.com/northwind-labs/aster#${cmd.pr}`,
                  prNumber: cmd.pr,
                },
              },
            });
          });
          break;
        }
        case "noise": {
          act(() => {
            emit({
              backend: "codex",
              ...(cmd.source === "remote" ? { federationTarget: { scope: "remote" as const, instanceId: "peer-1" } } : {}),
              notification: {
                method: "factory/reviewCoverage/updated",
                params: {
                  projectKey: cmd.source === "other_project" ? "directory:/example/other" : projectKey,
                  prKey: "github.com/northwind-labs/aster#99",
                  prNumber: 99,
                },
              },
            });
          });
          break;
        }
        case "tick": {
          await act(async () => { await vi.advanceTimersByTimeAsync(cmd.ms); });
          break;
        }
        case "finish_read": {
          await finishActiveRead(cmd.ok);
          break;
        }
        case "select_pr": {
          const button = screen.queryByRole("button", { name: new RegExp(`^Work item ${cmd.pr}\\s+#${cmd.pr}\\b`) });
          if (button) {
            selectedPr = cmd.pr;
            await act(async () => { fireEvent.click(button); });
            await act(async () => { await Promise.resolve(); });
          }
          break;
        }
        case "refresh": {
          const btn = screen.queryByRole("button", { name: "Refresh pull requests" });
          if (btn && !btn.hasAttribute("disabled")) {
            await act(async () => { fireEvent.click(btn); });
          }
          break;
        }
        case "online": {
          onlineState = cmd.value;
          await act(async () => {
            fireEvent(window, new Event(cmd.value ? "online" : "offline"));
            await Promise.resolve();
          });
          break;
        }
      }
    }

    // Settle: bring back online, flush timers, finish any reads until quiescent.
    if (!onlineState) {
      onlineState = true;
      await act(async () => {
        fireEvent(window, new Event("online"));
        await Promise.resolve();
      });
    }
    for (let guard = 0; guard < 12; guard += 1) {
      if (activeRead) {
        await finishActiveRead(true);
        continue;
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS); });
      if (!activeRead) break;
    }

    // Oracle 2: if a PR was selected, its detail read was requested (never silently dropped).
    if (selectedPr !== undefined) {
      expect(detailRequested.has(selectedPr)).toBe(true);
      // Close the drawer so every Kanban column is visible for Oracle 1.
      await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });
    }

    // Oracle 1: unless the final coverage re-read itself failed, every settled PR reflects its latest verdict.
    if (!lastScopeReadFailed) {
      for (const pr of [1, 2] as const) {
        if (verdicts[pr] === "covered") {
          if (!detailLoaded.has(pr)) {
            expect(screen.getAllByText(new RegExp(`PR #${pr} covered by model`))[0]).toBeVisible();
          }
        } else if (verdicts[pr] === "rejected") {
          expect(screen.getAllByText(new RegExp(`PR #${pr} needs re-review`))[0]).toBeVisible();
        }
      }
    }

    // Oracle 3: no redundant extra coverage re-read fires when no new notification arrived since the last scope read started.
    expect(redundantReads).toBe(0);
    expect(completedScopeReads).toBeGreaterThanOrEqual(1);
  } finally {
    cleanup();
    window.localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Shrunk counterexample (MBT run 8): a notification queued while busy, then a
// second notification before the in-flight read finished left a stale debounce
// timer that triggered a redundant re-read after the queued flush had already run.
it("cancels any stale debounce timer when a queued refresh flushes", () => replay([
  { kind: "verdict", pr: 1, verdict: "covered" },
  { kind: "select_pr", pr: 1 },
  { kind: "tick", ms: 150 },
  { kind: "tick", ms: 50 },
  { kind: "verdict", pr: 1, verdict: "covered" },
]));

// Shrunk counterexample: a manual refresh that starts after a verdict notification
// and succeeds already observes the verdict, so the pending debounce timer skips a
// redundant coverage re-read.
it("suppresses a redundant coverage re-read after a newer manual refresh succeeds", () => replay([
  { kind: "verdict", pr: 1, verdict: "covered" },
  { kind: "refresh" },
  { kind: "tick", ms: 150 },
  { kind: "finish_read", ok: true },
]));

// Shrunk counterexample (MBT run 47): if the manual refresh fails, the cached
// coverage re-read still runs so the resolved local verdict lands on the board.
it("still runs the cached coverage re-read when an intervening manual refresh fails", () => replay([
  { kind: "verdict", pr: 1, verdict: "covered" },
  { kind: "refresh" },
  { kind: "tick", ms: 50 },
  { kind: "tick", ms: 50 },
  { kind: "tick", ms: 50 },
  { kind: "finish_read", ok: false },
]));

// Shrunk counterexample (PR #5055 review finding): a queued coverage refresh and
// a waiting PR detail fetch ready on the same pending->idle commit must both run.
it("completes both a queued coverage refresh and a waiting PR detail fetch", () => replay([
  { kind: "select_pr", pr: 2 },
  { kind: "verdict", pr: 1, verdict: "covered" },
  { kind: "tick", ms: 150 },
  { kind: "select_pr", pr: 1 },
  { kind: "finish_read", ok: true },
]));

it("keeps FactoryWindow coverage verdicts and PR detail fetches consistent across random interleavings", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(commandArb, { minLength: 4, maxLength: 18, size: "max" }), replay),
    { numRuns: 5 },
  );
});
