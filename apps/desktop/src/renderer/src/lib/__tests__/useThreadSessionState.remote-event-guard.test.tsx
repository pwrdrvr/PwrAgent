import { act, renderHook } from "@testing-library/react";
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
    replay: { entries: messages, messages, pagination: { supportsPagination: false, hasPreviousPage: false } },
  };
}

it("ignores a peer's live events for a remote thread this window neither opened nor retains", async () => {
  // Owners send transcript events only to subscribers of that thread, but
  // another window on this machine may still subscribe to one this window
  // dropped, and navigation markers reach every viewer. Such an event must
  // not give this window a session for the thread at all.
  const target = { scope: "remote" as const, instanceId: "owner" };
  const remote = (id: string): NavigationThreadSummary => ({
    ...thread(id),
    federation: { instanceLabel: "Owner", ref: { backend: "claude", threadId: id, target }, capabilities: ["thread_detail", "event_subscriptions"] },
  });
  let emit: (event: AgentEvent) => void = () => undefined;
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: async ({ threadId }) => readResponse(threadId),
  };
  const view = renderHook(() => useThreadSessionState({
    desktopApi, thread: thread("open"), retainedRemoteThreads: [remote("retained")],
  }));
  try {
    await act(async () => {});
    for (const threadId of ["retained", "unheld"]) {
      act(() => emit({ backend: "claude", federationTarget: target, notification: {
        method: "turn/started", params: { threadId, turn: { id: `turn-${threadId}`, status: "in_progress" } },
      } as AgentEvent["notification"] }));
    }
    const thinking = Object.keys(view.result.current.thinkingThreadKeys);
    expect({
      retained: thinking.some((key) => key.includes("retained")),
      unheld: thinking.some((key) => key.includes("unheld")),
    }).toEqual({ retained: true, unheld: false });
  } finally {
    view.unmount();
  }
});
