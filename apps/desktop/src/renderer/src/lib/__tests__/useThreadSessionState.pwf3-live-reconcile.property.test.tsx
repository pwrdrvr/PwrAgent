import { act, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

const target = { scope: "remote" as const, instanceId: "owner-pwf3" };
const threadId = "thread-pwf3-live-reconcile";

function remoteThread(): NavigationThreadSummary {
  return {
    id: threadId,
    title: "Remote PWF3 thread",
    titleSource: "explicit",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: 1_000,
    threadStatus: "active",
    federation: {
      ref: { backend: "codex", target, threadId },
      instanceLabel: "Owner",
      capabilities: ["thread_detail", "event_subscriptions"],
    },
  };
}

function makeResponse(entries: AppServerThreadEntry[], active: boolean): AppServerReadThreadResponse {
  return {
    backend: "codex",
    threadId,
    fetchedAt: Date.now(),
    threadStatus: active ? "active" : "idle",
    replay: {
      entries,
      messages: entries
        .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
        .map(({ type: _type, ...message }) => message),
      pagination: { supportsPagination: true, hasPreviousPage: false },
      threadStatus: active ? "active" : "idle",
    },
  };
}

// Rule: when a remote viewer hydrates an in-progress assistant message mid-turn
// and subsequently receives live PWF3 item/agentMessage/delta events for the
// same itemId (which carry no phase), the hydrated prefix and phase are never
// dropped or overwritten.
it("property: live PWF3 deltas append onto an already-hydrated mid-turn assistant prefix and preserve its phase", async () => {
  const word = fc.string({ minLength: 1, maxLength: 16 }).filter((value) => /\S/.test(value));
  await fc.assert(
    fc.asyncProperty(
      word,
      fc.array(word, { minLength: 1, maxLength: 3 }),
      fc.constantFrom<"final" | "commentary" | undefined>("final", "commentary", undefined),
      async (prefix, deltas, phase) => {
        const turnId = "turn-hydrated-prefix";
        const itemId = "assistant-hydrated-prefix";
        const runningTurn = { id: turnId, status: "in_progress" as const, startedAt: 1_000 };
        const readThread = vi.fn(async () =>
          makeResponse(
            [
              { type: "message", id: "user-1", role: "user", text: "Prompt", createdAt: 1_000, turn: runningTurn },
              {
                type: "message",
                id: itemId,
                role: "assistant",
                ...(phase ? { phase } : {}),
                text: prefix,
                createdAt: 1_100,
                turn: runningTurn,
              },
            ],
            true,
          ),
        );
        let emit!: (event: AgentEvent) => void;
        const desktopApi: DesktopApi = {
          readThread,
          onAgentEvent: (listener) => {
            emit = listener;
            return () => undefined;
          },
        };
        const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread: remoteThread() }));
        try {
          await waitFor(() => expect(result.current.entries.some((entry) => entry.id === itemId)).toBe(true));

          for (const delta of deltas) {
            act(() => {
              emit({
                backend: "codex",
                federationTarget: target,
                notification: {
                  method: "item/agentMessage/delta",
                  params: { threadId, turnId, itemId, delta },
                },
              } as AgentEvent);
            });
          }

          const expectedText = prefix + deltas.join("");
          expect(result.current.pendingAssistantMessage).toBeDefined();
          expect(result.current.pendingAssistantMessage!.id).toBe(itemId);
          expect(result.current.pendingAssistantMessage!.text).toBe(expectedText);
          expect(result.current.pendingAssistantMessage!.phase).toBe(phase);

          act(() => {
            emit({
              backend: "codex",
              federationTarget: target,
              notification: {
                method: "turn/completed",
                params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
              },
            } as AgentEvent);
          });

          const matching = result.current.entries.filter(
            (entry): entry is AppServerThreadMessageEntry => entry.type === "message" && entry.id === itemId,
          );
          expect(matching).toHaveLength(1);
          expect(matching[0]!.text).toBe(expectedText);
          expect(matching[0]!.phase).toBe(phase);
        } finally {
          unmount();
        }
      },
    ),
    { numRuns: 5 },
  );
});

