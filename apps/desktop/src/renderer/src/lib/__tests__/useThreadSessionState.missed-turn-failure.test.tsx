import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadEntry, AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadTurnError, turnFailureEntry } from "@pwragent/shared/turn-error";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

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
