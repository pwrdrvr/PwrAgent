import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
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
    replay: {
      entries: messages,
      messages,
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  };
}

/** A desktop API whose reads of anything but the selected thread wait to be released. */
function heldReads(selectedId: string) {
  const reads: string[] = [];
  const pending: Array<() => void> = [];
  let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => { emit = listener; return () => undefined; },
    readThread: ({ threadId }) => {
      reads.push(threadId);
      if (threadId === selectedId) return Promise.resolve(readResponse(threadId));
      return new Promise((resolve) => { pending.push(() => resolve(readResponse(threadId))); });
    },
  };
  return { desktopApi, reads, pending, emit: (event: AgentEvent) => emit(event) };
}

const SELECTED = "selected";
// No more read-ahead threads than the cache keeps, so nothing is evicted and
// a second read of the same thread is always a bug.
const CANDIDATES = [SELECTED, "a", "b", "c", "d"];

type Step = { kind: "hover"; id: string } | { kind: "settle" };

it("reads ahead one thread at a time, never the selected one, and never one it already holds", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.oneof(
      fc.constantFrom(...CANDIDATES).map((id): Step => ({ kind: "hover", id })),
      fc.constant<Step>({ kind: "settle" }),
    ), { maxLength: 24 }),
    async (steps) => {
      const { desktopApi, reads, pending } = heldReads(SELECTED);
      const view = renderHook(() => useThreadSessionState({ desktopApi, thread: thread(SELECTED) }));
      try {
        await act(async () => {});
        expect(reads).toEqual([SELECTED]);
        for (const step of steps) {
          if (step.kind === "hover") {
            act(() => view.result.current.prefetch(thread(step.id)));
          } else {
            await act(async () => { pending.shift()?.(); });
          }
          expect(pending.length).toBeLessThanOrEqual(1);
        }
        const readAhead = reads.slice(1);
        expect(readAhead).not.toContain(SELECTED);
        expect(new Set(readAhead).size).toBe(readAhead.length);
      } finally {
        view.unmount();
      }
    },
  ), {
    numRuns: 5,
    // Two rests in a row: without the one-at-a-time guard both reads start.
    examples: [[[{ kind: "hover", id: "a" }, { kind: "hover", id: "d" }]]],
  });
});

it("opens a read-ahead thread with its transcript already in place", async () => {
  const { desktopApi, pending } = heldReads(SELECTED);
  const view = renderHook(
    ({ selected }) => useThreadSessionState({ desktopApi, thread: selected }),
    { initialProps: { selected: thread(SELECTED) } },
  );
  try {
    await act(async () => {});
    act(() => view.result.current.prefetch(thread("a")));
    await act(async () => { pending.shift()?.(); });
    view.rerender({ selected: thread("a") });
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.entries.map(({ id }) => id)).toEqual(["answer-a"]);
  } finally {
    view.unmount();
  }
});

it("keeps a read-ahead transcript live, so a thread opened mid-turn shows what it said since", async () => {
  const { desktopApi, pending, emit } = heldReads(SELECTED);
  const view = renderHook(
    ({ selected }) => useThreadSessionState({ desktopApi, thread: selected }),
    { initialProps: { selected: thread(SELECTED) } },
  );
  try {
    await act(async () => {});
    act(() => view.result.current.prefetch(thread("a")));
    await act(async () => { pending.shift()?.(); });
    // A turn runs after the read-ahead and before the click.
    act(() => {
      emit({ backend: "claude", notification: { method: "turn/started", params: {
        threadId: "a", turn: { id: "turn-a", status: "in_progress" },
      } } });
      emit({ backend: "claude", notification: { method: "item/completed", params: {
        threadId: "a", turnId: "turn-a", item: { id: "live-a", type: "agentMessage", phase: "final_answer", text: "Said since" },
      } } });
    });
    view.rerender({ selected: thread("a") });
    await act(async () => {});
    expect(view.result.current.entries.map(({ id }) => id)).toContain("live-a");
  } finally {
    view.unmount();
  }
});

it("never speculatively prefetches ACP threads, while still reading them when explicitly selected", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("acp:grok" as const, "acp:antigravity" as const, "acp:opencode" as const),
      fc.boolean(),
      async (acpSource, isRemote) => {
        const reads: Array<{ backend: string | undefined; threadId: string }> = [];
        const acpThread: NavigationThreadSummary = {
          ...thread(`acp-${acpSource}`),
          source: acpSource,
          ...(isRemote
            ? {
                federation: {
                  instanceLabel: "Peer 1",
                  peerStatus: "connected",
                  ref: {
                    target: { scope: "remote", instanceId: "peer-1" },
                    backend: acpSource,
                    threadId: `acp-${acpSource}`,
                  },
                },
              }
            : {}),
        };
        const desktopApi: DesktopApi = {
          onAgentEvent: () => () => undefined,
          readThread: async ({ backend, threadId }) => {
            reads.push({ backend, threadId });
            return {
              ...readResponse(threadId),
              backend: backend ?? "claude",
            };
          },
        };
        const view = renderHook(
          ({ selected }) => useThreadSessionState({ desktopApi, thread: selected }),
          { initialProps: { selected: thread(SELECTED) } },
        );
        try {
          await act(async () => {});
          expect(reads).toEqual([{ backend: "claude", threadId: SELECTED }]);

          act(() => view.result.current.prefetch(acpThread));
          await act(async () => {});
          expect(reads).toEqual([{ backend: "claude", threadId: SELECTED }]);

          // Opening the ACP thread explicitly still reads it normally.
          view.rerender({ selected: acpThread });
          await act(async () => {});
          expect(reads).toEqual([
            { backend: "claude", threadId: SELECTED },
            { backend: acpSource, threadId: acpThread.id },
          ]);
        } finally {
          view.unmount();
        }
      },
    ),
    {
      numRuns: 5,
      examples: [
        ["acp:grok", false],
        ["acp:antigravity", false],
        ["acp:grok", true],
      ],
    },
  );
});