// Rule: when a delayed mid-turn history read returns a stale shorter copy of
// an assistant message (phase: "final") while live PWF3 deltas continue to
// advance the same itemId, a subsequent PWF3 turn/completed (without
// turn.output or item/completed) must keep the full streamed text and preserve
// phase: "final" instead of reverting to stale text or erasing the final phase.
it("property: PWF3 turn/completed keeps full live text and phase=final after a stale delayed read", async () => {
  const chunk = fc.string({ minLength: 1, maxLength: 16 }).filter((value) => /\S/.test(value));
  await fc.assert(
    fc.asyncProperty(chunk, chunk, chunk, async (alpha, beta, gamma) => {
      const turnId = "turn-overtaken";
      const itemId = "assistant-overtaken";
      const runningTurn = { id: turnId, status: "in_progress" as const, startedAt: 1_000 };
      const initialResponse = makeResponse(
        [{ type: "message", id: "user-0", role: "user", text: "Seeded", createdAt: 500 }],
        false,
      );
      const staleDeferred = Promise.withResolvers<AppServerReadThreadResponse>();
      let readCalls = 0;
      const readThread = vi.fn(async () => {
        readCalls += 1;
        if (readCalls === 1) return initialResponse;
        if (readCalls === 2) return staleDeferred.promise;
        return makeResponse(
          [
            { type: "message", id: "user-1", role: "user", text: "Live", createdAt: 1_000, turn: { ...runningTurn, status: "completed" } },
            {
              type: "message",
              id: itemId,
              role: "assistant",
              phase: "final",
              text: alpha + beta + gamma,
              createdAt: 1_100,
              turn: { ...runningTurn, status: "completed" },
            },
            {
              type: "activity",
              id: "tool-1",
              summary: "Ran 1 command",
              status: "completed",
              createdAt: 1_200,
              turn: { ...runningTurn, status: "completed" },
              details: [{ id: "tool-1", kind: "command", label: "echo verify", status: "completed" }],
            },
          ],
          false,
        );
      });
      let emit!: (event: AgentEvent) => void;
      const desktopApi: DesktopApi = {
        readThread,
        onAgentEvent: (listener) => {
          emit = listener;
          return () => undefined;
        },
      };
      const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread: remoteThread() }));
      try {
        await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));

        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "turn/started",
              params: { threadId, turnId, turn: { id: turnId, status: "inProgress" } },
            },
          } as AgentEvent);
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId, delta: alpha },
            },
          } as AgentEvent);
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "federation/eventStream/changed",
              params: { instanceId: target.instanceId, epoch: "mid-turn-reset", threadId },
            },
          } as AgentEvent);
        });

        await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));

        // Live delta overtakes the delayed stale read.
        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId, delta: beta },
            },
          } as AgentEvent);
        });

        // Stale delayed read resolves with only `alpha` (phase: "final") plus a completed tool.
        await act(async () => {
          staleDeferred.resolve(
            makeResponse(
              [
                { type: "message", id: "user-1", role: "user", text: "Live", createdAt: 1_000, turn: runningTurn },
                {
                  type: "message",
                  id: itemId,
                  role: "assistant",
                  phase: "final",
                  text: alpha,
                  createdAt: 1_100,
                  turn: runningTurn,
                },
                {
                  type: "activity",
                  id: "tool-1",
                  summary: "Ran 1 command",
                  status: "completed",
                  createdAt: 1_200,
                  turn: runningTurn,
                  details: [{ id: "tool-1", kind: "command", label: "echo verify", status: "completed" }],
                },
              ],
              true,
            ),
          );
          await Promise.resolve();
        });

        // Final delta and PWF3 turn/completed (no turn.output, no item/completed).
        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId, delta: gamma },
            },
          } as AgentEvent);
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "turn/completed",
              params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
            },
          } as AgentEvent);
        });

        const assistants = result.current.entries.filter(
          (entry): entry is AppServerThreadMessageEntry =>
            entry.type === "message" && entry.role === "assistant" && entry.turn?.id === turnId,
        );
        expect(assistants).toHaveLength(1);
        expect(assistants[0]!.id).toBe(itemId);
        expect(assistants[0]!.text).toBe(alpha + beta + gamma);
        expect(assistants[0]!.phase).toBe("final");
      } finally {
        unmount();
      }
    }),
    { numRuns: 5 },
  );
});

