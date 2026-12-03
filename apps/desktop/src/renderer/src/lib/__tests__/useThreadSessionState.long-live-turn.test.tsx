import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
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

/**
 * The backend shapes how a steer arrives. Codex and Claude publish it as a
 * plain user item; Claude can accept one while a reply streams. ACP marks it
 * steered, and its opening prompt can reach the window late.
 */
type Flavor = "codex" | "claude" | "acp";

/**
 * A frozen clock gives every live row the same stamp, so placement that
 * consults time instead of observed order shows up as a wrong order on every
 * run, not on the runs where two events share a millisecond. A ticking clock
 * keeps the stamps distinct and increasing, as a live turn usually sees them.
 */
type ClockMode = "frozen" | "ticking";

/**
 * What a history read returns after the first one: nothing (it stays in
 * flight), the owner's history at once, or the owner's history at a later
 * `deliver` step, after live events it does not contain.
 */
type Reload = "inFlight" | "serveHistory" | "lagging";

type Step =
  | "tool"
  | "reply"
  | "spanningTool"
  | "steer"
  | "startedSteer"
  | "streamSteer"
  | "reload"
  | "deliver";

type TurnPlan = {
  steps: Step[];
  // The step before which the opening prompt arrives, if it arrives late.
  latePromptAfter: number | null;
  complete: boolean;
};

type Scenario = { flavor: Flavor; clock: ClockMode; reload: Reload; turns: TurnPlan[] };

const threadId = "long-turn";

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

function installClock(mode: ClockMode): void {
  let now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => (mode === "ticking" ? (now += 1) : now));
}

/** The owner's history: every item begun so far, in that order. */
class OwnerHistory {
  private readonly entries: AppServerThreadEntry[] = [];
  private readonly completedTurnIds = new Set<string>();

  begin(entry: AppServerThreadEntry): void {
    this.entries.push(entry);
  }

  complete(turnId: string): void {
    this.completedTurnIds.add(turnId);
  }

  snapshot(): AppServerReadThreadResponse {
    const entries = this.entries.map((entry) => ({
      ...entry,
      turn: {
        id: entry.turn!.id,
        status: this.completedTurnIds.has(entry.turn!.id) ? "completed" : "in_progress",
      },
    })) as AppServerThreadEntry[];
    return {
      backend: "codex",
      threadId,
      fetchedAt: 1,
      threadStatus: entries.some((entry) => !this.completedTurnIds.has(entry.turn!.id))
        ? "active"
        : "idle",
      replay: {
        entries,
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
  }
}

async function mountThread(owner: OwnerHistory, reload: Reload) {
  let emit: (event: AgentEvent) => void = () => {
    throw new Error("The hook did not subscribe to agent events.");
  };
  let reads = 0;
  const pendingReads: Array<() => void> = [];
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      emit = listener;
      return () => undefined;
    },
    readThread: async () => {
      reads += 1;
      if (reads > 1 && reload === "inFlight") {
        return new Promise(() => undefined);
      }
      const snapshot = owner.snapshot();
      if (reads > 1 && reload === "lagging") {
        return new Promise((resolve) => pendingReads.push(() => resolve(snapshot)));
      }
      return snapshot;
    },
  };
  const hook = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await act(async () => {});
  return { hook, emit: (event: AgentEvent) => act(() => emit(event)), pendingReads };
}

/** The displayed rows flattened to the items they show, in display order. */
function displayedItemOrder(
  entries: ReturnType<typeof useThreadSessionState>["entries"],
): string[] {
  return entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.map((detail) => detail.id)
    : [entry.id]);
}

/**
 * Streams the scenario's turns into a mounted thread, keeping the owner's
 * history in step. After each turn, and once every read has landed, the
 * displayed items must be the items begun so far, in the order they began:
 * the order a reload of the owner's history shows.
 */
