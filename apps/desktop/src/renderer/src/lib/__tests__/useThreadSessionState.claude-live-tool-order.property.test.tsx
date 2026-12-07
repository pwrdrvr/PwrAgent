import "@testing-library/jest-dom/vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

// A long Claude turn as PwrAgent's Claude backend streams and replays it.
// The promise under test: while a turn runs, the transcript lists that turn's
// tools, commentary and compaction notices in the order Claude emitted them,
// and no row gathers tools from both sides of a message, thought or
// compaction. A tool started after a message belongs below it, never in an
// older row above it, and a tool never joins a compaction notice.
//
// The backend shape modeled here:
// - every tool row is stored when it starts, and a read folds consecutive tool
//   rows of a turn into one row named after its first tool
//   (`groupClaudeActivities`); notices are never folded;
// - assistant messages carry no `createdAt`; thoughts and tools do;
// - a tool can stay in progress for the rest of the turn (a background Agent);
// - reads can land late, after more events streamed (`readThread` snapshots
//   the store when it is called);
// - a paged read returns only the newest turn and reports an earlier page;
// - a compaction stores a notice row, sends it as a `contextCompaction` item,
//   then sends `thread/compacted`; the transcript keeps every earlier row.
//
// The property holds after every step, including steps between a compaction
// and the next read.

type Turn = { id: string; startedAt: number; completedAt?: number };

function buildThread(updatedAt: number, id = "thread-1"): NavigationThreadSummary {
  return {
    id,
    title: "Thread",
    titleSource: "explicit",
    summary: "",
    source: "claude",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt,
  };
}

class ClaudeThreadSimulation {
  private readonly store = new Map<string, AppServerThreadEntry>();
  private readonly turns: Turn[] = [];
  now = 1_793_150_000_000;
  emit: (event: AgentEvent) => void = () => undefined;

  constructor(private readonly pagedReads: boolean) {}

  private send(method: string, params: Record<string, unknown>): void {
    this.emit({ backend: "claude", notification: { method, params } } as AgentEvent);
  }

  private turnMeta(turn: Turn): AppServerThreadTurnMetadata {
    return turn.completedAt === undefined
      ? { id: turn.id }
      : { id: turn.id, status: "completed", startedAt: turn.startedAt, completedAt: turn.completedAt };
  }

  /** A turn that finished before the thread was opened. */
  seedCompletedTurn(turnId: string): void {
    const turn: Turn = { id: turnId, startedAt: this.now };
    this.turns.push(turn);
    this.store.set(`user:${turnId}`, {
      type: "message", id: `user:${turnId}`, role: "user", text: "earlier", createdAt: this.now, turn: { id: turnId },
    });
    this.now += 1_000;
    this.store.set(`${turnId}-tool`, {
      type: "activity", id: `${turnId}-tool`, summary: "Ran 1 command", status: "completed", createdAt: this.now,
      details: [{ id: `${turnId}-tool`, kind: "command", label: "ls", status: "completed" }], turn: { id: turnId },
    });
    this.store.set(`${turnId}-answer`, {
      type: "message", id: `${turnId}-answer`, role: "assistant", text: "earlier answer", turn: { id: turnId },
    });
    this.now += 1_000;
    turn.completedAt = this.now;
    this.now += 60_000;
  }

  startTurn(turnId: string): void {
    const turn: Turn = { id: turnId, startedAt: this.now };
    this.turns.push(turn);
    this.store.set(`user:${turnId}`, {
      type: "message", id: `user:${turnId}`, role: "user", text: "prompt", createdAt: this.now, turn: { id: turnId },
    });
    this.send("turn/started", {
      threadId: "thread-1", turn: { id: turnId, status: "in_progress", startedAt: turn.startedAt },
    });
  }

  message(turnId: string, id: string): void {
    this.now += 1_000;
    const text = `commentary ${id}`;
    this.store.set(id, { type: "message", id, role: "assistant", text, turn: { id: turnId } });
    this.send("item/agentMessage/delta", { threadId: "thread-1", turnId, itemId: id, delta: text });
    this.send("item/completed", { threadId: "thread-1", turnId, item: { id, type: "agentMessage", text } });
  }