it("scaling: n/2n/4n PWF3 live deltas on a hydrated assistant item keep readThread calls O(1)", async () => {
  for (const n of [16, 32, 64]) {
    const turnId = `turn-scale-${n}`;
    const itemId = `assistant-scale-${n}`;
    const runningTurn = { id: turnId, status: "in_progress" as const, startedAt: 1_000 };
    const readThread = vi.fn(async () =>
      makeResponse(
        [
          { type: "message", id: "user-1", role: "user", text: "Prompt", createdAt: 1_000, turn: runningTurn },
          {
            type: "message",
            id: itemId,
            role: "assistant",
            phase: "final",
            text: "prefix:",
            createdAt: 1_100,
            turn: runningTurn,
          },
        ],
        true,
      ),
    );
    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };
    const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread: remoteThread() }));
    try {
      await waitFor(() => expect(result.current.entries.some((entry) => entry.id === itemId)).toBe(true));
      const baselineReads = readThread.mock.calls.length;

      for (let i = 0; i < n; i += 1) {
        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId, delta: "x" },
            },
          } as AgentEvent);
        });
      }

      expect(result.current.pendingAssistantMessage?.text).toBe(`prefix:${"x".repeat(n)}`);
      expect(result.current.pendingAssistantMessage?.phase).toBe("final");
      expect(readThread.mock.calls.length).toBe(baselineReads);
    } finally {
      unmount();
    }
  }
});

// Rule: when a mid-turn readThread hydrates a strictly longer copy of the same
// assistant itemId than pendingAssistantMessage (for example after a PWF3
// SUB_RESET whose snapshot already advanced past pending deltas), turn/completed
// without turn.output must preserve the fuller hydrated text instead of
// truncating it back to the stale pendingAssistantMessage prefix.
it("property: turn/completed keeps fuller hydrated response text when ahead of pendingAssistantMessage", async () => {
  const chunk = fc.string({ minLength: 1, maxLength: 16 }).filter((value) => /\S/.test(value));
  await fc.assert(
    fc.asyncProperty(chunk, chunk, async (prefix, suffix) => {
      const turnId = "turn-hydrated-ahead";
      const itemId = "assistant-hydrated-ahead";
      const runningTurn = { id: turnId, status: "in_progress" as const, startedAt: 1_000 };
      let readCalls = 0;
      const readThread = vi.fn(async () => {
        readCalls += 1;
        if (readCalls === 1) {
          return makeResponse(
            [{ type: "message", id: "user-0", role: "user", text: "Seeded", createdAt: 500 }],
            false,
          );
        }
        return makeResponse(
          [
            { type: "message", id: "user-0", role: "user", text: "Seeded", createdAt: 500 },
            { type: "message", id: "user-1", role: "user", text: "Live prompt", createdAt: 1_000, turn: runningTurn },
            {
              type: "message",
              id: itemId,
              role: "assistant",
              phase: "final",
              text: prefix + suffix,
              createdAt: 1_100,
              turn: runningTurn,
            },
          ],
          true,
        );
      });
      let emit!: (event: AgentEvent) => void;
      const desktopApi: DesktopApi = {
        readThread,
        onAgentEvent: (listener) => {
          emit = listener;
          return () => undefined;
        },
      };
      const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread: remoteThread() }));
      try {
        await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));

        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "turn/started",
              params: { threadId, turnId, turn: { id: turnId, status: "inProgress" } },
            },
          } as AgentEvent);
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId, turnId, itemId, delta: prefix },
            },
          } as AgentEvent);
        });

        expect(result.current.pendingAssistantMessage?.text).toBe(prefix);

        // Trigger a mid-turn hydration whose snapshot is strictly ahead of pendingAssistantMessage.
        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "federation/eventStream/changed",
              params: { instanceId: target.instanceId, epoch: "mid-turn-ahead", threadId },
            },
          } as AgentEvent);
        });
        await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));

        // PWF3 turn/completed arrives without turn.output or item/completed.
        act(() => {
          emit({
            backend: "codex",
            federationTarget: target,
            notification: {
              method: "turn/completed",
              params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
            },
          } as AgentEvent);
        });

        const assistants = result.current.entries.filter(
          (entry): entry is AppServerThreadMessageEntry =>
            entry.type === "message" && entry.role === "assistant" && entry.turn?.id === turnId,
        );
        expect(assistants).toHaveLength(1);
        expect(assistants[0]!.id).toBe(itemId);
        expect(assistants[0]!.text).toBe(prefix + suffix);
        expect(assistants[0]!.phase).toBe("final");
      } finally {
        unmount();
      }
    }),
    { numRuns: 5 },
  );
});

