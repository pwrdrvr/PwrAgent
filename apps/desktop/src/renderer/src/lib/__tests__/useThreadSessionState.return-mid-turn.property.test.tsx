import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadSessionState } from "../useThreadSessionState";

type Command =
  | { kind: "select"; target: "watched" | number }
  | { kind: "start" }
  | { kind: "tool" }
  | { kind: "reply" }
  | { kind: "burst" }
  | { kind: "steer" }
  | { kind: "compact" }
  | { kind: "complete" }
  | { kind: "rewind" }
  | { kind: "navigationRefresh" }
  | { kind: "read" };

const command: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.constant({ kind: "start" as const }), weight: 3 },
  { arbitrary: fc.constant({ kind: "burst" as const }), weight: 3 },
  { arbitrary: fc.constant({ kind: "complete" as const }), weight: 3 },
  fc.record({ kind: fc.constant("select" as const), target: fc.oneof(fc.constant("watched" as const), fc.integer({ min: 0, max: 13 })) }),
  fc.constant({ kind: "start" as const }),
  fc.constant({ kind: "tool" as const }),
  fc.constant({ kind: "reply" as const }),
  fc.constant({ kind: "burst" as const }),
  fc.constant({ kind: "steer" as const }),
  fc.constant({ kind: "compact" as const }),
  fc.constant({ kind: "complete" as const }),
  fc.constant({ kind: "rewind" as const }),
  fc.constant({ kind: "navigationRefresh" as const }),
  fc.constant({ kind: "read" as const }),
);

const watchedId = "watched";
const otherId = "other";
const HISTORY_LIMIT = 5;

const compactionIds = new Set<string>();

function isCompaction(entry: AppServerThreadEntry): boolean {
  return compactionIds.has(entry.id);
}

type Backend = "claude" | "codex" | "acp:fake";
const backends: Backend[] = ["claude", "codex", "acp:fake"];

function summary(id: string, updatedAt: number, backend: Backend): NavigationThreadSummary {
  return {
    id,
    title: id,
    titleSource: "explicit",
    summary: "",
    source: backend,
    inbox: { inInbox: false },
    linkedDirectories: [],
    updatedAt,
  };
}

/**
 * The owner pages history by turn, like `ClaudeTranscriptHistory.page`, and
 * streams a running turn's rows as live notifications in the backend's shape.
 */
