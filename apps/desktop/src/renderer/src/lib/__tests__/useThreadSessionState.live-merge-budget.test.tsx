import { act, renderHook } from "@testing-library/react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { resetTranscriptMergeWork, transcriptMergeWork } from "../transcript-merge-work";
import { useThreadSessionState } from "../useThreadSessionState";

// An open thread re-merges its live rows into the last read on every settled
// update. A long Antigravity turn therefore costs merge work in proportion to
// its live rows on each update, the same order as rendering those rows. The
// rule: one update merges its live rows at most twice, once for the
// transcript and at most once more to check that the last live tool row is
// still open. The replay width does not change that work. These counts are a
// pure function of the code path.

const backend = "acp:antigravity";
const turn = { id: "turn-1", status: "in_progress", startedAt: 1_000 } as const;
const commandText = "check-progress";

afterEach(() => {
  resetTranscriptMergeWork();
});

function completedCommand(id: string): AppServerThreadActivityEntry {
  return {
    type: "activity", id, turn, summary: commandText, status: "completed",
    details: [{
      id, label: commandText, kind: "command", status: "completed",
      command: { displayCommand: commandText, rawCommand: commandText },
    }],
  };
}

function commandIds(entries: AppServerThreadEntry[]): string[] {
  return entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.map((detail) => detail.id)
    : []);
}

type Scenario = {
  commands: number;
  replayWidth: number;
  /** Commands between reasoning items, which end a live tool bucket. */
  bucket: number;
  /** Read the same snapshot again after this many commands. */
  reloadAfter?: number;
};

async function measureLiveBurst({ commands, replayWidth, bucket, reloadAfter }: Scenario) {
  const thread: NavigationThreadSummary = {
    id: `live-merge-budget-${commands}-${replayWidth}-${bucket}-${reloadAfter ?? "none"}`,
    title: "Benchmark commands",
    titleSource: "explicit",
    source: backend,
    inbox: { inInbox: false },
    linkedDirectories: [],
  };
  const replayIds = Array.from({ length: replayWidth }, (_, index) => `earlier-${index}`);
  const snapshot = replayIds.map(completedCommand);
  let emit: (event: AgentEvent) => void = () => { throw new Error("Missing subscription"); };
  const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
    backend,
    threadId: thread.id,
    threadStatus: "active",
    fetchedAt: 2_000,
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
  const sendItem = (item: { id: string; type: string } & Record<string, unknown>) => emit({
    backend,
    notification: {
      method: "item/completed",
      params: { threadId: thread.id, turnId: turn.id, item },
    },
  });

  const updates: Array<{ merges: number; liveRowVisits: number; liveRows: number }> = [];
  const settle = (send: () => void) => {
    const before = { ...transcriptMergeWork };
    act(send);
    updates.push({
      merges: transcriptMergeWork.merges - before.merges,
      liveRowVisits: transcriptMergeWork.liveRowVisits - before.liveRowVisits,
      liveRows: view.result.current.entries.length - replayWidth,
    });
  };

  resetTranscriptMergeWork();
  const liveIds: string[] = [];
  for (let index = 0; index < commands; index += 1) {
    if (index === reloadAfter) {
      await act(async () => { await view.result.current.reload(); });
      expect(view.result.current.activeTurnId).toBe(turn.id);
    }
    const id = `live-${index}`;
    liveIds.push(id);
    settle(() => sendItem({
      id, type: "commandExecution", status: "completed", command: commandText, commandSource: "shell",
    }));
    if (index % bucket === bucket - 1) {
      settle(() => sendItem({ id: `reasoning-${index}`, type: "reasoning", summary: ["Checking results"] }));
    }
  }
  const entries = view.result.current.entries;
  view.unmount();
  return { entries, liveIds, replayIds, updates, total: { ...transcriptMergeWork } };
}

function expectBoundedUpdates(result: Awaited<ReturnType<typeof measureLiveBurst>>) {
  expect(commandIds(result.entries)).toEqual([...result.replayIds, ...result.liveIds]);
  for (const [index, update] of result.updates.entries()) {
    expect(update.merges, `merges in update ${index}`).toBeLessThanOrEqual(2);
    expect(update.liveRowVisits, `live rows visited in update ${index}`)
      .toBeLessThanOrEqual(2 * update.liveRows);
  }
}

it.each([32, 64, 128])(
  "merges each of %i live command completions in work bounded by its live rows",
  async (commands) => {
    const result = await measureLiveBurst({ commands, replayWidth: 1, bucket: 2 });
    expectBoundedUpdates(result);
    // Every live row is visited once per merge, so the turn's total is the
    // sum of its live rows over its updates: quadratic in the turn length,
    // the same order as rendering it, and no more.
    const liveRowsOverUpdates = result.updates.reduce((sum, update) => sum + update.liveRows, 0);
    expect(result.total.liveRowVisits).toBeLessThanOrEqual(2 * liveRowsOverUpdates);
  },
);

it.each([1, 2, 4])("keeps merge work independent of replay width with %i commands per live bucket", async (bucket) => {
  const results = [];
  for (const replayWidth of [1, 16, 64]) {
    const result = await measureLiveBurst({ commands: 32, replayWidth, bucket });
    expectBoundedUpdates(result);
    results.push(result.total);
  }
  expect(results[1]).toEqual(results[0]);
  expect(results[2]).toEqual(results[0]);
});

it("keeps the bound and the live order across a mid-turn read of the same snapshot", async () => {
  const result = await measureLiveBurst({ commands: 32, replayWidth: 4, bucket: 2, reloadAfter: 16 });
  expectBoundedUpdates(result);
});
