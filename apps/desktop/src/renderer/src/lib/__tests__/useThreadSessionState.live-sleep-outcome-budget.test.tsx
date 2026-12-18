import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildCodexSleepDetail } from "@pwragent/shared/codex-protocol-items";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { liveSleepOutcomeWork, resetLiveSleepOutcomeWork } from "../live-sleep-outcome-work";
import { useThreadSessionState } from "../useThreadSessionState";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetLiveSleepOutcomeWork();
});

// A history read carries the sleep outcome the renderer saw live onto its
// replayed sleep. The rules, hydrating a mixed history (messages, commands,
// and one replayed sleep per turn) of n, 2n, and 4n turns:
// - each hydration reads each row a bounded number of times, so the total
//   grows linearly: the step from 2n to 4n is twice the step from n to 2n;
// - the live outcome lands on its own turn's sleep, and every earlier turn's
//   sleep, which reuses the same item id, keeps its replayed label;
// - a read from a backend other than Codex is never scanned.

const THREAD_ID = "thread-1";
const STARTED_AT = 1_793_150_000_000;
const SLEEP_ITEM = { type: "sleep", id: "sleep-1", durationMs: 2_500 };

function turnMetadata(index: number): AppServerThreadTurnMetadata {
  return { id: `turn-${index}`, status: "completed", startedAt: STARTED_AT + index, completedAt: STARTED_AT + index };
}

// Each turn: a prompt, a command, and a sleep with the same item id.
function mixedHistory(turns: number): AppServerThreadEntry[] {
  const sleep = buildCodexSleepDetail(SLEEP_ITEM);
  return Array.from({ length: turns }, (_, index): AppServerThreadEntry[] => {
    const turn = turnMetadata(index);
    return [
      { type: "message", id: `user-${index}`, role: "user", text: "Check it", createdAt: STARTED_AT + index, turn },
      {
        type: "activity",
        id: `activity-cmd-${index}`,
        summary: "Ran check",
        status: "completed",
        details: [{ id: `cmd-${index}`, kind: "command", label: "Ran check", status: "completed" }],
        turn,
      },
      { type: "activity", id: `activity-sleep-${index}`, summary: sleep.label, status: "completed", details: [sleep], turn },
    ];
  }).flat();
}

function readResponse(backend: "codex" | "claude", entries: AppServerThreadEntry[]): AppServerReadThreadResponse {
  return {
    backend,
    fetchedAt: STARTED_AT,
    threadId: THREAD_ID,
    threadStatus: "idle",
    replay: { entries, messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
  };
}

function sleepLabels(entries: AppServerThreadEntry[]): string[] {
  return entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.filter((detail) => detail.sleep).map((detail) => detail.label)
    : []);
}

async function measureHydration(backend: "codex" | "claude", turns: number) {
  let emit: (event: AgentEvent) => void = () => undefined;
  let readCount = 0;
  const history = mixedHistory(turns);
  const readThread = vi.fn(async (): Promise<AppServerReadThreadResponse> => {
    readCount += 1;
    return readResponse(backend, readCount === 1 ? [] : history);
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
    title: "Thread",
    titleSource: "explicit",
    summary: "",
    source: backend,
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: STARTED_AT,
  };
  const lastTurn = turnMetadata(turns - 1);
  const send = (method: string, params: Record<string, unknown>) =>
    act(() => {
      emit({ backend, notification: { method, params } } as AgentEvent);
    });

  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  try {
    await waitFor(() => expect(result.current.response?.threadId).toBe(THREAD_ID));
    // The last turn's sleep is seen live: new input ends it early.
    send("turn/started", { threadId: THREAD_ID, turn: { ...lastTurn, status: "inProgress" } });
    send("item/started", { threadId: THREAD_ID, turnId: lastTurn.id, item: SLEEP_ITEM });
    send("item/completed", { threadId: THREAD_ID, turnId: lastTurn.id, item: SLEEP_ITEM });
    send("turn/completed", { threadId: THREAD_ID, turn: lastTurn });

    const reads = [];
    for (let hydration = 0; hydration < 2; hydration += 1) {
      const before = liveSleepOutcomeWork.rowReads;
      await act(async () => {
        await result.current.reload();
      });
      reads.push(liveSleepOutcomeWork.rowReads - before);
    }
    return { reads, labels: sleepLabels(result.current.entries) };
  } finally {
    unmount();
  }
}

it("carries a live sleep outcome onto mixed histories in linear reads at n, 2n, and 4n turns", async () => {
  const sizes = [8, 16, 32];
  const reads: number[][] = [];
  for (const turns of sizes) {
    const measured = await measureHydration("codex", turns);
    expect(measured.labels, `${turns} turns`).toEqual([
      ...Array.from({ length: turns - 1 }, () => "Sleep requested for 2.5s"),
      "Sleep ended · 2.5s requested",
    ]);
    reads.push(measured.reads);
  }
  for (const hydration of [0, 1]) {
    const [n, twoN, fourN] = reads.map((counts) => counts[hydration]!);
    expect(twoN - n, `hydration ${hydration}: ${reads.join(" | ")}`).toBeGreaterThan(0);
    expect(fourN - twoN, `hydration ${hydration}: ${reads.join(" | ")}`).toBe(2 * (twoN - n));
    // At most three passes over the history and the live rows.
    expect(fourN).toBeLessThanOrEqual(3 * 2 * 3 * sizes[2]!);
  }
});

it("never scans a read from a backend other than Codex", async () => {
  for (const turns of [8, 16, 32]) {
    const measured = await measureHydration("claude", turns);
    expect(measured.reads, `${turns} turns`).toEqual([0, 0]);
  }
});