  thought(turnId: string, id: string): void {
    this.now += 1_000;
    const startedAt = this.now;
    this.send("item/started", {
      threadId: "thread-1", turnId, item: { id, type: "reasoning", summary: [], content: [] },
    });
    this.now += 500;
    const text = `thinking ${id}`;
    this.store.set(id, {
      type: "reasoning", id, createdAt: startedAt, completedAt: this.now, durationMs: this.now - startedAt,
      status: "completed", summary: [], content: [text], turn: { id: turnId },
    });
    this.send("item/completed", {
      threadId: "thread-1", turnId,
      item: { id, type: "reasoning", summary: [], content: [text], durationMs: this.now - startedAt },
    });
  }

  startTool(turnId: string, id: string): void {
    this.now += 1_000;
    const command = `echo ${id}`;
    this.store.set(id, {
      type: "activity", id, summary: "Ran 1 command", status: "in_progress", createdAt: this.now,
      details: [{ id, kind: "command", label: command, status: "in_progress" }], turn: { id: turnId },
    });
    this.send("item/started", {
      threadId: "thread-1", turnId, item: { id, status: "in_progress", type: "commandExecution", command },
    });
  }

  finishTool(turnId: string, id: string): void {
    this.now += 1_000;
    const command = `echo ${id}`;
    const entry = this.store.get(id) as AppServerThreadActivityEntry;
    this.store.set(id, { ...entry, status: "completed", details: [{ ...entry.details[0]!, status: "completed" }] });
    this.send("item/completed", {
      threadId: "thread-1", turnId,
      item: { id, status: "completed", type: "commandExecution", command, aggregatedOutput: "ok" },
    });
  }

  /**
   * Claude compacts inside a turn: the owner stores a notice row, sends it as
   * a `contextCompaction` item, then sends `thread/compacted`.
   */
  compact(turnId: string, ordinal: number): void {
    this.now += 1_000;
    const id = `notice:${turnId}-compaction-${ordinal}`;
    const label = "1,000 tokens summarized";
    this.store.set(id, {
      type: "activity", id, summary: "Compacted context", status: "completed", createdAt: this.now,
      details: [{ id: `${id}:detail`, kind: "read", label, status: "completed" }],
      turn: { id: turnId },
    });
    this.send("item/completed", { threadId: "thread-1", turnId, item: { id, type: "contextCompaction", text: label } });
    this.send("thread/compacted", { threadId: "thread-1", itemId: `${turnId}-compaction-${ordinal}` });
  }

  /** What `ClaudeBackend.readThread` returns now. */
  read(): AppServerReadThreadResponse {
    const newestTurnId = this.turns.at(-1)?.id;
    const grouped: AppServerThreadEntry[] = [];
    for (const raw of this.store.values()) {
      if (this.pagedReads && raw.turn?.id !== newestTurnId) continue;
      const turn = this.turns.find((candidate) => candidate.id === raw.turn?.id)!;
      const entry = { ...raw, turn: this.turnMeta(turn) } as AppServerThreadEntry;
      const previous = grouped.at(-1);
      const notice = (candidate: AppServerThreadEntry | undefined) => candidate?.id.startsWith("notice:") === true;
      if (
        entry.type === "activity" && previous?.type === "activity" && previous.turn?.id === entry.turn?.id
        && !notice(entry) && !notice(previous)
      ) {
        const details = [...previous.details, ...entry.details];
        grouped[grouped.length - 1] = {
          ...previous, details, summary: `Ran ${details.length} commands`,
          status: previous.status === "in_progress" || entry.status === "in_progress" ? "in_progress" : "completed",
        };
        continue;
      }
      grouped.push(entry);
    }
    const messages = grouped
      .filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message")
      .map(({ type: _type, ...message }) => message);
    const active = this.turns.some((turn) => turn.completedAt === undefined);
    const hasPreviousPage = this.pagedReads && this.turns.length > 1;
    return {
      backend: "claude",
      fetchedAt: this.now,
      threadId: "thread-1",
      threadStatus: active ? "active" : "idle",
      replay: {
        entries: grouped,
        messages,
        pagination: hasPreviousPage
          ? { supportsPagination: true, hasPreviousPage: true, previousCursor: "earlier" }
          : { supportsPagination: this.pagedReads, hasPreviousPage: false },
      },
    };
  }
}

