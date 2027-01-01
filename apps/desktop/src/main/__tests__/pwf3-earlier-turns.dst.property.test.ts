import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { PWF3_EARLIER_TURNS_VERSION, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { HistoryProjection, type HistoryRequest } from "../app-server/pwf3-history-projection";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { DesktopRemoteBackend, type DesktopNativeClient } from "../federation/pwf3-desktop-engine";
import { createDesktopHistoryAdapter } from "../federation/pwf3-desktop-history-adapter";
import { createHistoryJournal } from "../federation/pwf3-history-journal";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const THREAD = { backend: "codex" as const, threadId: "t" };
type Turn = { id: string; running: boolean; rows: string[]; started: string[] };
type Op =
  | { kind: "row" | "lateRow" | "lateUsage" | "lateStart"; turn: number }
  | { kind: "next" }
  | { kind: "rewind" }
  | { kind: "read"; limit: number };

// The owner's journal, history adapter and page projection, and the viewer's
// reader, are the real ones. Only the provider and the wire are modeled.
function world(schedule: <T>(label: string, run: () => T) => Promise<T>) {
  let turns: Turn[] = [0, 1, 2].map(index => ({ id: `turn-${index}`, running: index === 2, rows: ["ask"], started: [] }));
  let active: string | undefined = "turn-2";
  let counter = 0;
  let turnsSent = 0;
  const journal = createHistoryJournal(() => active);
  const emit = (method: string, params: object) =>
    journal.record(THREAD.backend, { method, params: { threadId: THREAD.threadId, ...params } } as AgentEvent["notification"]);

  function entries(): AppServerThreadEntry[] {
    return turns.flatMap(({ id, running, rows, started }) => {
      const turn = running ? { id, status: "in_progress" as const, startedAt: 1 } : { id, status: "completed" as const, startedAt: 1, completedAt: 2 };
      return [...rows.map((row): AppServerThreadEntry => ({
        type: "activity", id: `${id}:${row}`, summary: row, status: "completed", createdAt: 1, details: [], turn,
      })), ...started.map((row): AppServerThreadEntry => ({
        type: "activity", id: `${id}:${row}`, summary: row, status: "in_progress", createdAt: 1, details: [], turn,
      }))];
    });
  }
  // A provider answers with its rows as they were at one moment of the call.
  async function readThread(): Promise<AppServerReadThreadResponse> {
    const rows = await schedule("provider reads", entries);
    return schedule("provider answers", () => ({
      ...THREAD, fetchedAt: 0, replay: { entries: rows, messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
  }
  const registry = { readThread, getActiveTurnForThread: () => active ? { ...THREAD, turnId: active } : undefined };
  const capture = createDesktopHistoryAdapter({
    registry: registry as never, cursor: journal.cursor, earlierRevision: journal.earlierRevision, visible: () => true,
  })("viewer")!.capture;
  // Four rows to a page, so edits also land between the pages of one read.
  const projection = new HistoryProjection(capture, undefined, 4);
  const signal = new AbortController().signal;

  function viewer(threadsVersion: number) {
    const client = {
      peer: "owner", desktopHistory: true, threadsVersion, sessionSignal: new AbortController().signal,
      shareRead: <T>(_request: unknown, run: () => Promise<T>) => run(),
      history: {
        async read(request: HistoryRequest) {
          await schedule("request travels", () => undefined);
          const page = await projection.read(request, signal);
          if (page.ok) turnsSent += page.value.turns.length;
          return schedule("page travels", () => page);
        },
      },
      transfers: { transcriptMedia: vi.fn() },
    } as unknown as DesktopNativeClient;
    return new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
      localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: vi.fn(),
    }));
  }

  // An owner stores a change before it reports it.
  async function change(op: Exclude<Op, { kind: "read" }>) {
    counter += 1;
    const latest = turns.at(-1)!;
    const edit = (id: string, update: (turn: Turn) => Partial<Turn>) => {
      turns = turns.map(turn => turn.id === id ? { ...turn, ...update(turn) } : turn);
    };
    const report = (method: string, params: object, commit?: () => void) => schedule(`reports ${method}`, () => {
      commit?.();
      emit(method, params);
    });
    if (op.kind === "next") {
      edit(latest.id, () => ({ running: false }));
      await report("turn/completed", { turnId: latest.id }, () => { active = undefined; });
      const id = `turn-${counter + 2}`;
      turns = [...turns, { id, running: true, rows: ["ask"], started: [] }];
      await report("turn/started", { turn: { id } }, () => { active = id; });
    } else if (op.kind === "rewind") {
      if (turns.length < 3) return;
      turns = turns.slice(0, -1);
      await report("thread/rewound", {}, () => { active = undefined; });
    } else if (op.kind === "row") {
      if (!latest.running) return;
      edit(latest.id, turn => ({ rows: [...turn.rows, `row ${counter}`] }));
      await report("item/completed", { turnId: latest.id });
    } else {
      const { id, running } = turns[op.turn % turns.length]!;
      if (running) return;
      if (op.kind === "lateStart") {
        edit(id, turn => ({ started: [...turn.started, `started ${counter}`] }));
        return report("item/started", { turnId: id });
      }
      edit(id, turn => ({ rows: [...turn.rows, `late ${counter}`] }));
      await report(op.kind === "lateRow" ? "item/completed" : "thread/usageActivity/recorded", { turnId: id });
    }
  }
  return { change, viewer, sent: () => turnsSent, resetSent: () => { turnsSent = 0; } };
}

const labels = ({ replay }: AppServerReadThreadResponse) => replay.entries.map(entry => entry.id);
const lostRace = (error: unknown) => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code !== E.ERR_CONFLICT && code !== E.ERR_CURSOR_EXPIRED) throw error;
};

