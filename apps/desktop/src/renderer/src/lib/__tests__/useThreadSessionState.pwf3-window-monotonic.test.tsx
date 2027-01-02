import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

const target = { scope: "remote" as const, instanceId: "owner-m4-mini" };
const threadId = "01a2bee1-c1da-7d02-8208-77d8e7721567";

function remoteCodexThread(): NavigationThreadSummary {
  return {
    id: threadId,
    title: "Fix npm release reconciliation without runner sleeps",
    titleSource: "explicit",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: 1_000,
    threadStatus: "idle",
    federation: {
      ref: { backend: "codex", target, threadId },
      instanceLabel: "M4 Mini",
      capabilities: ["thread_detail", "event_subscriptions"],
    },
  };
}

function makeWindowResponse(params: {
  entries: AppServerThreadEntry[];
  membership: string;
  hasPreviousPage: boolean;
  previousCursor?: string;
  deferred?: boolean;
  active?: boolean;
}): AppServerReadThreadResponse {
  const { entries, membership, hasPreviousPage, previousCursor, deferred = true, active = false } = params;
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
      pagination: {
        supportsPagination: true,
        hasPreviousPage,
        ...(previousCursor ? { previousCursor } : {}),
        window: {
          membership,
          deferred,
          fragments: [],
        },
      },
      threadStatus: active ? "active" : "idle",
    },
  };
}

function makeFullResponse(entries: AppServerThreadEntry[], active = false): AppServerReadThreadResponse {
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
      pagination: {
        supportsPagination: true,
        hasPreviousPage: false,
      },
      threadStatus: active ? "active" : "idle",
    },
  };
}

