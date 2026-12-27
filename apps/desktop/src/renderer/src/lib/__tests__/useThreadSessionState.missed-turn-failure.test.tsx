import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadEntry, AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadTurnError, turnFailureEntry } from "@pwragent/shared/turn-error";
import type { DesktopApi } from "../desktop-api";
import { projectCompletedAssistantMessageEntry, useThreadSessionState } from "../useThreadSessionState";

const target = { scope: "remote" as const, instanceId: "owner-m4" };
const threadId = "588c8c10-0000-4000-8000-000000000001";
const reason = "The disk is full (ENOSPC).";

function rows(turn: AppServerThreadTurnMetadata, status: "in_progress" | "failed"): AppServerThreadEntry[] {
  return [
    { type: "message", id: "user:turn-1", role: "user", text: "Build it", createdAt: 1_000, turn },
    { type: "activity", id: "tool-1", summary: "Ran 1 command", createdAt: 2_000, status, turn,
      details: [{ id: "tool-1", kind: "command", label: "make", status }] },
  ];
}

// An owner whose disk filled up failed this turn while the viewer was
// disconnected. The next read is all the viewer ever learns about it.
it("leaves Thinking when a reconnect read shows a turn failure the viewer never received", async () => {
  const running = { id: "turn-1", status: "in_progress" as const, startedAt: 1_000 };
  const failed = { ...running, status: "failed" as const, completedAt: 3_000 };
  let ended = false;
  const readThread = vi.fn(async () => {
    const entries = ended
      ? [...rows(failed, "failed"), turnFailureEntry(threadTurnError("turn-1", { message: reason }, 3_000), failed)]
      : rows(running, "in_progress");
    return {
      backend: "claude" as const, threadId, fetchedAt: Date.now(), threadStatus: ended ? "idle" as const : "active" as const,
      replay: { entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
    };
  });
  let emit!: (event: AgentEvent) => void;
  const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
  const thread: NavigationThreadSummary = {
    id: threadId, title: "Contrived build", titleSource: "explicit", source: "claude", linkedDirectories: [],
    inbox: { inInbox: false }, updatedAt: 1_000, threadStatus: "active",
    federation: {
      ref: { backend: "claude", target, threadId }, instanceLabel: "Owner",
      capabilities: ["thread_detail", "event_subscriptions"],
    },
  };
  const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(result.current.activeTurnId).toBe("turn-1"));
  expect(result.current.threadBusy).toBe(true);

  ended = true;
  act(() => emit({ backend: "claude", federationTarget: target, notification: {
    method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "reconnected" },
  } } as AgentEvent));

  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.activeTurnId).toBeUndefined());
  expect(result.current.threadBusy).toBe(false);
  expect(result.current.entries.find((entry) => entry.id === "turn-failed:turn-1")).toMatchObject({
    summary: "Turn failed", details: [{ label: reason }],
  });
});