function makeOwner(backend: Backend) {
  const entries: AppServerThreadEntry[] = [];
  let activeTurn: { id: string; startedAt: number } | undefined;
  let sequence = 0;
  let updatedAt = 1;

  function turnMeta(): NonNullable<AppServerThreadEntry["turn"]> {
    return { id: activeTurn!.id, status: "in_progress", startedAt: activeTurn!.startedAt };
  }

  function read(request: AppServerReadThreadRequest): AppServerReadThreadResponse {
    if (request.threadId !== watchedId) {
      return {
        backend, threadId: request.threadId, fetchedAt: 1,
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      };
    }
    const end = request.before === undefined
      ? entries.length
      : entries.findIndex((entry) => entry.id === request.before);
    let start = 0;
    if (request.limit !== undefined) {
      const turns = new Set<string>();
      for (let index = end - 1; index >= 0; index--) {
        const turnId = entries[index]!.turn!.id;
        if (turns.has(turnId)) continue;
        if (turns.size >= request.limit) break;
        turns.add(turnId);
        start = entries.findIndex((entry) => entry.turn?.id === turnId);
      }
    }
    // The real owner folds consecutive tool rows of a turn into one entry
    // named by its first row; later rows become details of that entry. A
    // compaction stays its own row.
    const page: AppServerThreadEntry[] = [];
    for (const entry of structuredClone(entries.slice(start, end))) {
      const previous = page.at(-1);
      if (entry.type === "activity" && previous?.type === "activity" && previous.turn?.id === entry.turn?.id
        && !isCompaction(entry) && !isCompaction(previous)) {
        page[page.length - 1] = { ...previous, details: [...previous.details, ...entry.details], summary: "Used tools" };
      } else {
        page.push(entry);
      }
    }
    return {
      backend,
      threadId: watchedId,
      fetchedAt: ++sequence,
      threadStatus: activeTurn ? "active" : "idle",
      replay: {
        entries: page,
        messages: page.flatMap((entry) => entry.type === "message"
          ? [{ id: entry.id, role: entry.role, text: entry.text }]
          : []),
        pagination: {
          supportsPagination: true,
          hasPreviousPage: start > 0,
          ...(start > 0 ? { previousCursor: page[0]!.id } : {}),
        },
        threadStatus: activeTurn ? "active" : "idle",
      },
    };
  }

  return {
    entries,
    read,
    get active() { return activeTurn; },
    get updatedAt() { return updatedAt; },
    touch() { updatedAt += 1; },
    start(): AgentEvent[] {
      const id = `turn-${++sequence}`;
      activeTurn = { id, startedAt: sequence };
      const prompt = `user:${id}`;
      entries.push({ type: "message", id: prompt, role: "user", text: `Prompt ${id}`, turn: turnMeta() });
      updatedAt += 1;
      return [
        { backend, notification: { method: "turn/started", params: {
          threadId: watchedId, turn: { id, status: "in_progress", startedAt: activeTurn.startedAt },
        } } },
        { backend, notification: { method: "item/completed", params: {
          threadId: watchedId, turnId: id, item: { id: prompt, type: "userMessage", text: `Prompt ${id}`, content: [] },
        } } },
      ];
    },
    tool(): AgentEvent[] {
      const id = `tool-${++sequence}`;
      const turnId = activeTurn!.id;
      entries.push({
        type: "activity", id, status: "completed",
        summary: "Ran 1 command", turn: turnMeta(),
        details: [{ id, kind: "command", label: "ls", status: "completed", command: { rawCommand: "ls", source: "shell" } }],
      } as AppServerThreadEntry);
      return [
        { backend, notification: { method: "item/started", params: {
          threadId: watchedId, turnId, item: { id, type: "commandExecution", command: "ls", status: "inProgress" },
        } } },
        { backend, notification: { method: "item/completed", params: {
          threadId: watchedId, turnId, item: { id, type: "commandExecution", command: "ls", status: "completed", aggregatedOutput: "" },
        } } },
      ];
    },
    reply(): AgentEvent[] {
      const id = `msg-${++sequence}`;
      const turnId = activeTurn!.id;
      entries.push({ type: "message", id, role: "assistant", text: `Reply ${id}`, turn: turnMeta() });
      return [{ backend, notification: { method: "item/agentMessage/delta", params: {
        threadId: watchedId, turnId, itemId: id, delta: "Reply ",
      } } }, { backend, notification: { method: "item/completed", params: {
        threadId: watchedId, turnId, item: { id, type: "agentMessage", text: `Reply ${id}` },
      } } }];
    },
    steer(): AgentEvent[] {
      const id = `user:steer-${++sequence}`;
      const turnId = activeTurn!.id;
      entries.push({ type: "message", id, role: "user", text: `Steer ${id}`, turn: turnMeta() });
      return [{ backend, notification: { method: "item/completed", params: {
        threadId: watchedId, turnId, item: { id, type: "userMessage", text: `Steer ${id}`, content: [] },
      } } }];
    },
    compact(): AgentEvent[] {
      // Compaction keeps every earlier row in each backend's history and adds
      // one boundary row (apps/desktop/docs/protocol-captures.md#compaction-and-history).
      const raw = `compact-${++sequence}`;
      const turnId = activeTurn!.id;
      const row = (id: string, label: string) => {
        compactionIds.add(id);
        entries.push({
          type: "activity", id, status: "completed",
          summary: "Compacted context", turn: turnMeta(),
          details: [{ id: `${id}:detail`, kind: "read", label, status: "completed" }],
        } as AppServerThreadEntry);
      };
      const item = (method: "item/started" | "item/completed", fields: Record<string, unknown>): AgentEvent => ({
        backend, notification: { method, params: {
          threadId: watchedId, turnId, item: { type: "contextCompaction", ...fields },
        } } as AgentEvent["notification"],
      });
      if (backend === "claude") {
        // PwrAgent's own transcript stores the row under the item's id, and
        // `thread/compacted` carries that same id.
        const id = `notice:${raw}`;
        const label = "100 tokens summarized";
        row(id, label);
        return [item("item/completed", { id, text: label }), { backend, notification: {
          method: "thread/compacted", params: { threadId: watchedId, itemId: id },
        } }];
      }
      if (backend === "codex") {
        // Codex reads name the row after the item. Codex 0.173.0 no longer
        // sends the deprecated `thread/compacted`; older builds still do.
        row(`context-compaction-${raw}`, "Older context was summarized");
        return [
          item("item/started", { id: raw }),
          item("item/completed", { id: raw }),
          { backend, notification: { method: "thread/compacted", params: { threadId: watchedId } } },
        ];
      }
      // An ACP v2 `compaction_update`, mapped by `acpLiveUpdateNotifications`;
      // the session normalizer stores the row under the same id.
      const id = `acp-compaction:${watchedId}:${raw}`;
      const summary = "Kept the open tasks";
      row(id, summary);
      return [
        item("item/started", { id, status: "in_progress", title: "Compacting context" }),
        item("item/completed", { id, status: "completed", title: "Compacted context", summary }),
        { backend, notification: { method: "thread/compacted", params: { threadId: watchedId, itemId: id } } },
      ];
    },
    rewind(): AgentEvent[] {
      // A rewind removes the latest turn from the owner's history.
      const turnId = entries.at(-1)?.turn?.id;
      if (!turnId) return [];
      entries.splice(entries.findIndex((entry) => entry.turn?.id === turnId));
      updatedAt += 1;
      return [{ backend, notification: { method: "thread/rewound", params: {
        threadId: watchedId, updatedAt,
      } } }];
    },
    complete(): AgentEvent[] {
      const turn = activeTurn!;
      const completedAt = ++sequence;
      for (const entry of entries) {
        if (entry.turn?.id === turn.id) {
          entry.turn = { id: turn.id, status: "completed", startedAt: turn.startedAt, completedAt };
        }
      }
      activeTurn = undefined;
      updatedAt += 1;
      return [{ backend, notification: { method: "turn/completed", params: {
        threadId: watchedId, turnId: turn.id,
        turn: { id: turn.id, status: "completed", startedAt: turn.startedAt, completedAt, output: [] },
      } } }];
    },
  };
}

