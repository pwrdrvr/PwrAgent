import { act, renderHook } from "@testing-library/react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { expect, it, vi } from "vitest";
import { buildTranscriptRenderItems } from "../../features/thread-detail/transcript-render-items";
import * as activityDetailMatch from "../activity-detail-match";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

const backend = "acp:antigravity";
const thread: NavigationThreadSummary = {
  id: "antigravity-command-identity",
  title: "Benchmark commands",
  titleSource: "explicit",
  source: backend,
  inbox: { inInbox: false },
  linkedDirectories: [],
};
const turn = { id: "turn-1", status: "in_progress", startedAt: 1_000 } as const;
const progress = { id: "benchmark", text: "check-progress" };

function completedCommand(
  { id, text }: typeof progress,
  output?: string,
): AppServerThreadActivityEntry {
  return {
    type: "activity",
    id,
    turn,
    summary: text,
    status: "completed",
    details: [{
      id,
      label: text,
      kind: "command",
      status: "completed",
      command: { displayCommand: text, rawCommand: text, output },
    }],
  };
}

function readCommands(entries: AppServerThreadEntry[]) {
  return entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.map(({ id, command }) => ({
        id,
        text: command?.displayCommand,
        ...(command?.output !== undefined ? { output: command.output } : {}),
      }))
    : []);
}

async function openActiveTurn(initial: AppServerThreadActivityEntry[]) {
  let snapshot = initial;
  let threadStatus: "active" | "idle" = "active";
  let fetchedAt = 2_000;
  let emit: (event: AgentEvent) => void = () => { throw new Error("Missing subscription"); };
  const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
    backend,
    threadId: thread.id,
    threadStatus,
    fetchedAt: fetchedAt++,
    replay: {
      entries: snapshot,
      messages: [],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  }));
  const desktopApi: DesktopApi = {
    readThread,
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
  };
  const view = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await act(async () => {});
  expect(view.result.current.activeTurnId).toBe(turn.id);
  const notify = (notification: AgentEvent["notification"]) => emit({ backend, notification });
  const sendItem = (item: { id: string; type: string } & Record<string, unknown>) => notify({
    method: "item/completed",
    params: { threadId: thread.id, turnId: turn.id, item },
  });
  const renderedEntries = () => buildTranscriptRenderItems({
    entries: view.result.current.entries,
    activeTurnId: turn.id,
    backend,
  }).flatMap((item) => item.type === "entry" ? [item.entry]
    : item.type === "workPhaseGroup" ? item.entries : []);
  const renderedCommandDetails = (id: string) => renderedEntries().flatMap((entry) =>
    entry.type === "activity" ? entry.details.filter((detail) => detail.id === id) : []);
  return {
    commands: () => readCommands(view.result.current.entries),
    renderedCommands: () => readCommands(renderedEntries()),
    renderedCommandDetails,
    renderedCommandStatus: (id: string) => renderedCommandDetails(id).map((detail) => detail.status),
    start: ({ id, text, output, startedAtMs }: typeof progress & { output?: string; startedAtMs?: number }) => notify({
      method: "item/started",
      params: { threadId: thread.id, turnId: turn.id, item: {
        id, type: "commandExecution", status: "in_progress", command: text, commandSource: "shell",
        ...(output !== undefined ? { data: { output } } : {}),
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      } },
    }),
    complete: ({ id, text, output }: typeof progress & { output?: string }) => sendItem({
      id, type: "commandExecution", status: "completed", command: text, commandSource: "shell",
      ...(output !== undefined ? { data: { output } } : {}),
    }),
    finishTurn: () => notify({
      method: "turn/completed",
      params: {
        threadId: thread.id,
        turnId: turn.id,
        turn: { ...turn, status: "completed", output: [{ type: "text", text: "Benchmark checked." }] },
      },
    }),
    separateCommands: (id: string) => sendItem({ id, type: "reasoning", summary: ["Checking results"] }),
    reload: async (entries: AppServerThreadActivityEntry[], status: "active" | "idle" = "active") => {
      snapshot = entries;
      threadStatus = status;
      const priorReads = readThread.mock.calls.length;
      await act(async () => { await view.result.current.reload(); });
      expect(readThread).toHaveBeenCalledTimes(priorReads + 1);
      expect(view.result.current.activeTurnId).toBe(status === "active" ? turn.id : undefined);
    },
    unmount: view.unmount,
  };
}