// Rule: streaming item/agentMessage/delta on a long thread must not linearly scan
// response.replay.entries on every chunk (avoid O(N * M) renderer work).
it("scaling: live item/agentMessage/delta avoids O(N * M) scans of response.replay.entries", async () => {
  const historyCount = 64;
  const rawEntries: AppServerThreadEntry[] = Array.from({ length: historyCount }, (_, index) => ({
    type: "message" as const,
    id: `hist-${index}`,
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `Historical entry ${index}`,
    createdAt: 1_000 + index,
    turn: { id: `turn-hist-${Math.floor(index / 2)}`, status: "completed" as const },
  }));
  let firstEntryAccesses = 0;
  const proxiedEntries = new Proxy(rawEntries, {
    get(entriesTarget, prop, receiver) {
      if (prop === "0") {
        firstEntryAccesses += 1;
      }
      return Reflect.get(entriesTarget, prop, receiver);
    },
  });
  const response: AppServerReadThreadResponse = {
    backend: "codex",
    threadId,
    fetchedAt: Date.now(),
    threadStatus: "idle",
    replay: {
      entries: proxiedEntries,
      messages: rawEntries
        .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
        .map(({ type: _type, ...message }) => message),
      pagination: { supportsPagination: true, hasPreviousPage: false },
      threadStatus: "idle",
    },
  };
  const readThread = vi.fn(async () => response);
  let emit!: (event: AgentEvent) => void;
  const desktopApi: DesktopApi = {
    readThread,
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
  };
  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread: remoteThread() }));
  try {
    await waitFor(() => expect(result.current.entries).toHaveLength(historyCount));
    const deltaTurnId = "turn-live-scan";
    const deltaItemId = "assistant-live-scan";
    act(() => {
      emit({
        backend: "codex",
        federationTarget: target,
        notification: { method: "turn/started", params: { threadId, turn: { id: deltaTurnId } } },
      } as AgentEvent);
    });
    const accessesBeforeDeltas = firstEntryAccesses;
    const chunkCount = 40;
    act(() => {
      for (let index = 0; index < chunkCount; index += 1) {
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId, turnId: deltaTurnId, itemId: deltaItemId, delta: "a" },
          },
        } as AgentEvent);
      }
    });
    // Zero per-chunk linear scans of response.replay.entries during streaming.
    expect(firstEntryAccesses - accessesBeforeDeltas).toBeLessThan(chunkCount);
    expect(result.current.pendingAssistantMessage?.text).toBe("a".repeat(chunkCount));
  } finally {
    unmount();
  }
});