type Scenario = Command[];

async function replay(commands: Scenario, backend: Backend = "claude") {
  const owner = makeOwner(backend);
  const pendingReads: Array<() => void> = [];
  let emit: (event: AgentEvent) => void = () => { throw new Error("missing subscription"); };
  const desktopApi: DesktopApi = {
    onAgentEvent: (listener) => { emit = listener; return () => undefined; },
    readThread: (request) => new Promise((resolve) => {
      // The owner answers with its state at read time, after a delay the
      // model controls, so a read can race live events.
      const response = owner.read(request);
      pendingReads.push(() => resolve(response));
    }),
  };
  let selected: "watched" | number = "watched";
  const props = () => ({
    thread: selected === "watched"
      ? summary(watchedId, owner.updatedAt, backend)
      : summary(`${otherId}-${selected}`, 1, backend),
  });
  const hook = renderHook(
    ({ thread }) => useThreadSessionState({ desktopApi, thread, initialHistoryLimit: HISTORY_LIMIT }),
    { initialProps: props() },
  );

  async function drainReads() {
    for (let attempt = 0; attempt < 20; attempt++) {
      await act(async () => {});
      const reads = pendingReads.splice(0);
      if (reads.length === 0) return;
      await act(async () => { for (const finish of reads) finish(); });
    }
    throw new Error("Thread reads did not settle");
  }

  async function check(label: string) {
    await drainReads();
    if (selected !== "watched") return;
    // The first page holds the latest turns; older pages load on demand.
    const turnIds = [...new Set(owner.entries.map((entry) => entry.turn!.id))].slice(-HISTORY_LIMIT);
    // Compaction rows belong to the transcript like its messages.
    const expected = owner.entries
      .filter((entry) => (entry.type === "message" || isCompaction(entry))
        && turnIds.includes(entry.turn!.id))
      .map((entry) => entry.id);
    const visible = new Set(hook.result.current.entries.map((entry) => entry.id));
    expect({ label, missing: expected.filter((id) => !visible.has(id)) }).toEqual({ label, missing: [] });
  }

  try {
    await drainReads();
    let turns = 0;
    for (const [step, cmd] of commands.entries()) {
      const label = `${step}: ${cmd.kind}`;
      let events: AgentEvent[] = [];
      if (cmd.kind === "select") {
        selected = cmd.target;
        hook.rerender(props());
      } else if (cmd.kind === "start") {
        if (owner.active || turns >= 9) continue;
        turns += 1;
        events = owner.start();
      } else if (cmd.kind === "burst") {
        if (!owner.active) continue;
        // A long agentic turn alternates tools and short replies, which pushes
        // the transcript past the settled-prefix retirement threshold.
        for (let index = 0; index < 20; index++) events.push(...owner.tool(), ...owner.reply());
      } else if (cmd.kind === "rewind") {
        if (owner.active) continue;
        events = owner.rewind();
      } else if (cmd.kind === "tool" || cmd.kind === "reply" || cmd.kind === "steer"
        || cmd.kind === "compact" || cmd.kind === "complete") {
        if (!owner.active) continue;
        events = owner[cmd.kind]();
      } else if (cmd.kind === "navigationRefresh") {
        owner.touch();
        hook.rerender(props());
      } else {
        await check(label);
        continue;
      }
      const shownBefore = hook.result.current.entries.map((entry) => entry.id);
      for (const event of events) act(() => emit(event));
      if (cmd.kind === "compact" && selected === "watched") {
        // Compaction appends a row to a transcript that keeps every earlier
        // one, so nothing on screen should drop out, even briefly, and the
        // new row shows at once rather than when the turn ends.
        const shown = new Set(hook.result.current.entries.map((entry) => entry.id));
        expect({
          label,
          dropped: shownBefore.filter((id) => !shown.has(id)),
          compaction: shown.has(owner.entries.at(-1)!.id),
        }).toEqual({ label, dropped: [], compaction: true });
      }
      if (cmd.kind === "complete" || cmd.kind === "start" || cmd.kind === "rewind") hook.rerender(props());
    }
    await check("final");
  } finally {
    hook.unmount();
  }
}

