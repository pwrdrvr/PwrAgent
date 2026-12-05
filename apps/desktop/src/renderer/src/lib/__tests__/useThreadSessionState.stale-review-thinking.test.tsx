import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

type Outcome = "completed" | "failed" | "cancelled";
type Scenario = {
  target: "branch" | "commit" | "custom" | "snapshot" | "native";
  outcome: Outcome;
  unfocus: boolean;
  ackAfterTerminal: boolean;
  nextTurn: boolean;
};

const labels = {
  branch: ["Review changes against main", "Review changes against main"],
  commit: ["Review commit abcdef0123456789", "Review commit abcdef0"],
  custom: ["Review custom instructions", "Check error handling"],
  snapshot: ["Review https://github.com/example/widget/pull/1", "Review https://github.com/example/widget/pull/1 at abcdef0123"],
  native: ["Review current changes", undefined],
} as const;

function openReviewSession(source: NavigationThreadSummary["source"], readIdle = false) {
  const thread: NavigationThreadSummary = {
    id: "review-parent",
    title: "Review sample changes",
    titleSource: "explicit",
    source,
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
  const key = `${source}:${thread.id}`;
  let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    ...(readIdle ? { readThread: async () => ({
      backend: source,
      threadId: thread.id,
      threadStatus: "idle" as const,
      fetchedAt: Date.now(),
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }) } : {}),
  };
  const view = renderHook(({ selected }) => useThreadSessionState({
    desktopApi,
    thread: selected ? thread : undefined,
  }), { initialProps: { selected: true } });
  return {
    view,
    threadId: thread.id,
    send: (notification: AgentEvent["notification"]) => emit({ backend: source, notification }),
    thinking: () => Boolean(view.result.current.thinkingThreadKeys[key]),
  };
}

function checkReviewLifecycle(scenario: Scenario): void {
  const { target, outcome, unfocus, ackAfterTerminal, nextTurn } = scenario;
  const source = target === "native" ? "codex" : "acp:antigravity";
  const turnId = target === "native" ? "native-review" : "pending:review-child:1800000000000";
  const { view, send, thinking, threadId } = openReviewSession(source);
  const params = { threadId, turnId };
  const terminal: AgentEvent["notification"] = outcome === "failed"
    ? { method: "turn/failed", params: { ...params, turn: { id: turnId, status: outcome, error: { message: "Review failed" } } } }
    : outcome === "cancelled"
      ? { method: "turn/cancelled", params: { ...params, turn: { id: turnId, status: outcome } } }
      : { method: "turn/completed", params: { ...params, turn: { id: turnId, status: outcome, output: [] } } };
  const [localLabel, ownerLabel] = labels[target];
  const check = (phase: string, running: boolean) => {
    expect(thinking(), phase).toBe(running);
  };

  try {
    // Save the callback the composer will use if the start response arrives
    // after it has unmounted. No owner read repairs the background row.
    const addReview = view.result.current.addOptimisticReviewEntry;
    const setActiveTurnId = view.result.current.setActiveTurnId;
    act(() => {
      view.result.current.setPendingStatusText("Reviewing");
      addReview(localLabel);
    });
    check("submitting", true);
    act(() => {
      send({ method: "turn/started", params: { ...params, turn: { id: turnId, status: "in_progress" } } });
      if (ownerLabel) {
        send({ method: "item/completed", params: { ...params, item: {
          id: "review-start", type: "enteredReviewMode", review: ownerLabel,
        } } });
      }
      if (!ackAfterTerminal) setActiveTurnId(turnId);
    });
    check("running", true);
    if (unfocus) view.rerender({ selected: false });
    act(() => {
      if (outcome === "completed") {
        send({ method: "item/completed", params: { ...params, item: {
          id: "review-result", type: "exitedReviewMode", review: "No findings.",
        } } });
      }
      send(terminal);
    });
    if (ackAfterTerminal) act(() => setActiveTurnId(turnId));
    check("after review", false);

    if (nextTurn) {
      const next = { threadId, turnId: "follow-up" };
      act(() => {
        send({ method: "turn/started", params: { ...next, turn: { id: next.turnId, status: "in_progress" } } });
      });
      check("during follow-up", true);
      act(() => send({ method: "turn/completed", params: {
        ...next, turn: { id: next.turnId, status: "completed", output: [] },
      } }));
      check("after follow-up", false);
    }
  } finally {
    view.unmount();
  }
}

