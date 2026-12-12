import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildCodexSleepDetail } from "@pwragent/shared/codex-protocol-items";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { MAX_OBSERVED_SLEEP_ITEMS, useThreadSessionState } from "../useThreadSessionState";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// A Codex `clock.sleep` row as the renderer shows it. Codex's
// `SleepThreadItem` is `{ type: "sleep", id, durationMs }` with no status, so
// item/started is the only evidence the sleep is running. The rule: once the
// renderer has evidence the sleep ended (its item/completed, or the end of its
// turn, since a sleep cannot outlive the turn that called it), no duplicate,
// redelivered, or late event makes the row read "Sleeping" again or leaves it
// in progress. A sleep its turn cut short reads "Sleep cancelled": the
// requested duration is not time slept. Codex also completes a sleep early
// when new input steers the turn, and the turn can then complete, so neither
// completion proves the duration: a completed sleep reads "Sleep ended". A
// history read is neutral ("Sleep requested for"), so it never replaces what
// the renderer saw live. The renderer remembers only the most recent sleep
// keys, so "evict" delivers enough other sleeps to push this one out:
// forgetting a key must not forget a recorded completion.

const THREAD_ID = "thread-1";
const TURN_ID = "turn-1";
const SLEEP_ID = "sleep-1";
const STARTED_AT = 1_793_150_000_000;
const SLEEP_ITEM = { type: "sleep", id: SLEEP_ID, durationMs: 2_500 };

type Step =
  | "started"
  | "completed"
  | "steer"
  | "turnCompleted"
  | "turnInterrupted"
  | "evict";

/**
 * What a history read returns after the turn ends: nothing yet (the read
 * stays in flight), or the owner's replay. Replay has no item lifecycle, so
 * it says "Sleep requested for 2.5s" whatever the turn's status.
 */
type Hydration = "inFlight" | "replay";

function buildThread(updatedAt: number): NavigationThreadSummary {
  return {
    id: THREAD_ID,
    title: "Codex thread",
    titleSource: "explicit",
    summary: "",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt,
  };
}