// Active Antigravity reads acknowledge a command by its own ID. A distinct
// completed call can share a numeric suffix or the same command text.
it("keeps a live Antigravity completion beside a completed command with a suffixed ID", async () => {
  const earlier = { id: "benchmark-1", text: "run-benchmark" };
  const view = await openActiveTurn([completedCommand(earlier)]);
  try {
    expect(view.commands()).toEqual([earlier]);
    act(() => view.complete(progress));
    expect(view.commands()).toEqual([earlier, progress]);
    expect(view.renderedCommands()).toEqual([earlier, progress]);
  } finally {
    view.unmount();
  }
});

it("keeps a repeated Antigravity command through a lagging read until its ID is replayed", async () => {
  const earlier = { id: "earlier-benchmark", text: progress.text };
  const view = await openActiveTurn([completedCommand(earlier)]);
  try {
    act(() => view.complete(progress));
    expect(view.commands()).toEqual([earlier, progress]);

    await view.reload([completedCommand(earlier)]);
    expect(view.commands()).toEqual([earlier, progress]);

    const output = "Acknowledged by the owner";
    const acknowledged = completedCommand(progress, output);
    // ACP can put completion on the row while the detail carries only the command.
    acknowledged.details[0]!.status = undefined;
    await view.reload([completedCommand(earlier), acknowledged]);
    expect(view.commands()).toEqual([earlier, { ...progress, output }]);
  } finally {
    view.unmount();
  }
});

it("keeps live Antigravity command output when a row-only running snapshot settles", async () => {
  const running = completedCommand(progress, "starting");
  running.status = "in_progress";
  running.details[0]!.status = undefined;
  const view = await openActiveTurn([running]);
  try {
    await view.reload([{ ...running, details: [...running.details] }]);
    const completed = { ...progress, output: "starting\nfinished" };

    act(() => view.complete(completed));
    expect(view.commands()).toEqual([completed]);

    // The last read only saw a running command. The live completion owns its
    // terminal output when the turn ends before another read acknowledges it.
    act(() => view.finishTurn());
    expect(view.commands()).toEqual([completed]);
  } finally {
    view.unmount();
  }
});

it.each(["", ":detail"])("deduplicates a live terminal after replay with detail suffix %j", async (suffix) => {
  const terminal = { id: `acp-terminal:${thread.id}:term-1`, text: "pnpm test" };
  const replayed = completedCommand(terminal, "all green");
  replayed.details[0]!.id += suffix;
  const view = await openActiveTurn([completedCommand(progress)]);
  try {
    act(() => view.complete(terminal));
    expect(view.commands()).toEqual([progress, terminal]);

    await view.reload([completedCommand(progress), replayed]);
    expect(view.commands()).toEqual([progress, { ...terminal, output: "all green" }]);
    expect(view.renderedCommands()).toEqual(view.commands());
  } finally {
    view.unmount();
  }
});

it("keeps replayed completion status beside a running live command in the same group", async () => {
  const earlier = { id: "earlier-benchmark", text: progress.text };
  const running = { id: `acp-terminal:${thread.id}:term-1`, text: progress.text };
  const view = await openActiveTurn([completedCommand(earlier)]);
  try {
    act(() => view.start(running));
    act(() => view.start(progress));
    act(() => view.complete(progress));
    const acknowledged = completedCommand(progress);
    acknowledged.details[0]!.status = undefined;
    await view.reload([completedCommand(earlier), acknowledged]);
    expect(view.renderedCommandStatus(running.id)).toEqual(["in_progress"]);
    expect(view.renderedCommandStatus(progress.id)).toEqual(["completed"]);
  } finally {
    view.unmount();
  }
});

it("keeps a live completion through a settled read that acknowledges only an earlier command", async () => {
  const earlier = { id: "benchmark-1", text: progress.text };
  const completed = { ...progress, output: "Benchmark checked." };
  const settledTurn = { ...turn, status: "completed", completedAt: 3_000 } as const;
  const earlierRow = { ...completedCommand(earlier), turn: settledTurn };
  const view = await openActiveTurn([completedCommand(earlier)]);
  try {
    act(() => view.complete(completed));
    act(() => view.finishTurn());
    await view.reload([earlierRow], "idle");
    expect(view.commands()).toEqual([earlier, completed]);

    const acknowledged = { ...completedCommand(completed, completed.output), turn: settledTurn };
    await view.reload([earlierRow, acknowledged], "idle");
    expect(view.commands()).toEqual([earlier, completed]);
  } finally {
    view.unmount();
  }
});