it.each<Scenario>([
  { target: "commit", outcome: "completed", unfocus: true, ackAfterTerminal: false, nextTurn: false },
  { target: "custom", outcome: "completed", unfocus: false, ackAfterTerminal: false, nextTurn: false },
  { target: "snapshot", outcome: "completed", unfocus: true, ackAfterTerminal: false, nextTurn: false },
  { target: "native", outcome: "completed", unfocus: true, ackAfterTerminal: true, nextTurn: false },
  { target: "branch", outcome: "failed", unfocus: true, ackAfterTerminal: false, nextTurn: true },
  { target: "branch", outcome: "cancelled", unfocus: true, ackAfterTerminal: false, nextTurn: true },
])("settles Thinking for a $outcome $target review and any subsequent turn", (scenario) => {
  checkReviewLifecycle(scenario);
});

it("keeps an idle sender idle when a cross-thread delivery receipt follows a merge-build turn", async () => {
  const { view, send, thinking, threadId } = openReviewSession("acp:antigravity", true);

  try {
    await act(async () => {});
    const review = { threadId, turnId: "pending:review-child:1800000000000" };
    act(() => {
      view.result.current.addOptimisticReviewEntry("Review commit abcdef0123456789");
      send({ method: "turn/started", params: { ...review, turn: { id: review.turnId, status: "in_progress" } } });
      send({ method: "item/completed", params: { ...review, item: {
        id: "review-start", type: "enteredReviewMode", review: "Review commit abcdef0",
      } } });
      send({ method: "item/completed", params: { ...review, item: {
        id: "review-result", type: "exitedReviewMode", review: "No findings.",
      } } });
      send({ method: "turn/completed", params: {
        ...review, turn: { id: review.turnId, status: "completed", output: [] },
      } });
    });
    await act(async () => { await view.result.current.reload(); });
    view.rerender({ selected: false });

    act(() => send({ method: "thread/dependencies/updated", params: { threadId, dependencyId: "build-watch" } }));
    expect(thinking(), "arming the watch").toBe(false);
    const followUp = { threadId, turnId: "pending:review-parent:1800000001000" };
    act(() => send({ method: "turn/started", params: {
      ...followUp, turn: { id: followUp.turnId, status: "in_progress" },
    } }));
    expect(thinking(), "investigating the failed merge build").toBe(true);
    act(() => send({ method: "turn/completed", params: {
      ...followUp, turn: { id: followUp.turnId, status: "completed", output: [{ type: "text", text: "The merge build failed." }] },
    } }));

    // An idle read clears the indicator while the unmatched review header
    // remains in the transcript. The recipient's receipt belongs to no
    // active sender turn and must leave the sender idle.
    view.rerender({ selected: true });
    await act(async () => { await view.result.current.reload(); });
    view.rerender({ selected: false });
    expect(thinking(), "after the idle read").toBe(false);
    act(() => send({ method: "item/completed", params: {
      threadId,
      item: {
        id: "correspondence:example",
        type: "agentMessage",
        text: "Sent the build findings.",
        origin: { kind: "pwragent", systemReason: "thread-correspondence" },
      },
    } }));
    expect(thinking(), "after recording the receipt").toBe(false);
  } finally {
    view.unmount();
  }
});

