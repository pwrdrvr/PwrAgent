import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

// Counts every renderer-sequence comparison, the unit of work that places a
// live row among the rows of its turn.
const sequenceReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../features/thread-detail/live-transcript-activity", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../features/thread-detail/live-transcript-activity")>();
  return {
    ...actual,
    readRendererSequence: (...args: Parameters<typeof actual.readRendererSequence>) => {
      sequenceReads.count += 1;
      return actual.readRendererSequence(...args);
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type ClockMode = "frozen" | "ticking";

/**
 * Replaces the wall clock with a deterministic one. A frozen clock gives every
 * live row the same stamp, so placement that consults time instead of observed
 * order shows up as a wrong order on every run, not on the runs where two
 * events share a millisecond. A ticking clock keeps the stamps distinct and
 * increasing, as a live turn usually sees them.
 */
function installClock(mode: ClockMode): number {
  const startedAt = 1_800_000_000_000;
  let now = startedAt;
  vi.spyOn(Date, "now").mockImplementation(() => (mode === "ticking" ? (now += 1) : now));
  return startedAt;
}

type Step = "tool" | "reply" | "spanningTool" | "steer" | "startedSteer";

const threadId = "long-turn";
const turnId = "turn-1";

const thread: NavigationThreadSummary = {
  id: threadId,
  title: "Long live turn",
  titleSource: "explicit",
  summary: "",
  source: "codex",
  inbox: { inInbox: false },
  linkedDirectories: [],
  updatedAt: 1,
};

function notification(method: string, params: Record<string, unknown>): AgentEvent {
  return {
    backend: "codex",
    notification: { method, params: { threadId, turnId, ...params } } as AgentEvent["notification"],
  };
}

/**
 * Streams one running turn: a prompt, then each step as a command that starts
 * and completes, an assistant message that streams and completes, a command
 * that runs while a message streams, or a user message sent mid-turn, either
 * completed at once or started first.
 * Returns the item ids in the order they began.
 */
function turnEvents(steps: Step[]): { events: AgentEvent[]; itemOrder: string[] } {
  const events = [
    notification("turn/started", { turn: { id: turnId, status: "in_progress", startedAt: 1 } }),
    notification("item/completed", {
      item: { id: "user:prompt", type: "userMessage", text: "Go", content: [] },
    }),
  ];
  const itemOrder = ["user:prompt"];
  for (const [index, step] of steps.entries()) {
    const id = `${step}-${index}`;
    itemOrder.push(id);
    if (step === "tool") {
      events.push(
        notification("item/started", {
          item: { id, type: "commandExecution", command: "ls", status: "inProgress" },
        }),
        notification("item/completed", {
          item: { id, type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "" },
        }),
      );
    } else if (step === "spanningTool") {
      // A command that is still running while a reply streams and finishes.
      const replyId = `reply-during-${index}`;
      itemOrder.push(replyId);
      events.push(
        notification("item/started", {
          item: { id, type: "commandExecution", command: "ls", status: "inProgress" },
        }),
        notification("item/agentMessage/delta", { itemId: replyId, delta: "Reply " }),
        notification("item/completed", {
          item: { id: replyId, type: "agentMessage", text: `Reply ${replyId}` },
        }),
        notification("item/completed", {
          item: { id, type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "" },
        }),
      );
    } else if (step === "steer" || step === "startedSteer") {
      // A user message the operator sent while the turn was running.
      if (step === "startedSteer") {
        events.push(
          notification("item/started", {
            item: { id, type: "userMessage", text: `Steer ${id}`, content: [] },
          }),
        );
      }
      events.push(
        notification("item/completed", {
          item: { id, type: "userMessage", text: `Steer ${id}`, content: [] },
        }),
      );
    } else {
      events.push(
        notification("item/agentMessage/delta", { itemId: id, delta: "Reply " }),
        notification("item/completed", { item: { id, type: "agentMessage", text: `Reply ${id}` } }),
      );
    }
  }
  return { events, itemOrder };
}

async function mountIdleThread() {
  let emit: (event: AgentEvent) => void = () => {
    throw new Error("The hook did not subscribe to agent events.");
  };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: async () => ({
      backend: "codex",
      threadId,
      fetchedAt: 1,
      threadStatus: "idle",
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
  };
  const hook = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await act(async () => {});
  return { hook, emit: (event: AgentEvent) => act(() => emit(event)) };
}

/** The displayed rows flattened to the items they show, in display order. */
function displayedItemOrder(
  entries: ReturnType<typeof useThreadSessionState>["entries"],
): string[] {
  return entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.map((detail) => detail.id)
    : [entry.id]);
}

async function sequenceReadsForBursts(bursts: number): Promise<number> {
  const { hook, emit } = await mountIdleThread();
  const { events } = turnEvents(Array.from({ length: bursts }, (): Step[] => ["tool", "reply"]).flat());
  sequenceReads.count = 0;
  for (const event of events) {
    emit(event);
  }
  const reads = sequenceReads.count;
  hook.unmount();
  return reads;
}

it("places a long turn's live rows with work linear in the turn per event", async () => {
  // Each finished reply joins the turn's replay rows, while each command row
  // stays live with an earlier sequence. Placing a command used to rescan the
  // turn from its first row on every merge, so one event cost the square of
  // the turn's length and the whole turn its cube: doubling the turn multiplied
  // the comparisons by about eight. Linear placement multiplies them by four.
  const short = await sequenceReadsForBursts(30);
  const long = await sequenceReadsForBursts(60);
  expect(long / short).toBeLessThan(5);
});

async function displayedOrderOf(steps: Step[]): Promise<{ displayed: string[]; itemOrder: string[] }> {
  const { hook, emit } = await mountIdleThread();
  const { events, itemOrder } = turnEvents(steps);
  try {
    for (const event of events) {
      emit(event);
    }
    return { displayed: displayedItemOrder(hook.result.current.entries), itemOrder };
  } finally {
    hook.unmount();
  }
}

it("shows a live turn's items in the order they began", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<ClockMode>("frozen", "ticking"),
      fc.array(fc.constantFrom<Step>("tool", "reply", "spanningTool", "steer", "startedSteer"), {
        minLength: 1,
        maxLength: 40,
        size: "max",
      }),
      async (clock, steps) => {
        installClock(clock);
        const { displayed, itemOrder } = await displayedOrderOf(steps);
        expect(displayed).toEqual(itemOrder);
      },
    ),
    { numRuns: 5 },
  );
});

