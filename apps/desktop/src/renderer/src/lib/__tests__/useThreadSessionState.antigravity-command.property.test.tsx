import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

const thread: NavigationThreadSummary = {
  id: "antigravity-command",
  source: "acp:antigravity",
  title: "Command in progress",
  titleSource: "explicit",
  inbox: { inInbox: false },
  linkedDirectories: [],
};

const turnId = "pending:antigravity-command:1000";
const turn = { id: turnId, status: "in_progress", startedAt: 1_000 } as const;
const params = { threadId: thread.id, turnId };
const command = {
  id: "benchmark",
  type: "commandExecution",
  command: "run-benchmark",
  toolName: "execute",
  commandSource: "shell",
};
const runningCommand: AppServerThreadActivityEntry = {
  id: command.id,
  type: "activity",
  summary: "Run benchmark",
  status: "in_progress",
  turn,
  details: [{
    id: command.id,
    kind: "command",
    label: "Run benchmark",
    command: { displayCommand: command.command, rawCommand: command.command },
  }],
};

// On reopen, ACP can report a running command with status on the activity
// row only. The live terminal event must update that row in place.
it.each(["completed", "failed", "cancelled"] as const)("reconciles a %s Antigravity command after reopening", async (status) => {
  let send: (event: AgentEvent) => void = () => { throw new Error("Missing subscription"); };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      send = listener;
      return () => undefined;
    },
    readThread: async () => ({
      backend: thread.source,
      threadId: thread.id,
      threadStatus: "active",
      fetchedAt: Date.now(),
      replay: {
        entries: [runningCommand],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
  };
  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  const commandStatuses = () => result.current.entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.filter((detail) => detail.id === command.id).map((detail) => detail.status ?? entry.status)
    : []);
  try {
    await act(async () => {});
    expect(commandStatuses()).toEqual(["in_progress"]);

    act(() => send({
      backend: thread.source,
      notification: { method: "item/completed", params: { ...params, item: { ...command, status } } },
    }));
    expect(commandStatuses()).toEqual([status]);
  } finally {
    unmount();
  }
});