type Command =
  | { kind: "message" }
  | { kind: "thought" }
  | { kind: "startTool" }
  | { kind: "finishTool"; pick: number }
  | { kind: "compact" }
  | { kind: "read" }
  | { kind: "holdReads" }
  | { kind: "deliverReads" }
  | { kind: "away" }
  | { kind: "back" };

type Scenario = { pagedReads: boolean; commands: Command[] };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: "message" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "thought" as const }) },
  { weight: 6, arbitrary: fc.constant({ kind: "startTool" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("finishTool" as const), pick: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "compact" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "read" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "holdReads" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "deliverReads" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "away" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "back" as const }) },
);

const scenario: fc.Arbitrary<Scenario> = fc.record({
  pagedReads: fc.boolean(),
  commands: fc.array(command, { minLength: 4, maxLength: 28, size: "max" }),
});

const ACTIVE_TURN = "turn-1";

/** The active turn's tools, messages, thoughts and notices in display order. */
function renderedOrder(entries: AppServerThreadEntry[], emitted: ReadonlySet<string>) {
  const order: string[] = [];
  const rows: Array<{ row: string; tools: string[] }> = [];
  const statuses: Record<string, string | undefined> = {};
  for (const entry of entries) {
    if (entry.turn?.id !== ACTIVE_TURN) continue;
    if (entry.type === "activity") {
      if (emitted.has(entry.id) && entry.id.startsWith("notice:")) order.push(entry.id);
      const details = entry.details.filter((detail) => emitted.has(detail.id));
      const tools = details.map((detail) => detail.id);
      for (const detail of details) statuses[detail.id] = detail.status;
      order.push(...tools);
      if (tools.length > 0) rows.push({ row: entry.id, tools });
    } else if ((entry.type === "message" && entry.role === "assistant") || entry.type === "reasoning") {
      if (emitted.has(entry.id)) order.push(entry.id);
    }
  }
  return { order, rows, statuses };
}