// If a remote PWF3 stream resets around turn completion and the hydrated read
// omits threadStatus (e.g. an older peer), the completed active turn in the
// returned entries must still clear Thinking so the remote viewer does not
// stay stuck busy while displaying the finished answer.
it("clears Thinking when a recovery read returns the active turn completed even without threadStatus", async () => {
  const running = { id: "turn-2", status: "in_progress" as const, startedAt: 1_000 };
  const completed = { ...running, status: "completed" as const, completedAt: 3_000 };
  let finished = false;
  const readThread = vi.fn(async () => {
    const entries: AppServerThreadEntry[] = finished
      ? [
          { type: "message", id: "user:turn-2", role: "user", text: "Check CI", createdAt: 1_000, turn: completed },
          { type: "message", id: "msg:turn-2", role: "assistant", text: "All done.", createdAt: 3_000, turn: completed },
        ]
      : [
          { type: "message", id: "user:turn-2", role: "user", text: "Check CI", createdAt: 1_000, turn: running },
        ];
    return {
      backend: "claude" as const, threadId, fetchedAt: Date.now(),
      replay: { entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
    };
  });
  let emit!: (event: AgentEvent) => void;
  const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
  const thread: NavigationThreadSummary = {
    id: threadId, title: "PWF3 verification", titleSource: "explicit", source: "claude", linkedDirectories: [],
    inbox: { inInbox: false }, updatedAt: 1_000, threadStatus: "active",
    federation: {
      ref: { backend: "claude", target, threadId }, instanceLabel: "M4 Mini",
      capabilities: ["thread_detail", "event_subscriptions"],
    },
  };
  const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));

  act(() => {
    emit({
      backend: "claude", federationTarget: target,
      notification: { method: "turn/started", params: { threadId, turn: { id: "turn-2", status: "inProgress" } } },
    } as AgentEvent);
    emit({
      backend: "claude", federationTarget: target,
      notification: { method: "item/agentMessage/delta", params: { threadId, turnId: "turn-2", itemId: "msg:turn-2", delta: "All done." } },
    } as AgentEvent);
  });
  expect(result.current.activeTurnId).toBe("turn-2");
  expect(result.current.threadBusy).toBe(true);

  finished = true;
  act(() => emit({ backend: "claude", federationTarget: target, notification: {
    method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "rotated" },
  } } as AgentEvent));

  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.activeTurnId).toBeUndefined());
  expect(result.current.threadBusy).toBe(false);
  expect(result.current.thinkingThreadKeys[`remote:${target.instanceId}:claude:${threadId}`]).toBeUndefined();
});

// Turn 1 finished in owner history, then Turn 2 starts via live turn/started
// before Turn 2 writes its first entry to owner history. A lagging idle read
// that still only sees completed Turn 1 must not clear the freshly confirmed
// Turn 2 during the own-update grace window.
it("keeps a freshly confirmed turn active when a lagging idle read still returns only the prior completed turn", async () => {
  const completedTurn1 = { id: "turn-1", status: "completed" as const, startedAt: 1_000, completedAt: 2_000 };
  const readThread = vi.fn(async () => ({
    backend: "claude" as const,
    threadId,
    fetchedAt: Date.now(),
    threadStatus: "idle" as const,
    replay: {
      entries: [
        { type: "message" as const, id: "user:turn-1", role: "user" as const, text: "First", createdAt: 1_000, turn: completedTurn1 },
        { type: "message" as const, id: "msg:turn-1", role: "assistant" as const, text: "First answer", createdAt: 2_000, turn: completedTurn1 },
      ],
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  }));
  let emit!: (event: AgentEvent) => void;
  const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
  const thread: NavigationThreadSummary = {
    id: threadId, title: "Lagging Turn 2", titleSource: "explicit", source: "claude", linkedDirectories: [],
    inbox: { inInbox: false }, updatedAt: 2_000, threadStatus: "idle",
    federation: {
      ref: { backend: "claude", target, threadId }, instanceLabel: "M4 Mini",
      capabilities: ["thread_detail", "event_subscriptions"],
    },
  };
  const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));

  act(() => {
    emit({
      backend: "claude",
      federationTarget: target,
      notification: { method: "turn/started", params: { threadId, turn: { id: "turn-2", status: "inProgress" } } },
    } as AgentEvent);
  });
  expect(result.current.activeTurnId).toBe("turn-2");
  expect(result.current.threadBusy).toBe(true);

  // Trigger a lagging non-recovery reload while Turn 2 has not landed in history yet.
  await act(async () => {
    await result.current.reload();
  });

  expect(readThread).toHaveBeenCalledTimes(2);
  expect(result.current.activeTurnId).toBe("turn-2");
  expect(result.current.threadBusy).toBe(true);
});