describe("useThreadSessionState PWF3 bounded window monotonicity", () => {
  it("keeps previously visible prior turn on screen when sending a new message and receiving narrow 1-turn SUB_RESET refreshes", async () => {
    const turnN = { id: "turn-N", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
    const turnN1Active = { id: "turn-N+1", status: "in_progress" as const, startedAt: 3_000 };
    const turnN1Done = { id: "turn-N+1", status: "completed" as const, startedAt: 3_000, completedAt: 4_000 };

    const priorEntries: AppServerThreadEntry[] = [
      { type: "message", id: "u-N", role: "user", text: "Should we pick Option A or B?", createdAt: 1_000, turn: turnN },
      { type: "message", id: "a-N", role: "assistant", phase: "final", text: "Decision needed: Option A vs Option B.", createdAt: 2_000, turn: turnN },
    ];
    const newTurnStartEntries: AppServerThreadEntry[] = [
      { type: "message", id: "u-N+1", role: "user", text: "Bro I have no idea.", createdAt: 3_000, turn: turnN1Active },
    ];
    const newTurnMidEntries: AppServerThreadEntry[] = [
      { type: "message", id: "u-N+1", role: "user", text: "Bro I have no idea.", createdAt: 3_000, turn: turnN1Active },
      { type: "activity", id: "act-N+1", summary: "Reviewed workflow", details: [], createdAt: 3_200, turn: turnN1Active },
      { type: "message", id: "a-N+1", role: "assistant", text: "My call is Option A", createdAt: 3_500, turn: turnN1Active },
    ];
    const newTurnDoneEntries: AppServerThreadEntry[] = [
      { type: "message", id: "u-N+1", role: "user", text: "Bro I have no idea.", createdAt: 3_000, turn: turnN1Done },
      { type: "activity", id: "act-N+1", summary: "Reviewed workflow", details: [], createdAt: 3_200, turn: turnN1Done },
      { type: "message", id: "a-N+1", role: "assistant", phase: "final", text: "My call is Option A for future releases.", createdAt: 4_000, turn: turnN1Done },
    ];

    let readCall = 0;
    const readThread = vi.fn(async () => {
      readCall += 1;
      if (readCall === 1) {
        return makeWindowResponse({
          entries: priorEntries,
          membership: "m-turn-N",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N",
        });
      }
      if (readCall === 2) {
        return makeWindowResponse({
          entries: newTurnStartEntries,
          membership: "m-turn-N+1-start",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N+1",
          active: true,
        });
      }
      if (readCall === 3) {
        return makeWindowResponse({
          entries: newTurnMidEntries,
          membership: "m-turn-N+1-mid",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N+1",
          active: true,
        });
      }
      return makeWindowResponse({
        entries: newTurnDoneEntries,
        membership: "m-turn-N+1-done",
        hasPreviousPage: true,
        previousCursor: "pwf3:window:before-N+1",
        active: false,
      });
    });

    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };

    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: remoteCodexThread() }),
    );
    try {
      await waitFor(() => expect(result.current.entries.map((entry) => entry.id)).toEqual(["u-N", "a-N"]));

      // Operator sends a new message.
      act(() => {
        const optimisticId = result.current.addOptimisticUserMessage("Bro I have no idea.");
        result.current.setActiveTurnId("turn-N+1");
        result.current.bindOptimisticUserMessageToTurn(optimisticId, "turn-N+1");
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "turn/started",
            params: { threadId, turnId: "turn-N+1", turn: { id: "turn-N+1", status: "inProgress" } },
          },
        } as AgentEvent);
        // Thread-scoped SUB_RESET triggers narrow 1-turn bounded refresh #1.
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: {
              instanceId: target.instanceId,
              epoch: "reset-1",
              threadId,
              navigationContinuous: true,
              fullNavigationContinuous: true,
            },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
      expect(result.current.entries.map((entry) => entry.id)).toEqual(["u-N", "a-N", "u-N+1"]);
      expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:before-N");

      // Mid-turn SUB_RESET #2 changes window membership again.
      act(() => {
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: {
              instanceId: target.instanceId,
              epoch: "reset-2",
              threadId,
              navigationContinuous: true,
              fullNavigationContinuous: true,
            },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(3));
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "u-N", "a-N", "u-N+1", "act-N+1", "a-N+1",
      ]);
      expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:before-N");

      // Turn completes and refreshes again with final membership.
      act(() => {
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "turn/completed",
            params: { threadId, turnId: "turn-N+1", turn: { id: "turn-N+1", status: "completed" } },
          },
        } as AgentEvent);
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: {
              instanceId: target.instanceId,
              epoch: "reset-3",
              threadId,
              navigationContinuous: true,
              fullNavigationContinuous: true,
            },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(4));
      expect(result.current.entries.map((entry) => entry.id)).toEqual([
        "u-N", "a-N", "u-N+1", "act-N+1", "a-N+1",
      ]);
      expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:before-N");
    } finally {
      unmount();
    }
  });

  it("preserves loadedHistory from Load earlier across repeated SUB_RESET refreshes during a new turn", async () => {
    const turnNMinus1 = { id: "turn-N-1", status: "completed" as const, startedAt: 100, completedAt: 200 };
    const turnN = { id: "turn-N", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
    const turnN1 = { id: "turn-N+1", status: "in_progress" as const, startedAt: 3_000 };

    const readThread = vi.fn(async (req: { before?: string }) => {
      if (req.before === "pwf3:window:before-N") {
        return makeWindowResponse({
          entries: [
            { type: "message", id: "u-N-1", role: "user", text: "Earlier ask", createdAt: 100, turn: turnNMinus1 },
            { type: "message", id: "a-N-1", role: "assistant", phase: "final", text: "Earlier answer", createdAt: 200, turn: turnNMinus1 },
          ],
          membership: "m-turn-N-1",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N-1",
        });
      }
      if (readThread.mock.calls.length === 1) {
        return makeWindowResponse({
          entries: [
            { type: "message", id: "u-N", role: "user", text: "Prior ask", createdAt: 1_000, turn: turnN },
            { type: "message", id: "a-N", role: "assistant", phase: "final", text: "Decision needed", createdAt: 2_000, turn: turnN },
          ],
          membership: "m-turn-N",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N",
        });
      }
      return makeWindowResponse({
        entries: [
          { type: "message", id: "u-N+1", role: "user", text: "Bro I have no idea.", createdAt: 3_000, turn: turnN1 },
          ...(readThread.mock.calls.length >= 4
            ? [{ type: "message" as const, id: "a-N+1", role: "assistant" as const, text: "Option A", createdAt: 3_500, turn: turnN1 }]
            : []),
        ],
        membership: `m-turn-N+1-${readThread.mock.calls.length}`,
        hasPreviousPage: true,
        previousCursor: "pwf3:window:before-N+1",
        active: true,
      });
    });

    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };

    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: remoteCodexThread() }),
    );
    try {
      await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(["u-N", "a-N"]));

      await act(async () => {
        await result.current.loadOlder();
      });
      expect(result.current.entries.map((e) => e.id)).toEqual(["u-N-1", "a-N-1", "u-N", "a-N"]);

      // Send new turn + first SUB_RESET.
      act(() => {
        result.current.addOptimisticUserMessage("Bro I have no idea.");
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "turn/started",
            params: { threadId, turnId: "turn-N+1", turn: { id: "turn-N+1", status: "inProgress" } },
          },
        } as AgentEvent);
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: { instanceId: target.instanceId, epoch: "e1", threadId, navigationContinuous: true },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(3));
      expect(result.current.entries.map((e) => e.id)).toEqual(["u-N-1", "a-N-1", "u-N", "a-N", "u-N+1"]);
      expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:before-N-1");

      // Second SUB_RESET with changing membership must still retain all earlier pages.
      act(() => {
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: { instanceId: target.instanceId, epoch: "e2", threadId, navigationContinuous: true },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(4));
      expect(result.current.entries.map((e) => e.id)).toEqual(["u-N-1", "a-N-1", "u-N", "a-N", "u-N+1", "a-N+1"]);
      expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:before-N-1");
    } finally {
      unmount();
    }
  });

  it("keeps Turn 1 visible and avoids a spurious Load earlier banner when Turn 2 arrives before startTurn binds turnId", async () => {
    const turn1 = { id: "turn-1", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
    const turn2 = { id: "turn-2", status: "in_progress" as const, startedAt: 3_000 };

    let calls = 0;
    const readThread = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return makeWindowResponse({
          entries: [
            { type: "message", id: "u-1", role: "user", text: "First prompt", createdAt: 1_000, turn: turn1 },
            { type: "message", id: "a-1", role: "assistant", phase: "final", text: "First reply", createdAt: 2_000, turn: turn1 },
          ],
          membership: "m-1",
          hasPreviousPage: false,
        });
      }
      return makeWindowResponse({
        entries: [
          { type: "message", id: "u-2", role: "user", text: "Bro I have no idea.", createdAt: 3_000, turn: turn2 },
        ],
        membership: "m-2",
        hasPreviousPage: true,
        previousCursor: "pwf3:window:before-2",
        active: true,
      });
    });

    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };

    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: remoteCodexThread() }),
    );
    try {
      await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(["u-1", "a-1"]));
      expect(result.current.response?.replay.pagination.hasPreviousPage).toBe(false);

      // Optimistic message added, but SUB_RESET arrives BEFORE startTurn resolves with turnId.
      act(() => {
        result.current.addOptimisticUserMessage("Bro I have no idea.");
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: { instanceId: target.instanceId, epoch: "e1", threadId, navigationContinuous: true },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
      expect(result.current.entries.map((e) => e.id)).toEqual(["u-1", "a-1", "u-2"]);
      // All turns from the start of the thread are already visible; no Load earlier gap.
      expect(result.current.response?.replay.pagination.hasPreviousPage).toBe(false);
    } finally {
      unmount();
    }
  });

  it("keeps Load details expanded across subsequent SUB_RESET refreshes instead of re-collapsing to a deferred window", async () => {
    const turnN = { id: "turn-N", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
    const turnN1 = { id: "turn-N+1", status: "completed" as const, startedAt: 3_000, completedAt: 4_000 };

    const readThread = vi.fn(async (req: { display?: { deferActivityDetails?: boolean } }) => {
      if (req.display?.deferActivityDetails) {
        return makeWindowResponse({
          entries: [
            { type: "message", id: "u-N", role: "user", text: "Prompt", createdAt: 1_000, turn: turnN },
            { type: "message", id: "a-N", role: "assistant", phase: "final", text: "Reply", createdAt: 2_000, turn: turnN },
          ],
          membership: "m-deferred",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N",
          deferred: true,
        });
      }
      return makeFullResponse([
        { type: "message", id: "u-N", role: "user", text: "Prompt", createdAt: 1_000, turn: turnN },
        { type: "message", id: "a-N", role: "assistant", phase: "final", text: "Reply", createdAt: 2_000, turn: turnN },
        ...(readThread.mock.calls.length >= 3
          ? [
              { type: "message" as const, id: "u-N+1", role: "user" as const, text: "Follow up", createdAt: 3_000, turn: turnN1 },
              { type: "message" as const, id: "a-N+1", role: "assistant" as const, phase: "final" as const, text: "Done", createdAt: 4_000, turn: turnN1 },
            ]
          : []),
      ]);
    });

    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };

    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: remoteCodexThread() }),
    );
    try {
      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));
      expect(readThread.mock.calls[0]?.[0].display?.deferActivityDetails).toBe(true);
      expect(result.current.response?.replay.pagination.window?.deferred).toBe(true);

      await act(async () => {
        await result.current.loadDetails();
      });
      expect(readThread).toHaveBeenCalledTimes(2);
      expect(readThread.mock.calls[1]?.[0].display?.deferActivityDetails).toBeUndefined();
      expect(result.current.response?.replay.pagination.window).toBeUndefined();

      // Subsequent SUB_RESET must keep full details instead of downgrading back to deferActivityDetails: true.
      act(() => {
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/eventStream/changed",
            params: { instanceId: target.instanceId, epoch: "after-details", threadId, navigationContinuous: true },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(3));
      expect(readThread.mock.calls[2]?.[0].display?.deferActivityDetails).toBeUndefined();
      expect(result.current.response?.replay.pagination.window).toBeUndefined();
      expect(result.current.entries.map((e) => e.id)).toEqual(["u-N", "a-N", "u-N+1", "a-N+1"]);
    } finally {
      unmount();
    }
  });

  it("does not silently bridge an unproven gap when an unseen turn arrives after a peer reconnect", async () => {
    const turnN = { id: "turn-N", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
    const turnN2 = { id: "turn-N+2", status: "completed" as const, startedAt: 5_000, completedAt: 6_000 };

    let calls = 0;
    const readThread = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return makeWindowResponse({
          entries: [
            { type: "message", id: "u-N", role: "user", text: "Old", createdAt: 1_000, turn: turnN },
            { type: "message", id: "a-N", role: "assistant", phase: "final", text: "Old reply", createdAt: 2_000, turn: turnN },
          ],
          membership: "m-N",
          hasPreviousPage: true,
          previousCursor: "pwf3:window:before-N",
        });
      }
      return makeWindowResponse({
        entries: [
          { type: "message", id: "u-N+2", role: "user", text: "Missed N+1 in between", createdAt: 5_000, turn: turnN2 },
          { type: "message", id: "a-N+2", role: "assistant", phase: "final", text: "Latest", createdAt: 6_000, turn: turnN2 },
        ],
        membership: "m-N+2",
        hasPreviousPage: true,
        previousCursor: "pwf3:window:before-N+2",
      });
    });

    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = {
      readThread,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };

    const { result, unmount } = renderHook(() =>
      useThreadSessionState({ desktopApi, thread: remoteCodexThread() }),
    );
    try {
      await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(["u-N", "a-N"]));

      // Peer disconnects and reconnects; Turn N+1 happened while disconnected.
      act(() => {
        emit({
          backend: "codex",
          federationTarget: target,
          notification: {
            method: "federation/peerStatus/changed",
            params: { instanceId: target.instanceId, status: "connected" },
          },
        } as AgentEvent);
      });

      await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
      // Must NOT falsely glue Turn N directly onto Turn N+2 (which would silently hide Turn N+1).
      expect(result.current.entries.map((e) => e.id)).toEqual(["u-N+2", "a-N+2"]);
      expect(result.current.response?.replay.pagination.previousCursor).toBe("pwf3:window:before-N+2");
    } finally {
      unmount();
    }
  });
});
