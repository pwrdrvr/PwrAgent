import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { MAX_VIEW_ONLY_THREADS } from "../thread-session-cache";
import { useThreadSessionState } from "../useThreadSessionState";

function thread(id: string): NavigationThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    summary: "",
    source: "claude",
    inbox: { inInbox: false },
    linkedDirectories: [],
    updatedAt: 1,
  };
}

function readResponse(threadId: string): AppServerReadThreadResponse {
  const messages = [{ type: "message" as const, id: `answer-${threadId}`, role: "assistant" as const, phase: "final" as const, text: `Answer ${threadId}` }];
  return {
    backend: "claude",
    threadId,
    fetchedAt: 2,
    replay: { entries: messages, messages, pagination: { supportsPagination: false, hasPreviousPage: false } },
  };
}

// The open thread plus a full set of viewed ones.
const VIEWED = Array.from({ length: MAX_VIEW_ONLY_THREADS + 1 }, (_, index) => `viewed-${index}`);
// Threads this window never opens, such as Factory or automation runs.
const BACKGROUND = ["background-0", "background-1", "background-2"];

type Step =
  | { kind: "event"; notification: AgentEvent["notification"] }
  | { kind: "tick"; ms: number };

const backgroundEvent = fc.constantFrom(...BACKGROUND).chain((threadId) => fc.oneof(
  fc.constantFrom("armed", "compacting", "verifying", "held").map((phase): AgentEvent["notification"] => ({
    method: "thread/autoCompaction/updated", params: { threadId, phase },
  }) as AgentEvent["notification"]),
  fc.constantFrom("offered", "armed", "idle").map((phase): AgentEvent["notification"] => ({
    method: "thread/turnRecovery/updated", params: { threadId, phase },
  }) as AgentEvent["notification"]),
  fc.constant({
    method: "turn/started", params: { threadId, turn: { id: `turn-${threadId}`, status: "in_progress" } },
  } as AgentEvent["notification"]),
  fc.constant({
    method: "turn/completed",
    params: { threadId, turnId: `turn-${threadId}`, turn: { id: `turn-${threadId}`, status: "completed", output: [] } },
  } as AgentEvent["notification"]),
  fc.constantFrom("idle", "active").map((type) => ({
    method: "thread/status/changed", params: { threadId, status: { type } },
  }) as AgentEvent["notification"]),
));

const step: fc.Arbitrary<Step> = fc.oneof(
  backgroundEvent.map((notification): Step => ({ kind: "event", notification })),
  fc.integer({ min: 0, max: 400 }).map((ms): Step => ({ kind: "tick", ms })),
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000);
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Opens every viewed thread, delivers `steps` for threads this window never
 * opened, then reopens the viewed threads. A live event for a thread the
 * window does not hold keeps only what the next read restores, so it must
 * never push an opened thread's transcript out: reopening one never reads it
 * again.
 */
async function replay(steps: Step[]) {
  const reads: string[] = [];
  const pending: Array<() => void> = [];
  let emit: (event: AgentEvent) => void = () => undefined;
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: ({ threadId }) => {
      reads.push(threadId);
      return new Promise((resolve) => { pending.push(() => resolve(readResponse(threadId))); });
    },
  };
  const settleAll = async () => {
    while (pending.length) await act(async () => { pending.shift()?.(); });
  };
  const view = renderHook(
    ({ selected }) => useThreadSessionState({ desktopApi, thread: selected }),
    { initialProps: { selected: thread(VIEWED[0]!) } },
  );
  try {
    for (const id of VIEWED) {
      vi.advanceTimersByTime(10);
      view.rerender({ selected: thread(id) });
      await act(async () => {});
      await settleAll();
    }
    expect(reads).toEqual(VIEWED);

    for (const current of steps) {
      if (current.kind === "event") {
        act(() => emit({ backend: "claude", notification: current.notification }));
      } else {
        vi.advanceTimersByTime(current.ms);
      }
    }
    await settleAll();
    const before = reads.length;

    // Reopen the viewed threads newest first, so reopening one never itself
    // ages another out.
    for (const id of [...VIEWED].reverse()) {
      vi.advanceTimersByTime(10);
      view.rerender({ selected: thread(id) });
      await act(async () => {});
      await settleAll();
    }
    expect({ rereadViewed: reads.slice(before) }).toEqual({ rereadViewed: [] });
  } finally {
    view.unmount();
  }
}

it("a compaction update for a thread this window never opened keeps every opened transcript", async () => {
  // The stub the update created was the newest view-only session, so it
  // pushed the oldest opened transcript out and reopening it read it again.
  await replay([{ kind: "event", notification: {
    method: "thread/autoCompaction/updated", params: { threadId: "background-0", phase: "compacting" },
  } as AgentEvent["notification"] }]);
});

it("a background turn that starts and finishes keeps every opened transcript", async () => {
  // While running, the thread is protected; once it finishes it is an idle
  // session without a transcript, ranked by its newest touch.
  await replay([
    { kind: "event", notification: {
      method: "turn/started", params: { threadId: "background-0", turn: { id: "turn-0", status: "in_progress" } },
    } as AgentEvent["notification"] },
    { kind: "event", notification: {
      method: "turn/completed",
      params: { threadId: "background-0", turnId: "turn-0", turn: { id: "turn-0", status: "completed", output: [] } },
    } as AgentEvent["notification"] },
    { kind: "event", notification: {
      method: "thread/status/changed", params: { threadId: "background-0", status: { type: "idle" } },
    } as AgentEvent["notification"] },
  ]);
});

it("live events for threads this window never opened never push an opened transcript out", async () => {
  // Renders the hook, so CI keeps the five-run budget; the counterexamples
  // that runs found are pinned above.
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 24 }), replay), {
    numRuns: 5,
  });
});

it("reads ahead a thread whose only session came from a live event", async () => {
  // A compaction update for a thread this window never opened leaves a
  // session without a transcript. Read-ahead skipped any thread with a
  // session, so hovering that thread never read it.
  const reads: string[] = [];
  let emit: (event: AgentEvent) => void = () => undefined;
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: async ({ threadId }) => {
      reads.push(threadId);
      return readResponse(threadId);
    },
  };
  const view = renderHook(() => useThreadSessionState({ desktopApi, thread: thread("open") }));
  try {
    await act(async () => {});
    act(() => emit({ backend: "claude", notification: {
      method: "thread/autoCompaction/updated", params: { threadId: "background-0", phase: "compacting" },
    } as AgentEvent["notification"] }));
    await act(async () => { view.result.current.prefetch(thread("background-0")); });
    expect(reads).toEqual(["open", "background-0"]);
  } finally {
    view.unmount();
  }
});
