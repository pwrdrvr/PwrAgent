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

async function openCommands(initial: AppServerThreadActivityEntry) {
  let snapshot = initial;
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
        entries: [snapshot],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
  };
  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await act(async () => {});
  return {
    commands: () => result.current.entries.flatMap((entry) => entry.type === "activity"
      ? entry.details.map((detail) => ({
          id: detail.id,
          status: detail.status ?? entry.status,
          command: detail.command?.displayCommand,
          output: detail.command?.output,
        }))
      : []),
    complete: (item: typeof command & { status: string }) => act(() => send({
      backend: thread.source,
      notification: { method: "item/completed", params: { ...params, item } },
    })),
    reload: async (next: AppServerThreadActivityEntry) => {
      snapshot = next;
      await act(async () => { await result.current.reload(); });
    },
    unmount,
  };
}

// On reopen, ACP can report a running command with status on the activity
// row only. The live terminal event must update that row in place.
it.each(["completed", "failed", "cancelled"] as const)("reconciles a %s Antigravity command after reopening", async (status) => {
  const view = await openCommands(runningCommand);
  try {
    expect(view.commands().map((row) => row.status)).toEqual(["in_progress"]);
    view.complete({ ...command, status });
    expect(view.commands().map((row) => row.status)).toEqual([status]);
  } finally {
    view.unmount();
  }
});

it("shows the same complete command output after a late read and a fresh open", async () => {
  const detail = runningCommand.details[0]!;
  const initial = {
    ...runningCommand,
    details: [{ ...detail, command: { ...detail.command!, output: "starting" } }],
  };
  const settled: AppServerThreadActivityEntry = {
    ...initial,
    status: "completed",
    details: [{ ...detail, command: { ...detail.command!, output: "starting\nfinished" } }],
  };
  const view = await openCommands(initial);
  const fresh = await openCommands(settled);
  try {
    view.complete({ ...command, status: "completed" });
    expect(view.commands()).toMatchObject([{ id: command.id, status: "completed", output: "starting" }]);
    await view.reload(settled);
    expect(view.commands()).toEqual(fresh.commands());
    expect(fresh.commands()).toMatchObject([{ id: command.id, status: "completed", output: "starting\nfinished" }]);
  } finally {
    fresh.unmount();
    view.unmount();
  }
});

it("keeps a suffixed Antigravity command separate from a live command with its prefix", async () => {
  const suffixedId = `${command.id}-1`;
  const view = await openCommands({
    ...runningCommand,
    id: suffixedId,
    details: [{ ...runningCommand.details[0]!, id: suffixedId }],
  });
  try {
    view.complete({ ...command, command: "check-progress", status: "completed" });
    expect(view.commands()).toMatchObject([
      { id: suffixedId, status: "in_progress", command: command.command },
      { id: command.id, status: "completed", command: "check-progress" },
    ]);
  } finally {
    view.unmount();
  }
});