// Thread 8409b6ff: Claude auto-compacted while the operator viewed another
// thread. Live rows rebuilt the transcript before any read, and returning
// mid-turn showed only those rows until the turn completed.
it.each(backends)("restores history after a %s compaction while another thread was selected", (backend) => replay([
  { kind: "start" },
  { kind: "select", target: 0 },
  { kind: "compact" },
  { kind: "burst" },
  { kind: "select", target: "watched" },
  { kind: "burst" },
], backend));

// Compaction used to discard the transcript and the running turn, so the
// thread went blank until a fresh read landed.
it.each(backends)("keeps the transcript on screen when %s compacts mid-turn", (backend) => replay([
  { kind: "start" },
  { kind: "burst" },
  { kind: "compact" },
], backend));

// Found by the property below. A read that left before the compaction cannot
// carry its row, but once the next turn started, the finished turn's row was
// taken as settled and dropped until a later read.
it.each(backends)("keeps a finished turn's %s compaction row while an earlier read is pending", (backend) => replay([
  { kind: "navigationRefresh" },
  { kind: "start" },
  { kind: "compact" },
  { kind: "complete" },
  { kind: "start" },
  { kind: "read" },
], backend));

// A rewind still resets the transcript. Returning mid-turn must reread it
// rather than show only the rows streamed since, until the turn completes.
it("restores history after a rewind while another thread was selected", () => replay([
  { kind: "start" },
  { kind: "burst" },
  { kind: "complete" },
  { kind: "start" },
  { kind: "complete" },
  { kind: "select", target: 0 },
  { kind: "rewind" },
  { kind: "start" },
  { kind: "burst" },
  { kind: "select", target: "watched" },
  { kind: "burst" },
], "codex"));

// The live compaction row outlived its turn only until the next turn's prompt
// landed ahead of a read issued before the compaction; pruning then took the
// row for one that read already covered.
it("keeps a live compaction row after a later turn starts", () => replay([
  { kind: "start" },
  { kind: "complete" },
  { kind: "start" },
  { kind: "compact" },
  { kind: "complete" },
  { kind: "start" },
  { kind: "reply" },
]));

// The same pruning defect, reached from the first turn: a read captured before
// the compaction settled during the next turn, and pruning took the live
// compaction row for one that read already covered.
it("keeps a live compaction row through a read in the next turn", () => replay([
  { kind: "navigationRefresh" },
  { kind: "start" },
  { kind: "compact" },
  { kind: "complete" },
  { kind: "start" },
  { kind: "read" },
  { kind: "complete" },
]));

it("agrees with the owner's messages after returning to a thread", async () => {
  // This renders the real hook, so CI keeps it at the heavy-fixture budget.
  // Raise numRuns locally (500 passed) to search wider.
  await fc.assert(fc.asyncProperty(
    fc.constantFrom(...backends),
    fc.array(command, { minLength: 1, maxLength: 60, size: "max" }),
    (backend, commands) => replay(commands, backend),
  ), {
    numRuns: 5,
  });
});