async function replay(scenario: Scenario): Promise<void> {
  installClock(scenario.clock);
  const owner = new OwnerHistory();
  const { hook, emit, pendingReads } = await mountThread(owner, scenario.reload);
  const itemOrder: string[] = [];
  const check = async (label: string) => {
    await act(async () => {});
    const begun = new Set(itemOrder);
    const displayed = displayedItemOrder(hook.result.current.entries)
      .filter((id) => begun.has(id));
    expect({ label, displayed }).toEqual({ label, displayed: itemOrder });
  };
  try {
    for (const [turnIndex, plan] of scenario.turns.entries()) {
      const turnId = `turn-${turnIndex}`;
      const notify = (method: string, params: Record<string, unknown>): AgentEvent => ({
        backend: "codex",
        notification: { method, params: { threadId, turnId, ...params } } as AgentEvent["notification"],
      });
      const message = (id: string, role: "user" | "assistant", text: string) =>
        ({ type: "message", id, role, text, turn: { id: turnId } }) as AppServerThreadEntry;
      const command = (id: string) => ({
        type: "activity",
        id: `activity-${id}`,
        summary: "Ran 1 command",
        status: "completed",
        turn: { id: turnId },
        details: [{
          id,
          kind: "command",
          label: "ls",
          status: "completed",
          command: { displayCommand: "ls", rawCommand: "ls" },
        }],
      }) as AppServerThreadEntry;
      const begin = (entry: AppServerThreadEntry) => {
        owner.begin(entry);
        itemOrder.push(entry.type === "activity" ? entry.details[0]!.id : entry.id);
      };

      const sentAt = Date.now();
      emit(notify("turn/started", { turn: { id: turnId, status: "in_progress", startedAt: sentAt } }));
      const promptId = `${turnIndex}:prompt`;
      begin(message(promptId, "user", `Go ${turnIndex}`));
      // A late prompt still carries the time it was sent, before its turn.
      const prompt = notify("item/completed", {
        item: {
          id: promptId,
          type: "userMessage",
          text: `Go ${turnIndex}`,
          content: [],
          ...(plan.latePromptAfter !== null ? { createdAt: sentAt - 1 } : {}),
        },
      });
      if (plan.latePromptAfter === null) {
        emit(prompt);
      }
      for (const [index, step] of plan.steps.entries()) {
        if (plan.latePromptAfter === index) {
          emit(prompt);
        }
        const id = `${turnIndex}:${step}-${index}`;
        const marker = scenario.flavor === "acp" ? { steered: true } : {};
        if (step === "reload") {
          await act(async () => {
            void hook.result.current.reload();
          });
        } else if (step === "deliver") {
          const deliver = pendingReads.shift();
          if (deliver) {
            await act(async () => deliver());
          }
        } else if (step === "tool") {
          begin(command(id));
          emit(notify("item/started", {
            item: { id, type: "commandExecution", command: "ls", status: "inProgress" },
          }));
          emit(notify("item/completed", {
            item: { id, type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "" },
          }));
        } else if (step === "spanningTool") {
          // A command that is still running while a reply streams and finishes.
          const replyId = `${turnIndex}:reply-during-${index}`;
          begin(command(id));
          begin(message(replyId, "assistant", `Reply ${replyId}`));
          emit(notify("item/started", {
            item: { id, type: "commandExecution", command: "ls", status: "inProgress" },
          }));
          emit(notify("item/agentMessage/delta", { itemId: replyId, delta: "Reply " }));
          emit(notify("item/completed", {
            item: { id: replyId, type: "agentMessage", text: `Reply ${replyId}` },
          }));
          emit(notify("item/completed", {
            item: { id, type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "" },
          }));
        } else if (step === "reply") {
          begin(message(id, "assistant", `Reply ${id}`));
          emit(notify("item/agentMessage/delta", { itemId: id, delta: "Reply " }));
          emit(notify("item/completed", { item: { id, type: "agentMessage", text: `Reply ${id}` } }));
        } else if (step === "steer" || step === "startedSteer") {
          // A user message the operator sent while the turn was running.
          begin(message(id, "user", `Steer ${id}`));
          const item = { id, type: "userMessage", text: `Steer ${id}`, content: [], ...marker };
          if (step === "startedSteer") {
            emit(notify("item/started", { item }));
          }
          emit(notify("item/completed", { item }));
        } else {
          // Claude accepts a steer while a reply streams. The reply began
          // first, and the owner flushes its streamed text ahead of the steer.
          const replyId = `${turnIndex}:streamed-${index}`;
          begin(message(replyId, "assistant", "Hello world"));
          begin(message(id, "user", `Steer ${id}`));
          emit(notify("item/agentMessage/delta", { itemId: replyId, delta: "Hello " }));
          emit(notify("item/completed", {
            item: { id, type: "userMessage", text: `Steer ${id}`, content: [], ...marker },
          }));
          emit(notify("item/agentMessage/delta", { itemId: replyId, delta: "world" }));
          emit(notify("item/completed", { item: { id: replyId, type: "agentMessage", text: "Hello world" } }));
        }
      }
      if (plan.latePromptAfter !== null && plan.latePromptAfter >= plan.steps.length) {
        emit(prompt);
      }
      await check(`turn ${turnIndex} running`);
      if (plan.complete || turnIndex < scenario.turns.length - 1) {
        owner.complete(turnId);
        emit(notify("turn/completed", {
          turn: { id: turnId, status: "completed", completedAt: Date.now() },
        }));
        await check(`turn ${turnIndex} completed`);
      }
    }
    while (pendingReads.length > 0) {
      const deliver = pendingReads.shift()!;
      await act(async () => deliver());
    }
    await check("every read landed");
  } finally {
    hook.unmount();
  }
}