it("keeps a live review card and active turn when unfocused after lagging idle metadata bumps", () => {
  vi.useFakeTimers();
  let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
  };
  const makeThread = (updatedAt: number, threadStatus: "idle" | "active"): NavigationThreadSummary => ({
    id: "thread-lagging-idle",
    title: "Bound environment discovery",
    titleSource: "explicit",
    source: "codex",
    threadStatus,
    updatedAt,
    linkedDirectories: [],
    inbox: { inInbox: false },
  });

  const view = renderHook(
    ({ selected, updatedAt, threadStatus }) => useThreadSessionState({
      desktopApi,
      thread: selected ? makeThread(updatedAt, threadStatus) : undefined,
    }),
    { initialProps: { selected: true, updatedAt: 1_000, threadStatus: "idle" as "idle" | "active" } },
  );

  try {
    act(() => {
      const endSubmission = view.result.current.beginReviewSubmission();
      const pendingId = view.result.current.addOptimisticReviewEntry("Review PR #5081");
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: "thread-lagging-idle",
            turnId: "turn-outer",
            turn: { id: "turn-outer", status: "inProgress" },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-lagging-idle",
            turnId: "turn-outer",
            item: {
              id: "entered-review-1",
              type: "enteredReviewMode",
              review: "Review https://github.com/pwrdrvr/PwrAgent/pull/5081",
            },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId: "thread-lagging-idle", status: { type: "active" } },
        },
      });
      view.result.current.bindOptimisticReviewEntryToTurn(pendingId, "turn-outer");
      endSubmission?.();
    });

    // Metadata updates (to-do resolution / sub-agent persistence) advance updatedAt
    // while navigation's threadStatus still lags as "idle".
    view.rerender({ selected: true, updatedAt: 2_000, threadStatus: "idle" });

    // Unfocusing the thread while the review runs must not drop the live review card.
    view.rerender({ selected: false, updatedAt: 2_000, threadStatus: "idle" });
    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    view.rerender({ selected: true, updatedAt: 2_000, threadStatus: "idle" });
    expect(view.result.current.activeTurnId).toBe("turn-outer");
    expect(view.result.current.thinkingThreadKeys["codex:thread-lagging-idle"]).toBe(true);
    expect(
      view.result.current.entries.some((entry) => entry.type === "review" && entry.id === "entered-review-1"),
    ).toBe(true);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it.each(["turn/started", "thread/status/changed", "item/started"] as const)(
  "disarms pending unfocused stale-thinking cleanup when live %s arrives",
  (signal) => {
    vi.useFakeTimers();
    let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
    const desktopApi: DesktopApi = {
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };
    const makeThread = (threadStatus: "idle" | "active"): NavigationThreadSummary => ({
      id: `thread-disarm-${signal}`,
      title: "Review disarm test",
      titleSource: "explicit",
      source: "codex",
      threadStatus,
      updatedAt: 1_000,
      linkedDirectories: [],
      inbox: { inInbox: false },
    });

    const view = renderHook(
      ({ selected, threadStatus }) => useThreadSessionState({
        desktopApi,
        thread: selected ? makeThread(threadStatus) : undefined,
      }),
      { initialProps: { selected: true, threadStatus: "active" as "idle" | "active" } },
    );

    try {
      const threadId = `thread-disarm-${signal}`;
      act(() => {
        emit({
          backend: "codex",
          notification: {
            method: "turn/started",
            params: {
              threadId,
              turnId: "turn-outer",
              turn: { id: "turn-outer", status: "inProgress" },
            },
          },
        });
        emit({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId: "turn-outer",
              item: {
                id: "entered-review-1",
                type: "enteredReviewMode",
                review: "Review changes",
              },
            },
          },
        });
      });

      // Transient idle status arms staleThinkingRecheckAt.
      act(() => {
        emit({
          backend: "codex",
          notification: {
            method: "thread/status/changed",
            params: { threadId, status: { type: "idle" } },
          },
        });
      });

      // Live active signal arrives before the grace expires.
      act(() => {
        if (signal === "turn/started") {
          emit({
            backend: "codex",
            notification: {
              method: "turn/started",
              params: {
                threadId,
                turnId: "turn-inner",
                turn: { id: "turn-inner", rootTurnId: "turn-outer", status: "inProgress" },
              },
            },
          });
        } else if (signal === "thread/status/changed") {
          emit({
            backend: "codex",
            notification: {
              method: "thread/status/changed",
              params: { threadId, status: { type: "active" } },
            },
          });
        } else {
          emit({
            backend: "codex",
            notification: {
              method: "item/started",
              params: {
                threadId,
                turnId: "turn-outer",
                item: {
                  id: "cmd-1",
                  type: "commandExecution",
                  command: "git diff",
                  status: "inProgress",
                },
              },
            },
          });
        }
      });

      // Unfocus and advance timers past OWN_UPDATE_IDLE_GRACE_MS.
      view.rerender({ selected: false, threadStatus: "active" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      view.rerender({ selected: true, threadStatus: "active" });
      expect(view.result.current.activeTurnId).toBeDefined();
      expect(
        view.result.current.entries.some((entry) => entry.type === "review" && entry.id === "entered-review-1"),
      ).toBe(true);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  },
);

it("restores backendReportedActive on item/started and split turn/started so lagging idle bumps do not re-arm cleanup", () => {
  vi.useFakeTimers();
  try {
    for (const scenario of ["item/started-after-idle", "split-turn-during-pending-submission"] as const) {
      let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => {
          emit = listener;
          return () => undefined;
        },
      };
      const threadId = `thread-restore-active-${scenario}`;
      const makeThread = (updatedAt: number, threadStatus: "idle" | "active"): NavigationThreadSummary => ({
        id: threadId,
        title: "Restore backendReportedActive test",
        titleSource: "explicit",
        source: "codex",
        threadStatus,
        updatedAt,
        linkedDirectories: [],
        inbox: { inInbox: false },
      });

      const view = renderHook(
        ({ selected, updatedAt, threadStatus }) => useThreadSessionState({
          desktopApi,
          thread: selected ? makeThread(updatedAt, threadStatus) : undefined,
        }),
        { initialProps: { selected: true, updatedAt: 1_000, threadStatus: "idle" as "idle" | "active" } },
      );

      try {
        if (scenario === "item/started-after-idle") {
          act(() => {
            emit({
              backend: "codex",
              notification: {
                method: "turn/started",
                params: {
                  threadId,
                  turnId: "turn-outer",
                  turn: { id: "turn-outer", status: "inProgress" },
                },
              },
            });
            emit({
              backend: "codex",
              notification: {
                method: "item/completed",
                params: {
                  threadId,
                  turnId: "turn-outer",
                  item: { id: "entered-review-1", type: "enteredReviewMode", review: "Review PR #5081" },
                },
              },
            });
            // Transient idle drops backendReportedActive and arms staleThinkingRecheckAt.
            emit({
              backend: "codex",
              notification: {
                method: "thread/status/changed",
                params: { threadId, status: { type: "idle" } },
              },
            });
            // Live item/started disarms staleThinkingRecheckAt and must restore backendReportedActive.
            emit({
              backend: "codex",
              notification: {
                method: "item/started",
                params: {
                  threadId,
                  turnId: "turn-outer",
                  item: { id: "cmd-1", type: "commandExecution", command: "git diff", status: "inProgress" },
                },
              },
            });
          });
        } else {
          act(() => {
            const endSubmission = view.result.current.beginReviewSubmission();
            emit({
              backend: "codex",
              notification: {
                method: "turn/started",
                params: {
                  threadId,
                  turnId: "turn-outer",
                  turn: { id: "turn-outer", status: "inProgress" },
                },
              },
            });
            emit({
              backend: "codex",
              notification: {
                method: "item/completed",
                params: {
                  threadId,
                  turnId: "turn-outer",
                  item: { id: "entered-review-1", type: "enteredReviewMode", review: "Review PR #5081" },
                },
              },
            });
            // Transient idle during pendingReviewSubmissions sets backendReportedActive=false, staleThinkingRecheckAt=undefined.
            emit({
              backend: "codex",
              notification: {
                method: "thread/status/changed",
                params: { threadId, status: { type: "idle" } },
              },
            });
            // Split inner turn/started is non-adopted (keeps turn-outer) and must restore backendReportedActive.
            emit({
              backend: "codex",
              notification: {
                method: "turn/started",
                params: {
                  threadId,
                  turnId: "turn-inner",
                  turn: { id: "turn-inner", rootTurnId: "turn-outer", status: "inProgress" },
                },
              },
            });
            endSubmission?.();
          });
        }

        // Subsequent lagging idle metadata bump must NOT re-arm stale-thinking cleanup.
        view.rerender({ selected: true, updatedAt: 2_000, threadStatus: "idle" });
        view.rerender({ selected: false, updatedAt: 2_000, threadStatus: "idle" });
        act(() => {
          vi.advanceTimersByTime(5_000);
        });

        view.rerender({ selected: true, updatedAt: 2_000, threadStatus: "idle" });
        expect(view.result.current.activeTurnId, scenario).toBe("turn-outer");
        expect(
          view.result.current.entries.some((entry) => entry.type === "review" && entry.id === "entered-review-1"),
          scenario,
        ).toBe(true);
      } finally {
        view.unmount();
      }
    }
  } finally {
    vi.useRealTimers();
  }
});

