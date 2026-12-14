import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { MAX_PREFETCHED_THREADS, MAX_VIEW_ONLY_THREADS } from "../thread-session-cache";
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
// More read-ahead candidates than the read-ahead pool keeps.
const READ_AHEAD = Array.from({ length: MAX_PREFETCHED_THREADS + 2 }, (_, index) => `ahead-${index}`);

type Step =
  | { kind: "hover"; id: string }
  | { kind: "settle" }
  | { kind: "tick"; ms: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constantFrom(...READ_AHEAD).map((id): Step => ({ kind: "hover", id })),
  fc.constant<Step>({ kind: "settle" }),
  // Ties on the millisecond decide which read-ahead loses its slot.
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
 * Opens every viewed thread, reads ahead per `steps`, then reopens the viewed
 * threads. Reading ahead may cost reads of read-ahead threads, but it must
 * never push a thread the operator opened out of the window, so reopening
 * one never reads it again.
 *
 * Scope: only read-ahead acts between the two passes. Live events for threads
 * this window does not hold are modeled in
 * useThreadSessionState.unheld-events-model.property.test.tsx.
 */
async function replay(steps: Step[]) {
  const reads: string[] = [];
  const pending: Array<() => void> = [];
  const desktopApi: DesktopApi = {
    onAgentEvent: () => () => undefined,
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
    { initialProps: { selected: thread(VIEWED[0]) } },
  );
  try {
    for (const id of VIEWED) {
      vi.advanceTimersByTime(10);
      view.rerender({ selected: thread(id) });
      await act(async () => {});
      await settleAll();
    }
    const viewedReads = reads.length;
    expect(viewedReads).toBe(VIEWED.length);

    for (const current of steps) {
      if (current.kind === "hover") {
        act(() => view.result.current.prefetch(thread(current.id)));
      } else if (current.kind === "settle") {
        await act(async () => { pending.shift()?.(); });
      } else {
        vi.advanceTimersByTime(current.ms);
      }
    }
    await settleAll();
    const aheadReads = reads.length;

    // Reopen the viewed threads newest first, so reopening one never itself
    // ages another out.
    for (const id of [...VIEWED].reverse()) {
      vi.advanceTimersByTime(10);
      view.rerender({ selected: thread(id) });
      await act(async () => {});
      await settleAll();
    }
    expect({ rereadViewed: reads.slice(aheadReads) }).toEqual({ rereadViewed: [] });
  } finally {
    view.unmount();
  }
}

it("a read-ahead that loses the tie for a slot does not come back as an opened thread", async () => {
  // One more rest than the pool keeps, all on one millisecond: the last
  // read-ahead loses the tie for a slot as soon as it is added. Its read then
  // recreated it without the read-ahead mark, among the opened threads,
  // pushing the oldest one out.
  await replay(READ_AHEAD.slice(0, MAX_PREFETCHED_THREADS + 1)
    .flatMap((id): Step[] => [{ kind: "hover", id }, { kind: "settle" }]));
});

it("reading ahead never pushes an opened thread out of the window", async () => {
  // Renders the hook, so CI keeps the five-run budget; the counterexample
  // that run found is pinned above.
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), replay), {
    numRuns: 5,
  });
});

it("reads each row once while the pointer moves back and forth over a few rows", async () => {
  // Scaling audit: with a four-slot read-ahead pool, four passes over eight
  // rows read 32 transcripts, because each new read-ahead evicted the one the
  // pointer came back to. Each row should be read once.
  const rows = Array.from({ length: 8 }, (_, index) => `row-${index}`);
  const reads: string[] = [];
  const pending: Array<() => void> = [];
  const desktopApi: DesktopApi = {
    onAgentEvent: () => () => undefined,
    readThread: ({ threadId }) => {
      reads.push(threadId);
      return new Promise((resolve) => { pending.push(() => resolve(readResponse(threadId))); });
    },
  };
  const view = renderHook(() => useThreadSessionState({ desktopApi, thread: thread("open") }));
  try {
    await act(async () => { pending.shift()?.(); });
    reads.length = 0;
    for (let pass = 0; pass < 4; pass++) {
      for (const id of pass % 2 ? [...rows].reverse() : rows) {
        vi.advanceTimersByTime(200);
        act(() => view.result.current.prefetch(thread(id)));
        await act(async () => { pending.shift()?.(); });
      }
    }
    expect(reads).toEqual(rows);
  } finally {
    view.unmount();
  }
});

it("reads ahead the newest hover once the read-ahead pool is full", async () => {
  // A full pool holds transcripts. The newest hover takes its slot before its
  // read starts, so ranking the pool by transcript would evict it on arrival
  // and no read-ahead past the pool size would ever run.
  const reads: string[] = [];
  const desktopApi: DesktopApi = {
    onAgentEvent: () => () => undefined,
    readThread: async ({ threadId }) => {
      reads.push(threadId);
      return readResponse(threadId);
    },
  };
  const view = renderHook(() => useThreadSessionState({ desktopApi, thread: thread("open") }));
  try {
    await act(async () => {});
    reads.length = 0;
    for (const id of READ_AHEAD) {
      vi.advanceTimersByTime(200);
      await act(async () => { view.result.current.prefetch(thread(id)); });
    }
    expect(reads).toEqual(READ_AHEAD);
  } finally {
    view.unmount();
  }
});

it("does not read ahead a thread whose read failed", async () => {
  // A failed read leaves a session with neither a transcript nor a read in
  // flight. Reopening the thread is the retry; a hover must not hit the
  // failing owner again.
  const reads: string[] = [];
  const desktopApi: DesktopApi = {
    onAgentEvent: () => () => undefined,
    readThread: async ({ threadId }) => {
      reads.push(threadId);
      if (threadId === "broken") throw new Error("owner unavailable");
      return readResponse(threadId);
    },
  };
  const view = renderHook(
    ({ selected }) => useThreadSessionState({ desktopApi, thread: selected }),
    { initialProps: { selected: thread("broken") } },
  );
  try {
    await act(async () => {});
    view.rerender({ selected: thread("open") });
    await act(async () => {});
    vi.advanceTimersByTime(200);
    await act(async () => { view.result.current.prefetch(thread("broken")); });
    expect(reads).toEqual(["broken", "open"]);
  } finally {
    view.unmount();
  }
});