/** Whatever the timing of edits and reads, a reader that kept its page ends up with what a new reader sees. */
async function replay(ops: Op[], scheduler: fc.Scheduler) {
  let live = false;
  const owner = world((label, run) => live ? scheduler.schedule(Promise.resolve(), label).then(run) : Promise.resolve().then(run));
  const kept = owner.viewer(PWF3_EARLIER_TURNS_VERSION);
  await kept.readThread({ ...THREAD, limit: 20 });
  live = true;
  let changes = Promise.resolve();
  const work = ops.map(op => {
    if (op.kind === "read") {
      return scheduler.schedule(Promise.resolve(), "read starts")
        .then(() => kept.readThread({ ...THREAD, limit: op.limit })).then(() => undefined, lostRace);
    }
    // One provider reports its own changes in order.
    return changes = changes.then(() => owner.change(op));
  });
  let done = false;
  const all = Promise.all(work).then(
    () => ({ ok: true as const }),
    error => ({ ok: false as const, error }),
  ).finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done, 4_000);
  const settled = await all;
  if (!settled.ok) throw settled.error;
  live = false;
  for (const limit of [2, 20]) {
    const fresh = await owner.viewer(PWF3_EARLIER_TURNS_VERSION - 1).readThread({ ...THREAD, limit });
    expect(labels(await kept.readThread({ ...THREAD, limit }))).toEqual(labels(fresh));
  }
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), limit: fc.constantFrom(1, 2, 20) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("row" as const, "lateRow" as const, "lateUsage" as const, "lateStart" as const), turn: fc.nat({ max: 5 }) }) },
  { weight: 1, arbitrary: fc.constantFrom<Op>({ kind: "next" }, { kind: "rewind" }) },
);

it("never keeps a stale earlier turn, whenever an edit lands during a read", async () => {
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 2, maxLength: 12, size: "max" }), fc.scheduler(), replay), {
    numRuns: dstRunCount(40),
  });
});

// Pinned DST counterexample (seed -1853582415, path 13:2:0:5:9:17:28:28:28:28):
// a multi-page latest read fetches page 1 anchored on the running turn, a rewind
// removes that turn before page 2 arrives, and page 2 gets ERR_ANCHOR_NOT_FOUND
// for the internal continuation anchor.
it("counterexample: retries cleanly when a rewind removes a multi-page continuation anchor", async () => {
  const ops: Op[] = [
    { kind: "lateStart", turn: 4 },
    { kind: "read", limit: 1 },
    { kind: "lateRow", turn: 1 },
    { kind: "read", limit: 20 },
    { kind: "lateStart", turn: 4 },
    { kind: "lateRow", turn: 4 },
    { kind: "row", turn: 0 },
    { kind: "rewind" },
  ];
  const order = [2, 3, 4, 1, 6, 8, 5, 10, 7, 9, 12, 11, 13, 14, 16, 17, 18, 15, 21, 19, 20, 22, 23, 24];
  await replay(ops, fc.schedulerFor([
    ...order,
    ...Array.from({ length: 64 }, (_, index) => order.length + index + 1),
  ]));
});