it("ignores an earlier turn's active->idle navigation transition after a newer live review turn starts", () => {
  vi.useFakeTimers();
  let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
  };
  const threadId = "thread-prior-turn-nav-idle";
  const makeThread = (updatedAt: number, threadStatus: "idle" | "active"): NavigationThreadSummary => ({
    id: threadId,
    title: "Back-to-back turn nav lag test",
    titleSource: "explicit",
    source: "codex",
    threadStatus,
    updatedAt,
    linkedDirectories: [],
    inbox: { inInbox: false },
  });

  // Navigation initially reports "active" from an earlier turn before the new review starts.
  const view = renderHook(
    ({ selected, updatedAt, threadStatus }) => useThreadSessionState({
      desktopApi,
      thread: selected ? makeThread(updatedAt, threadStatus) : undefined,
    }),
    { initialProps: { selected: true, updatedAt: 1_000, threadStatus: "active" as "idle" | "active" } },
  );

  try {
    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId, turnId: "outer-2", turn: { id: "outer-2", status: "inProgress" } },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId,
            turnId: "outer-2",
            item: { id: "entered-2", type: "enteredReviewMode", review: "Review PR #5081" },
          },
        },
      });
      emit({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: { threadId, status: { type: "active" } },
        },
      });
    });

    // The earlier turn's lagging "idle" navigation snapshot arrives after outer-2 started.
    view.rerender({ selected: true, updatedAt: 1_500, threadStatus: "idle" });
    view.rerender({ selected: false, updatedAt: 1_500, threadStatus: "idle" });
    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    view.rerender({ selected: true, updatedAt: 1_500, threadStatus: "idle" });
    expect(view.result.current.activeTurnId).toBe("outer-2");
    expect(
      view.result.current.entries.some((entry) => entry.type === "review" && entry.id === "entered-2"),
    ).toBe(true);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});
