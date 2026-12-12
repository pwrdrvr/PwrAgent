import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityDetail,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { resetStaleSleepStartWork, staleSleepStartWork } from "../stale-sleep-start-work";
import { resetTranscriptMergeWork, transcriptMergeWork } from "../transcript-merge-work";
import { useThreadSessionState } from "../useThreadSessionState";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetStaleSleepStartWork();
  resetTranscriptMergeWork();
});

// A Codex sleep start that arrives after its turn ended is settled by one
// keyed lookup (thread, turn, item), never a scan of the transcript. The
// rules, at n, 2n, and 4n earlier rows in the turn:
// - each sleep notification costs exactly one lookup;
// - a repeated sleep start after the turn ended merges nothing and leaves the
//   settled row as it was;
// - a sleep first seen after the turn ended shows as "Sleep cancelled";
// - a late start of any other item takes no lookup and keeps its own status,
//   since a background command can outlive its turn;
// - every per-event count is the same at n, 2n, and 4n.

const THREAD_ID = "thread-1";
const TURN_ID = "turn-1";
const STARTED_AT = 1_793_150_000_000;

type EventCost = { lookups: number; merges: number };

function findDetail(entries: AppServerThreadEntry[], id: string): AppServerThreadActivityDetail | undefined {
  for (const entry of entries) {
    if (entry.type !== "activity") continue;
    const detail = entry.details.find((candidate) => candidate.id === id);
    if (detail) return detail;
  }
  return undefined;
}

async function measureLateStarts(earlierRows: number) {
  let emit: (event: AgentEvent) => void = () => undefined;
  let readCount = 0;
  const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => {
    readCount += 1;
    if (readCount > 1) {
      return await new Promise<AppServerReadThreadResponse>(() => undefined);
    }
    return {
      backend: "codex",
      fetchedAt: STARTED_AT,
      threadId: THREAD_ID,
      threadStatus: "idle",
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    };
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread,
  };
  const thread: NavigationThreadSummary = {
    id: THREAD_ID,
    title: "Codex thread",
    titleSource: "explicit",
    summary: "",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: STARTED_AT,
  };
  const send = (method: string, params: Record<string, unknown>) =>
    act(() => {
      emit({ backend: "codex", notification: { method, params } } as AgentEvent);
    });
  const sendItem = (method: string, item: Record<string, unknown>) =>
    send(method, { threadId: THREAD_ID, turnId: TURN_ID, item });
  const measure = (deliver: () => void): EventCost => {
    const before = { lookups: staleSleepStartWork.lookups, merges: transcriptMergeWork.merges };
    deliver();
    return {
      lookups: staleSleepStartWork.lookups - before.lookups,
      merges: transcriptMergeWork.merges - before.merges,
    };
  };

  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  try {
    await waitFor(() => expect(result.current.response?.threadId).toBe(THREAD_ID));
    send("turn/started", {
      threadId: THREAD_ID,
      turn: { id: TURN_ID, status: "inProgress", startedAt: STARTED_AT },
    });
    for (let index = 0; index < earlierRows; index += 1) {
      sendItem("item/completed", {
        type: "commandExecution",
        id: `cmd-${index}`,
        command: "check",
        status: "completed",
      });
    }
    const sleep = { type: "sleep", id: "sleep-1", durationMs: 2_500 };
    sendItem("item/started", sleep);
    sendItem("item/completed", sleep);
    send("turn/completed", {
      threadId: THREAD_ID,
      turn: { id: TURN_ID, status: "completed", startedAt: STARTED_AT, completedAt: STARTED_AT + 5_000 },
    });
    const settled = findDetail(result.current.entries, "sleep-1");
    expect(settled).toMatchObject({ status: "completed", label: "Sleep ended · 2.5s requested" });

    const repeated = measure(() => sendItem("item/started", sleep));
    expect(findDetail(result.current.entries, "sleep-1")).toEqual(settled);

    const firstSeen = measure(() => sendItem("item/started", { type: "sleep", id: "sleep-2", durationMs: 60_000 }));
    expect(findDetail(result.current.entries, "sleep-2")).toMatchObject({
      status: "cancelled",
      label: "Sleep cancelled",
      sleep: { requestedDurationMs: 60_000 },
    });

    const background = measure(() => sendItem("item/started", {
      type: "commandExecution",
      id: "background-1",
      command: "tail -f build.log",
      status: "inProgress",
    }));
    expect(findDetail(result.current.entries, "background-1")?.status).toBe("in_progress");

    return { repeated, firstSeen, background };
  } finally {
    unmount();
  }
}

it("settles late sleep starts with one keyed lookup at n, 2n, and 4n earlier rows", async () => {
  const costs = [];
  for (const earlierRows of [16, 32, 64]) {
    const cost = await measureLateStarts(earlierRows);
    expect(cost.repeated, `repeated start at ${earlierRows} rows`).toEqual({ lookups: 1, merges: 0 });
    expect(cost.firstSeen.lookups, `first-seen start at ${earlierRows} rows`).toBe(1);
    expect(cost.background.lookups, `background start at ${earlierRows} rows`).toBe(0);
    costs.push(cost);
  }
  expect(costs[1]).toEqual(costs[0]);
  expect(costs[2]).toEqual(costs[0]);
});