async function replay({ pagedReads, commands }: Scenario): Promise<void> {
  const sim = new ClaudeThreadSimulation(pagedReads);
  sim.seedCompletedTurn("turn-0");
  vi.spyOn(Date, "now").mockImplementation(() => sim.now);
  let holding = false;
  const held: Array<{
    snapshot: AppServerReadThreadResponse;
    resolve: (value: AppServerReadThreadResponse) => void;
  }> = [];
  const readThread = vi.fn(async (params: { threadId: string }) => {
    if (params.threadId !== "thread-1") {
      return {
        ...sim.read(),
        threadId: params.threadId,
        threadStatus: "idle" as const,
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      };
    }
    const snapshot = sim.read();
    if (!holding) {
      return snapshot;
    }
    return await new Promise<AppServerReadThreadResponse>((resolve) => {
      held.push({ snapshot, resolve });
    });
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      sim.emit = listener;
      return () => undefined;
    },
    readThread,
  };
  let updatedAt = 1_000;
  let selected = "thread-1";
  const { result, rerender, unmount } = renderHook(
    ({ thread }) => useThreadSessionState({ desktopApi, thread }),
    { initialProps: { thread: buildThread(updatedAt) } },
  );
  const settle = async () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
  const select = async (id: string) => {
    selected = id;
    updatedAt += 1_000;
    rerender({ thread: buildThread(updatedAt, id) });
    await settle();
  };
  const step = async (fn: () => void) => {
    act(fn);
    await settle();
  };
  const deliver = async () => {
    for (const { snapshot, resolve } of held.splice(0)) {
      await act(async () => {
        resolve(snapshot);
      });
    }
    await settle();
  };

  // Emission order of the active turn's tools, messages and thoughts.
  const emittedOrder: string[] = [];
  const emitted = new Set<string>();
  // For each tool, how many messages or thoughts preceded its start.
  const segmentOf = new Map<string, number>();
  let segment = 0;
  const open: string[] = [];
  let nextId = 0;
  const trace: string[] = [];
  let compactions = 0;

  const check = (label: string) => {
    if (selected !== "thread-1") return;
    const { order, rows, statuses } = renderedOrder(result.current.entries, emitted);
    const rendered = result.current.entries
      .filter((entry) => entry.turn?.id === ACTIVE_TURN)
      .map((entry) => entry.type === "activity"
        ? `${entry.id}[${entry.details.map((detail) => detail.id).join(",")}]`
        : entry.id);
    const context = `${label}\ncommands:\n${trace.join("\n")}\nrendered:\n${rendered.join("\n")}`;
    // Every emitted item shows once, in emission order. (A held read can
    // land later; it must not move or drop anything that already streamed.)
    expect(order, context).toEqual(emittedOrder);
    // Each tool shows the state its last event reported, even when a read
    // issued before that event lands after it.
    expect(statuses, context).toEqual(Object.fromEntries(
      emittedOrder.filter((id) => id.startsWith("t")).map((id) => [id, open.includes(id) ? "in_progress" : "completed"]),
    ));
    // No row holds tools that started on both sides of a message, thought or
    // compaction. A tool shows in a live tool row or in a read's row, which
    // is named after its first tool; never in a notice.
    for (const { row, tools } of rows) {
      expect({ row, tools, toolRow: row.startsWith("live-tools-") || row === tools[0] }, context)
        .toEqual({ row, tools, toolRow: true });
      const segments = new Set(tools.map((tool) => segmentOf.get(tool)));
      expect({ row, segments: [...segments] }, context).toEqual({ row, segments: [segmentOf.get(tools[0]!)] });
    }
  };

  try {
    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-1");
    });
    await step(() => sim.startTurn(ACTIVE_TURN));
    for (const [index, cmd] of commands.entries()) {
      switch (cmd.kind) {
        case "message":
        case "thought": {
          const id = `${cmd.kind === "message" ? "m" : "r"}${nextId++}`;
          trace.push(`${index}: ${cmd.kind} ${id}`);
          emittedOrder.push(id);
          emitted.add(id);
          segment += 1;
          await step(() => (cmd.kind === "message" ? sim.message(ACTIVE_TURN, id) : sim.thought(ACTIVE_TURN, id)));
          break;
        }
        case "startTool": {
          const id = `t${nextId++}`;
          trace.push(`${index}: startTool ${id}`);
          emittedOrder.push(id);
          emitted.add(id);
          segmentOf.set(id, segment);
          open.push(id);
          await step(() => sim.startTool(ACTIVE_TURN, id));
          break;
        }
        case "finishTool": {
          if (open.length === 0) continue;
          const [id] = open.splice(cmd.pick % open.length, 1);
          trace.push(`${index}: finishTool ${id}`);
          await step(() => sim.finishTool(ACTIVE_TURN, id!));
          break;
        }
        case "compact": {
          trace.push(`${index}: compact`);
          compactions += 1;
          const id = `notice:${ACTIVE_TURN}-compaction-${compactions}`;
          emittedOrder.push(id);
          emitted.add(id);
          segment += 1;
          await step(() => sim.compact(ACTIVE_TURN, compactions));
          break;
        }
        case "read": {
          if (selected !== "thread-1") continue;
          trace.push(`${index}: read`);
          await select("thread-1");
          break;
        }
        case "holdReads": {
          if (holding) continue;
          trace.push(`${index}: holdReads`);
          holding = true;
          break;
        }
        case "deliverReads": {
          if (!holding) continue;
          trace.push(`${index}: deliverReads (${held.length})`);
          holding = false;
          await deliver();
          break;
        }
        case "away": {
          if (selected !== "thread-1") continue;
          trace.push(`${index}: away`);
          await select("thread-2");
          break;
        }
        case "back": {
          if (selected === "thread-1") continue;
          trace.push(`${index}: back`);
          await select("thread-1");
          break;
        }
      }
      check(`after ${trace.at(-1)}`);
    }
    if (holding) {
      holding = false;
      trace.push("end: deliverReads");
      await deliver();
    }
    if (selected !== "thread-1") {
      trace.push("end: back");
      await select("thread-1");
    }
    check("final");
  } finally {
    unmount();
    vi.restoreAllMocks();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

// Shrunk counterexamples, found while a compaction still reset the
// transcript. Each failed then and passes now that a Claude compaction keeps
// it (#4979).

// Commentary streamed before a compaction vanished once the thread was
// reselected mid-turn.
it("keeps commentary from before a compaction when the thread is reselected", () => replay({
  pagedReads: false,
  commands: [
    { kind: "message" }, { kind: "away" }, { kind: "compact" }, { kind: "message" }, { kind: "back" },
    { kind: "message" }, { kind: "startTool" }, { kind: "finishTool", pick: 0 },
  ],
}));

// A tool's finish after a compaction opened a new live row at the bottom,
// which then absorbed every tool after it.
it("finishes a tool in place after a compaction", () => replay({
  pagedReads: false,
  commands: [
    { kind: "startTool" }, { kind: "compact" }, { kind: "finishTool", pick: 0 }, { kind: "startTool" },
    { kind: "message" }, { kind: "message" }, { kind: "startTool" },
  ],
}));

// Running tools rendered twice, in their own row and in a live row that
// stayed last and took every new tool.
it("lists each running tool once after a compaction", () => replay({
  pagedReads: false,
  commands: [
    { kind: "away" }, { kind: "holdReads" }, { kind: "compact" }, { kind: "startTool" }, { kind: "back" },
    { kind: "finishTool", pick: 0 }, { kind: "startTool" }, { kind: "startTool" }, { kind: "startTool" },
  ],
}));

// A tool that finished after a compaction kept showing as running.
it("shows a tool finished after a compaction as completed", () => replay({
  pagedReads: false,
  commands: [
    { kind: "startTool" }, { kind: "compact" }, { kind: "startTool" }, { kind: "startTool" }, { kind: "startTool" },
    { kind: "finishTool", pick: 0 },
  ],
}));

// A tool started after commentary joined the live row above it.
it("keeps a tool started after a compaction below the commentary before it", () => replay({
  pagedReads: false,
  commands: [
    { kind: "holdReads" }, { kind: "startTool" }, { kind: "message" }, { kind: "compact" }, { kind: "startTool" },
    { kind: "deliverReads" }, { kind: "away" }, { kind: "read" }, { kind: "message" },
  ],
}));

// A tool joined a live row from before a compaction and rendered above the
// notice.
it("starts a new live row after a compaction", () => replay({
  pagedReads: false,
  commands: [
    { kind: "startTool" }, { kind: "holdReads" }, { kind: "compact" }, { kind: "startTool" }, { kind: "read" },
    { kind: "compact" }, { kind: "startTool" }, { kind: "finishTool", pick: 0 },
  ],
}));

// Found once a compaction kept the transcript and arrived as a live notice
// row: a tool started after it joined the "Compacted context" row. The cases
// above, except the first, catch this too.
it("keeps tools out of the compaction row", () => replay({
  pagedReads: false,
  commands: [
    { kind: "compact" }, { kind: "startTool" }, { kind: "read" }, { kind: "read" }, { kind: "finishTool", pick: 0 },
  ],
}));

// Each tool started after a finished one merged the whole transcript again to
// check its live row was still last, so a turn cost tools × history rows. The
// merge filters the replay entries first, so counting `filter` on that array
// counts merges. The thread streams in the background, where nothing renders
// it, so every merge counted is the live row check.
it("checks a live tool row once, not once per tool", async () => {
  const sim = new ClaudeThreadSimulation(false);
  sim.seedCompletedTurn("turn-0");
  vi.spyOn(Date, "now").mockImplementation(() => sim.now);
  let merges = 0;
  const readThread = vi.fn(async (params: { threadId: string }) => {
    const snapshot = sim.read();
    if (params.threadId !== "thread-1") {
      return {
        ...snapshot,
        threadId: params.threadId,
        threadStatus: "idle" as const,
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      };
    }
    Object.defineProperty(snapshot.replay.entries, "filter", {
      value(...args: Parameters<AppServerThreadEntry[]["filter"]>) {
        merges += 1;
        return Array.prototype.filter.apply(this, args);
      },
    });
    return snapshot;
  });
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => {
      sim.emit = listener;
      return () => undefined;
    },
    readThread,
  };
  const { result, rerender, unmount } = renderHook(
    ({ thread }) => useThreadSessionState({ desktopApi, thread }),
    { initialProps: { thread: buildThread(1_000) } },
  );
  const runTools = (from: number, to: number) => {
    for (let index = from; index < to; index += 1) {
      act(() => sim.startTool(ACTIVE_TURN, `t${index}`));
      act(() => sim.finishTool(ACTIVE_TURN, `t${index}`));
    }
  };
  try {
    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-1");
    });
    act(() => sim.startTurn(ACTIVE_TURN));
    rerender({ thread: buildThread(2_000, "thread-2") });
    await waitFor(() => {
      expect(result.current.response?.threadId).toBe("thread-2");
    });
    merges = 0;
    runTools(0, 5);
    const afterFive = merges;
    runTools(5, 20);
    expect({ afterFive, afterTwenty: merges }).toEqual({ afterFive, afterTwenty: afterFive });
    rerender({ thread: buildThread(3_000) });
    await waitFor(() => {
      expect(result.current.entries.some((entry) => entry.type === "activity" && entry.details.length === 20))
        .toBe(true);
    });
  } finally {
    unmount();
  }
});