it("does not compare repeated command text across replay rows on a lagging read", async () => {
  const size = 4;
  const earlier = Array.from({ length: size }, (_, index) => ({
    id: `earlier-${index}`, text: progress.text,
  }));
  // Each live bucket starts with a repeated command and ends with a different
  // one. Comparing by text would try every earlier row for each live bucket.
  const later = Array.from({ length: size }, (_, index) => ({
    id: `later-${index}`, text: index % 2 === 0 ? progress.text : "record-progress",
  }));
  const view = await openActiveTurn(earlier.map((command) => completedCommand(command)));
  const candidateMatches = vi.spyOn(activityDetailMatch, "activityDetailsMatch");
  try {
    act(() => {
      for (const [index, command] of later.entries()) {
        view.complete(command);
        if (index % 2 === 1) view.separateCommands(`reasoning-${index}`);
      }
    });
    expect(view.commands()).toEqual([...earlier, ...later]);
    candidateMatches.mockClear();
    await view.reload(earlier.map((command) => completedCommand(command)));
    expect(view.commands()).toEqual([...earlier, ...later]);
    expect(candidateMatches.mock.calls.length).toBe(0);
  } finally {
    candidateMatches.mockRestore();
    view.unmount();
  }
});

it.each(["in_progress", "completed"] as const)(
  "projects a %s live command in its own replay row when a read splits the live bucket",
  async (status) => {
    const earlier = { id: "earlier-command", text: "initialize" };
    const second = { id: "independent-tool", text: "save-progress" };
    const running = (command: typeof progress): AppServerThreadActivityEntry => {
      const row = completedCommand(command);
      return {
        ...row,
        status: "in_progress",
        details: [{ ...row.details[0]!, status: "in_progress" }],
      };
    };
    const view = await openActiveTurn([completedCommand(earlier)]);
    try {
      act(() => view.start(progress));
      act(() => view.start(second));
      await view.reload([completedCommand(earlier), running(second)]);
      expect(view.renderedCommands()).toHaveLength(3);

      const expectedSecond = status === "completed" ? { ...second, output: "saved" } : second;
      if (status === "completed") act(() => view.complete(expectedSecond));
      await view.reload([completedCommand(earlier), running(second), running(progress)]);
      const expected = [earlier, expectedSecond, progress];
      expect(view.commands()).toEqual(expected);
      expect(view.renderedCommands()).toEqual(expected);
      expect(view.renderedCommandStatus(second.id)).toEqual([status]);
      expect(view.renderedCommandStatus(progress.id)).toEqual(["in_progress"]);
    } finally {
      view.unmount();
    }
  },
);

it("keeps live output and timing when the matching replay command is still running", async () => {
  const earlier = { id: "earlier-command", text: "initialize" };
  const live = { ...progress, output: "Checking the benchmark" };
  const view = await openActiveTurn([completedCommand(earlier)]);
  try {
    act(() => view.start({ ...live, startedAtMs: 1_500 }));
    const running = completedCommand(progress);
    running.status = "in_progress";
    running.details[0]!.status = "in_progress";
    await view.reload([completedCommand(earlier), running]);
    expect(view.commands()).toEqual([earlier, live]);
    expect(view.renderedCommandDetails(progress.id)).toEqual([
      expect.objectContaining({ status: "in_progress", startedAtMs: 1_500 }),
    ]);
  } finally {
    view.unmount();
  }
});

it("bounds repeated detail-ID resolution across a live command burst", async () => {
  const count = 32;
  const earlier = { id: "earlier-command", text: "check-progress" };
  const commands = Array.from({ length: count }, (_, index) => ({
    id: `live-${index}`, text: progress.text,
  }));
  const view = await openActiveTurn([completedCommand(earlier)]);
  const resolveId = vi.spyOn(activityDetailMatch, "firstReplayDetailId");
  try {
    for (const [index, command] of commands.entries()) {
      act(() => view.complete(command));
      if (index % 2 === 1) act(() => view.separateCommands(`reasoning-${index}`));
    }
    expect(view.commands()).toEqual([earlier, ...commands]);
    expect(resolveId.mock.calls.length).toBeLessThanOrEqual(4 * count);
  } finally {
    resolveId.mockRestore();
    view.unmount();
  }
});