function oneTurn(flavor: Flavor, clock: ClockMode, reload: Reload, steps: Step[]): Scenario {
  return { flavor, clock, reload, turns: [{ steps, latePromptAfter: null, complete: false }] };
}

async function sequenceReadsForBursts(burst: Step[], bursts: number): Promise<number> {
  sequenceReads.count = 0;
  await replay(oneTurn("codex", "ticking", "inFlight", Array.from({ length: bursts }, () => burst).flat()));
  return sequenceReads.count;
}

it.each<[string, Step[]]>([
  ["commands and replies", ["tool", "reply"]],
  ["commands, replies and steers", ["tool", "reply", "steer"]],
])("places a long turn's live rows with work linear in the turn per event: %s", async (_label, burst) => {
  // Each finished reply joins the turn's replay rows, while each command row
  // stays live with an earlier sequence. Placing a command used to rescan the
  // turn from its first row on every merge, so one event cost the square of
  // the turn's length and the whole turn its cube: doubling the turn multiplied
  // the comparisons by about eight. Linear placement multiplies them by four.
  // A steer without a live sequence stopped the scan from resuming, which
  // brought the cube back for every turn the operator steered.
  const short = await sequenceReadsForBursts(burst, 30);
  const long = await sequenceReadsForBursts(burst, 60);
  expect(long / short).toBeLessThan(5);
});

const flavorSteps: Record<Flavor, Step[]> = {
  codex: ["tool", "reply", "spanningTool", "steer", "startedSteer", "reload", "deliver"],
  claude: ["tool", "reply", "spanningTool", "steer", "streamSteer", "reload", "deliver"],
  acp: ["tool", "reply", "spanningTool", "steer", "reload", "deliver"],
};

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.tuple(
  fc.constantFrom<Flavor>("codex", "claude", "acp"),
  fc.constantFrom<ClockMode>("frozen", "ticking"),
  fc.constantFrom<Reload>("inFlight", "serveHistory", "lagging"),
).chain(([flavor, clock, reload]) => fc.record({
  flavor: fc.constant(flavor),
  clock: fc.constant(clock),
  reload: fc.constant(reload),
  turns: fc.array(
    fc.array(fc.constantFrom(...flavorSteps[flavor]), { maxLength: 12 }).chain((steps) => fc.record({
      steps: fc.constant(steps),
      // A late prompt is placed by its earlier send time, which only a
      // moving clock can give it.
      latePromptAfter: flavor === "acp" && clock === "ticking"
        ? fc.option(fc.integer({ min: 0, max: steps.length }), { nil: null })
        : fc.constant(null),
      complete: fc.boolean(),
    })),
    { minLength: 1, maxLength: 3 },
  ),
}));

it("shows each turn's items in the order they began, across history reads", async () => {
  await fc.assert(fc.asyncProperty(scenarioArbitrary, replay), { numRuns: 5 });
});

it("keeps a steer below the command that ran before it", async () => {
  // Counterexample: a Codex steer arrives as a plain user item, so it was
  // placed by its wall-clock stamp and rose above the command before it.
  await replay(oneTurn("codex", "frozen", "inFlight", ["tool", "steer", "tool"]));
});

it("keeps a steer that starts before it completes below the command before it", async () => {
  // Counterexample: the started item took the same wall-clock placement.
  await replay(oneTurn("codex", "frozen", "inFlight", ["tool", "startedSteer"]));
});

it("keeps a late opening prompt above a marked steer and the work after it", async () => {
  // Counterexample: a marked steer can land before the opening prompt's echo.
  // It did not open the turn, so the late prompt still goes above the turn by
  // its earlier send time instead of taking a fresh live sequence.
  await replay({
    flavor: "acp",
    clock: "ticking",
    reload: "inFlight",
    turns: [{ steps: ["steer", "tool"], latePromptAfter: 2, complete: false }],
  });
});

it("keeps a later turn's repeated command after the earlier turn's history loads", async () => {
  // Counterexample: the second turn's `ls` matched the first turn's replayed
  // `ls` by command text, so its live row was hidden as a copy.
  await replay({
    flavor: "codex",
    clock: "frozen",
    reload: "serveHistory",
    turns: [
      { steps: ["tool"], latePromptAfter: null, complete: false },
      { steps: ["tool"], latePromptAfter: null, complete: false },
    ],
  });
});

it("keeps a turn's repeated command after a history read mid-turn", async () => {
  // Counterexample: the same match against the turn's own earlier command,
  // from a read issued before the second command ran.
  await replay(oneTurn("claude", "frozen", "lagging", ["tool", "reload", "tool"]));
});