it("keeps a running Claude turn's tools in emission order around its commentary", async () => {
  // A mounted hook, so CI keeps five runs. Raise numRuns (and the timeout)
  // locally to search: 1,000 runs were clean.
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
});

type ToolStatus = "in_progress" | "completed";

async function replayFileCompletions(paged: boolean, statuses: ToolStatus[], deliveries: number[]) {
  const sim = new ClaudeThreadSimulation(paged);
  sim.seedCompletedTurn("old");
  const snapshot = () => {
    const response = sim.read();
    for (const entry of response.replay.entries) {
      if (entry.id !== "old-tool" || entry.type !== "activity") continue;
      entry.status = statuses.includes("in_progress") ? "in_progress" : "completed";
      entry.details = statuses.map((status, i) => ({
        id: `call-${i}`, kind: "command", label: `Report ${i}`, status,
        command: { source: "tool", displayCommand: `reports/generate(${i})`, output: "Accepted" },
      }));
    }
    return response;
  };
  const older = snapshot();
  sim.seedCompletedTurn("new");
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => { sim.emit = listener; return () => undefined; },
    readThread: async (request) => request.before ? older : snapshot(),
  };
  const thread = buildThread(sim.now);
  const { result, unmount } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  const received = new Set<number>();
  const file = (i: number) => ({ kind: "resource", server: "reports", uri: `reports:${i}`, name: `Report ${i}` });
  try {
    await waitFor(() => expect(result.current.entries.some((entry) => entry.id === "new-tool")).toBe(true));
    if (paged) await act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.entries.some((entry) => entry.id === "old-tool")).toBe(true));
    for (const i of deliveries) {
      const event = { backend: "claude", notification: { method: "item/completed", params: {
        threadId: thread.id, turnId: "old", item: { id: `call-${i}`, type: "dynamicToolCall",
          status: "completed", toolName: "reports/generate", outputFiles: [file(i)],
          contentItems: [{ type: "inputText", text: `Accepted\n\nReady ${i}` }] },
      } } } as AgentEvent;
      await act(async () => sim.emit(event));
      received.add(i);
      const rows = result.current.entries.filter((entry) =>
        entry.type === "activity" && entry.details.some((detail) => detail.id.startsWith("call-")));
      expect(rows).toMatchObject([{ id: "old-tool", turn: { id: "old" },
        status: statuses.some((status, j) => status === "in_progress" && !received.has(j)) ? "in_progress" : "completed",
        details: statuses.map((status, j) => ({
          id: `call-${j}`, label: `Report ${j}`, status: received.has(j) ? "completed" : status,
          command: { displayCommand: `reports/generate(${j})`, output: received.has(j) ? `Accepted\n\nReady ${j}` : "Accepted" },
          ...(received.has(j) ? { outputFiles: [file(j)] } : {}),
        })),
      }]);
    }
  } finally {
    unmount();
  }
}

it.each([false, true])("revises the hydrated call when its output files arrive after completion (paged %s)", (paged) =>
  replayFileCompletions(paged, ["completed"], [0, 0]));

it("settles a running placeholder when a late file reaches an open viewer", () =>
  replayFileCompletions(false, ["in_progress"], [0]));

it("settles parked calls in their archived group in delivery order", () =>
  replayFileCompletions(true, ["in_progress", "in_progress"], [1, 0, 1]));