// If the wall clock jumps backward (NTP/sleep adjustment) behind lastTouchedAt,
// the own-update grace window must not stretch indefinitely and pin stale Thinking.
it("does not extend the own-update grace window indefinitely after a backward clock jump", async () => {
  let now = 100_000;
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const runningTurn1 = { id: "turn-1", status: "in_progress" as const, startedAt: 99_000 };
    let idle = false;
    const readThread = vi.fn(async () => ({
      backend: "claude" as const,
      threadId,
      fetchedAt: now,
      threadStatus: idle ? ("idle" as const) : ("active" as const),
      replay: {
        entries: idle
          ? []
          : [{ type: "message" as const, id: "user:turn-1", role: "user" as const, text: "Run", createdAt: 99_000, turn: runningTurn1 }],
        messages: [],
        pagination: { supportsPagination: true, hasPreviousPage: false },
      },
    }));
    let emit!: (event: AgentEvent) => void;
    const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
    const thread: NavigationThreadSummary = {
      id: threadId, title: "Clock jump", titleSource: "explicit", source: "claude", linkedDirectories: [],
      inbox: { inInbox: false }, updatedAt: 99_000, threadStatus: "active",
    };
    const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
    await waitFor(() => expect(result.current.activeTurnId).toBe("turn-1"));

    act(() => {
      emit({
        backend: "claude",
        notification: { method: "turn/started", params: { threadId, turn: { id: "turn-1", status: "inProgress" } } },
      } as AgentEvent);
    });
    // Jump clock backward by 60 seconds behind lastTouchedAt.
    now -= 60_000;
    idle = true;
    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.activeTurnId).toBeUndefined();
    expect(result.current.threadBusy).toBe(false);
  } finally {
    dateNowSpy.mockRestore();
  }
});

// Claude emits startedAtMs on item/completed agentMessage items so the renderer
// preserves the backend's original creation timestamp instead of replacing it
// with Date.now() when the final frame lands.
it("preserves Claude item/completed startedAtMs through projectCompletedAssistantMessageEntry", () => {
  const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(900_000);
  try {
    const projected = projectCompletedAssistantMessageEntry({
      itemParams: {
        threadId,
        turnId: "turn-1",
        item: {
          id: "msg_timed",
          type: "agentMessage",
          text: "Hello world",
          startedAtMs: 123_456,
        },
      },
      turn: { id: "turn-1", status: "in_progress" },
    });
    expect(projected).toMatchObject({
      id: "msg_timed",
      type: "message",
      role: "assistant",
      text: "Hello world",
      startedAtMs: 123_456,
      createdAt: 123_456,
    });
  } finally {
    dateNowSpy.mockRestore();
  }
});

// Thread-scoped PWF3 SUB_RESET notifications must recover only the affected
// thread instead of forcing unrelated threads on the same peer to rehydrate.
it("does not rehydrate the selected remote thread when a thread-scoped eventStream/changed targets a different thread", async () => {
  const readThread = vi.fn(async () => ({
    backend: "claude" as const,
    threadId,
    fetchedAt: Date.now(),
    threadStatus: "idle" as const,
    replay: {
      entries: [],
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  }));
  let emit!: (event: AgentEvent) => void;
  const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { emit = listener; return () => undefined; } };
  const thread: NavigationThreadSummary = {
    id: threadId, title: "Thread A", titleSource: "explicit", source: "claude", linkedDirectories: [],
    inbox: { inInbox: false }, updatedAt: 1_000, threadStatus: "idle",
    federation: {
      ref: { backend: "claude", target, threadId }, instanceLabel: "M4 Mini",
      capabilities: ["thread_detail", "event_subscriptions"],
    },
  };
  renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));

  // Reset targeting a different thread on the same peer must NOT trigger a read.
  act(() => emit({
    backend: "claude",
    federationTarget: target,
    notification: {
      method: "federation/eventStream/changed",
      params: {
        instanceId: target.instanceId,
        epoch: "other-thread-reset",
        threadId: "other-thread-id",
        navigationContinuous: true,
        fullNavigationContinuous: true,
      },
    },
  } as AgentEvent));
  await act(async () => {});
  expect(readThread).toHaveBeenCalledTimes(1);

  // Reset targeting this thread MUST trigger a recovery read.
  act(() => emit({
    backend: "claude",
    federationTarget: target,
    notification: {
      method: "federation/eventStream/changed",
      params: {
        instanceId: target.instanceId,
        epoch: "this-thread-reset",
        threadId,
        navigationContinuous: true,
        fullNavigationContinuous: true,
      },
    },
  } as AgentEvent));
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(2));
});