it("keeps a steer below the command that ran before it", async () => {
  // Counterexample: a Codex steer arrives as a plain user item, so it was
  // placed by its wall-clock stamp and rose above the command before it.
  installClock("frozen");
  const { displayed } = await displayedOrderOf(["tool", "steer", "tool"]);
  expect(displayed).toEqual(["user:prompt", "tool-0", "steer-1", "tool-2"]);
});

it("keeps a late opening prompt above a marked steer and the work after it", async () => {
  // A marked steer can land before the opening prompt's echo. It did not
  // open the turn, so the late prompt still goes above the turn by its
  // earlier send time instead of taking a fresh live sequence.
  const startedAt = installClock("frozen");
  const { hook, emit } = await mountIdleThread();
  try {
    emit(notification("turn/started", { turn: { id: turnId, status: "in_progress", startedAt: 1 } }));
    emit(notification("item/completed", {
      item: { id: "steer", type: "userMessage", text: "Steer", content: [], steered: true },
    }));
    emit(notification("item/started", {
      item: { id: "tool", type: "commandExecution", command: "ls", status: "inProgress" },
    }));
    emit(notification("item/completed", {
      item: { id: "tool", type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "" },
    }));
    emit(notification("item/completed", {
      item: { id: "prompt", type: "userMessage", text: "Go", content: [], createdAt: startedAt - 60_000 },
    }));
    expect(displayedItemOrder(hook.result.current.entries)).toEqual(["prompt", "steer", "tool"]);
  } finally {
    hook.unmount();
  }
});