function readResponse(
  entries: AppServerThreadEntry[],
  threadStatus: "active" | "idle",
): AppServerReadThreadResponse {
  return {
    backend: "codex",
    fetchedAt: STARTED_AT,
    threadId: THREAD_ID,
    threadStatus,
    replay: {
      entries,
      messages: [],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  };
}

function replayAfterTurn(status: "completed" | "interrupted"): AppServerReadThreadResponse {
  const turn: AppServerThreadTurnMetadata = {
    id: TURN_ID,
    status,
    startedAt: STARTED_AT,
    completedAt: STARTED_AT + 5_000,
  };
  const detail = buildCodexSleepDetail(SLEEP_ITEM);
  return readResponse(
    [
      {
        type: "message",
        id: "user-1",
        role: "user",
        text: "Wait a moment",
        createdAt: STARTED_AT,
        turn,
      },
      {
        type: "activity",
        id: `activity-${SLEEP_ID}`,
        summary: detail.label,
        status: detail.status ?? "completed",
        details: [detail],
        turn,
      },
    ],
    "idle",
  );
}

function sleepRows(entries: AppServerThreadEntry[]): AppServerThreadActivityEntry[] {
  return entries.filter(
    (entry): entry is AppServerThreadActivityEntry =>
      entry.type === "activity" && entry.details.some((detail) => detail.id === SLEEP_ID),
  );
}

async function replay(steps: Step[], hydration: Hydration): Promise<void> {
  let emit: (event: AgentEvent) => void = () => undefined;
  let turnEnd: "completed" | "interrupted" | undefined;
  let readCount = 0;
  const readThread = vi.fn(async (params: { threadId: string }) => {
    readCount += 1;
    if (params.threadId !== THREAD_ID || readCount === 1) {
      return readResponse([], "idle");
    }
    if (hydration === "inFlight" || !turnEnd) {
      return await new Promise<AppServerReadThreadResponse>(() => undefined);
    }
    return replayAfterTurn(turnEnd);
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread,
  };
  const send = (method: string, params: Record<string, unknown>) =>
    act(() => {
      emit({ backend: "codex", notification: { method, params } } as AgentEvent);
    });
  const { result, unmount } = renderHook(() =>
    useThreadSessionState({ desktopApi, thread: buildThread(STARTED_AT) }),
  );
  try {
    await waitFor(() => expect(result.current.response?.threadId).toBe(THREAD_ID));
    send("turn/started", {
      threadId: THREAD_ID,
      turn: { id: TURN_ID, status: "inProgress", startedAt: STARTED_AT },
    });

    let sleepSeen = false;
    let sleepEnded = false;
    let sleepCompleted = false;
    for (const step of steps) {
      if (step === "steer") {
        // New input mid-turn: Codex ends the sleep early and keeps the turn.
        send("item/completed", {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: {
            type: "userMessage",
            id: "user-steer",
            content: [{ type: "text", text: "Check the build now" }],
          },
        });
      } else if (step === "evict") {
        act(() => {
          for (let index = 0; index < MAX_OBSERVED_SLEEP_ITEMS; index += 1) {
            emit({
              backend: "codex",
              notification: {
                method: "item/completed",
                params: {
                  threadId: THREAD_ID,
                  turnId: TURN_ID,
                  item: { type: "sleep", id: `other-sleep-${index}`, durationMs: 1_000 },
                },
              },
            } as AgentEvent);
          }
        });
      } else if (step === "started" || step === "completed") {
        send(step === "started" ? "item/started" : "item/completed", {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: SLEEP_ITEM,
        });
        sleepSeen = true;
        if (step === "completed") {
          sleepEnded = true;
          sleepCompleted = true;
        }
      } else {
        turnEnd ??= step === "turnCompleted" ? "completed" : "interrupted";
        send("turn/completed", {
          threadId: THREAD_ID,
          turn: {
            id: TURN_ID,
            status: step === "turnCompleted" ? "completed" : "interrupted",
            startedAt: STARTED_AT,
            completedAt: STARTED_AT + 5_000,
          },
        });
        sleepEnded = true;
      }
    }
    if (hydration === "replay" && turnEnd) {
      await act(async () => {
        await result.current.reload();
      });
    }

    const rows = sleepRows(result.current.entries);
    const context = `steps=${steps.join(",")} hydration=${hydration}\n${JSON.stringify(rows, null, 1)}`;
    if (!sleepSeen && hydration === "inFlight") {
      expect(rows, context).toHaveLength(0);
      return;
    }
    expect(rows, context).toHaveLength(1);
    const row = rows[0]!;
    const detail = row.details.find((candidate) => candidate.id === SLEEP_ID)!;
    if (!sleepEnded) {
      expect(detail.status, context).toBe("in_progress");
      return;
    }
    expect(detail.status, context).not.toBe("in_progress");
    expect(detail.label, context).not.toMatch(/sleeping/i);
    expect(row.summary, context).not.toMatch(/sleeping/i);
    // No signal proves how long a sleep ran.
    expect(detail.label, context).not.toMatch(/slept/i);
    expect(row.summary, context).not.toMatch(/slept/i);
    if (!sleepSeen) {
      // Known only from history: what the agent asked for.
      expect(detail, context).toMatchObject({ status: "completed", label: "Sleep requested for 2.5s" });
    } else if (sleepCompleted) {
      // Codex reported its end, on time or early; replay does not replace it.
      expect(detail, context).toMatchObject({ status: "completed", label: "Sleep ended · 2.5s requested" });
    } else {
      // Cut short by its turn: no claim about how long it slept.
      expect(detail, context).toMatchObject({ status: "cancelled", label: "Sleep cancelled" });
      // The summary follows the label when the sleep is the row's only detail.
      if (row.details.length === 1) expect(row.summary, context).toBe("Sleep cancelled");
    }
  } finally {
    unmount();
  }
}

const scenarios: Array<[string, Step[]]> = [
  ["a running sleep", ["started"]],
  ["a completed sleep", ["started", "completed", "turnCompleted"]],
  ["a sleep that new input ended early", ["started", "steer", "completed", "turnCompleted"]],
  ["a sleep known only from history", ["turnCompleted"]],
  ["a redelivered start after completion", ["started", "completed", "started", "turnCompleted"]],
  ["a duplicate completion", ["started", "completed", "completed", "turnCompleted"]],
  ["a completion that overtakes its start", ["completed", "started", "turnCompleted"]],
  ["a start redelivered after the turn ends", ["started", "completed", "turnCompleted", "started"]],
  ["a completion lost before the turn completes", ["started", "turnCompleted"]],
  ["a lost completion and a late start", ["started", "turnCompleted", "started"]],
  ["an interrupted sleep", ["started", "turnInterrupted"]],
  ["an interrupted sleep redelivered", ["started", "turnInterrupted", "started"]],
  ["a completion after the interrupt", ["started", "turnInterrupted", "completed"]],
  ["a start first seen after the turn completes", ["turnCompleted", "started"]],
  ["a start first seen after the interrupt", ["turnInterrupted", "started"]],
  ["a completed sleep's start redelivered after its key was evicted", ["started", "completed", "turnCompleted", "evict", "started"]],
  ["an interrupted sleep's start redelivered after its key was evicted", ["started", "turnInterrupted", "evict", "started"]],
  ["a lost completion and a late start after eviction", ["started", "turnCompleted", "evict", "started"]],
];

it.each(scenarios.flatMap(([name, steps]) =>
  (["inFlight", "replay"] as const).map((hydration) => [name, hydration, steps] as const),
))("never shows %s as sleeping after it ended (hydration %s)", (_name, hydration, steps) =>
  replay([...steps], hydration));
