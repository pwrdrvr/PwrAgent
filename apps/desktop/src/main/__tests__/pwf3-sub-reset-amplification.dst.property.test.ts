import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams, subscriptionMethod } from "@pwragent/federation/pwf3-transport/subscriptions";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationInstanceId } from "@pwragent/shared/contracts/federation";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { PWF3_EARLIER_TURNS_VERSION, Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, validatePwf3StreamItem, type ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import type { HistoryWindow } from "../app-server/pwf3-history-projection";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { DesktopRemoteBackend, type DesktopNativeClient } from "../federation/pwf3-desktop-engine";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import { NativeEventSubscriptionManager } from "../federation/pwf3-desktop-remote-services";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { entrySegments } from "../federation/pwf3-history-entry";
import { createHistoryJournal } from "../federation/pwf3-history-journal";
import { dstRunCount } from "./helpers/dst-kit";

const { SUB_OPEN, SUB_RESET, EVENT_BATCH } = Pwf3FrameType.EventStream;
const THREAD = { backend: "claude" as const, threadId: "t-amp-1" };

function createPublisherHarness() {
  const abort = new AbortController();
  const server = new NativeSubscriptionServer({
    localId: "owner",
    authorize: (_, path) => ({ caller: path[0]!, grants: 8191n }),
  });
  const publisher = createDesktopEventPublisher({
    owner: "owner",
    server,
    authorized: () => true,
  });

  async function watch(resume: ReplayCursor) {
    const frames: Pwf3Frame[] = [];
    const session = {
      peer: "viewer",
      role: PeerRole.owner,
      peerRole: PeerRole.client,
      receiveScopes: 8191n,
      features: 0xffffn,
      signal: abort.signal,
      send(frame: Pwf3Frame) {
        frames.push(frame);
      },
      async sendStream(frame: Pwf3Frame) {
        frames.push(frame);
      },
    } as unknown as Session;
    const params = openParams({ subId: 1, topic: "thread", scope: THREAD, resume });
    await server.handle(eventFrame(SUB_OPEN, params), abort.signal, session);
    return {
      frames,
      resetCount: () => frames.filter((frame) => frame.frameType === SUB_RESET).length,
      batches: (): Array<{ events: Array<{ turnId: string; status?: string }> }> =>
        frames
          .filter((frame) => frame.frameType === EVENT_BATCH)
          .map((frame) =>
            validatePwf3StreamItem(subscriptionMethod("thread"), params, eventFields(frame), session.features) as {
              events: Array<{ turnId: string; status?: string }>;
            },
          ),
    };
  }

  return { publisher, watch, abort };
}

interface TurnSpec {
  turnId: string;
  entries: AppServerThreadEntry[];
}

// The owner's real journal, fed the events its backend reports.
function makeJournal(turns: readonly TurnSpec[]) {
  const running = () => {
    const latest = turns.at(-1);
    return latest?.entries.some((entry) => entry.turn?.status === "in_progress") ? latest.turnId : undefined;
  };
  const journal = createHistoryJournal(running);
  const report = (method: string, params: object = {}) => journal.record(
    THREAD.backend,
    { method, params: { threadId: THREAD.threadId, ...params } } as AgentEvent["notification"],
  );
  return {
    running,
    report,
    snapshot: () => journal.cursor(THREAD),
    earlierRevision: () => journal.earlierRevision(THREAD),
  };
}

/** What Claude does when a finished task's files arrive after the row settled. */
function addLateFiles(turn: TurnSpec, uri: string) {
  turn.entries = turn.entries.map((entry) => entry.type === "activity"
    ? {
        ...entry,
        details: entry.details.map((detail) => ({
          ...detail,
          outputFiles: [{ kind: "resource" as const, server: "reports", name: "Summary", uri }],
        })),
      }
    : entry);
}

function makeNativeReadClient(
  turnsSource: () => readonly TurnSpec[],
  snapshotSource: () => ReplayCursor,
  earlierRevision?: () => ReplayCursor,
) {
  let historyReadCalls = 0;
  let turnsTransferred = 0;
  const sessionAbort = new AbortController();
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "viewer",
    remoteInstanceId: "owner",
    sendEnvelope: vi.fn(),
  });
  const client = {
    peer: "owner",
    desktopHistory: true,
    threadsVersion: earlierRevision ? PWF3_EARLIER_TURNS_VERSION : PWF3_EARLIER_TURNS_VERSION - 1,
    sessionSignal: sessionAbort.signal,
    shareRead: <T>(_request: unknown, run: () => Promise<T>) => run(),
    history: {
      async read(request: { limit: number; beforeTurnId?: string; desktop?: boolean; earlierRevision?: true }) {
        historyReadCalls += 1;
        // An older owner refuses a field it does not know.
        if (request.earlierRevision && !earlierRevision) throw new Error("Unexpected revision request");
        const all = turnsSource();
        const end = request.beforeTurnId
          ? all.findIndex((turn) => turn.turnId === request.beforeTurnId)
          : all.length;
        const clampedEnd = end < 0 ? 0 : end;
        const start = Math.max(0, clampedEnd - request.limit);
        const slice = all.slice(start, clampedEnd);
        turnsTransferred += slice.length;
        const page: HistoryWindow = {
          snapshot: snapshotSource(),
          turns: slice.map((turn) => ({
            turnId: turn.turnId,
            items: turn.entries.flatMap((entry) => entrySegments(entry)),
          })),
          ...(start > 0 ? { earlierTurnId: slice[0]?.turnId } : {}),
          ...(request.earlierRevision && { earlierRevision: earlierRevision?.() }),
        };
        return { ok: true as const, value: page };
      },
    },
    transfers: {
      transcriptMedia: vi.fn(),
    },
  } as unknown as DesktopNativeClient;

  const backend = new DesktopRemoteBackend(() => client, () => [], rpc);
  return {
    backend,
    client,
    sessionAbort,
    counters: () => ({ historyReadCalls, turnsTransferred }),
    resetCounters: () => {
      historyReadCalls = 0;
      turnsTransferred = 0;
    },
  };
}

function makeTurn(index: number, status: "completed" | "in_progress", toolCount = 0): TurnSpec {
  const turnId = `turn-${index}`;
  const turn = status === "completed"
    ? { id: turnId, status: "completed" as const, startedAt: index * 1_000, completedAt: index * 1_000 + 500 }
    : { id: turnId, status: "in_progress" as const, startedAt: index * 1_000 };
  const entries: AppServerThreadEntry[] = [
    {
      type: "message",
      id: `user:${turnId}`,
      role: "user",
      text: `Prompt ${index}`,
      createdAt: index * 1_000,
      turn,
    },
  ];
  for (let tool = 0; tool < toolCount; tool += 1) {
    entries.push({
      type: "activity",
      id: `tool:${turnId}:${tool}`,
      summary: `Ran tool ${tool}`,
      status: "completed",
      createdAt: index * 1_000 + 10 + tool,
      details: [{ id: `tool:${turnId}:${tool}`, kind: "command", label: `cmd ${tool}`, status: "completed" }],
      turn,
    });
  }
  if (status === "completed") {
    entries.push({
      type: "message",
      id: `assistant:${turnId}`,
      role: "assistant",
      text: `Answer ${index}`,
      createdAt: index * 1_000 + 500,
      turn,
    });
  }
  return { turnId, entries };
}

describe("PWFv3 SUB_RESET amplification controlled scaling probes (K = 5, 10, 20)", () => {
  it("coalesces mid-turn tool item/completed rotations to O(1) across K = 5, 10, 20 tool calls", async () => {
    vi.useFakeTimers();
    try {
      const resetsByK: number[] = [];
      for (const toolCount of [5, 10, 20]) {
        vi.setSystemTime(1_700_000_000_000);
        const { publisher, watch, abort } = createPublisherHarness();
        const feed = publisher.thread("viewer", THREAD, abort.signal);
        let receiver = await watch(feed.cursor());
        let totalResets = 0;
        const reattachIfReset = async () => {
          const count = receiver.resetCount();
          if (count > 0) {
            totalResets += count;
            receiver = await watch(feed.cursor());
          }
        };

        publisher.agent("viewer", {
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: THREAD.threadId, turn: { id: "turn-burst" } },
          },
        });
        await reattachIfReset();

        // Simulate a burst of K tool completions spaced 20ms apart within a single turn.
        for (let i = 0; i < toolCount; i += 1) {
          publisher.agent("viewer", {
            backend: "claude",
            notification: {
              method: "item/completed",
              params: {
                threadId: THREAD.threadId,
                turnId: "turn-burst",
                item: { id: `tool-${i}`, type: "commandExecution", command: `cmd-${i}`, status: "completed" },
              },
            },
          });
          await reattachIfReset();
          vi.advanceTimersByTime(20);
          await reattachIfReset();
        }

        // Stream final answer and complete the turn.
        publisher.agent("viewer", {
          backend: "claude",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: THREAD.threadId, turnId: "turn-burst", itemId: "msg-final", delta: "Done." },
          },
        });
        publisher.agent("viewer", {
          backend: "claude",
          notification: {
            method: "turn/completed",
            params: {
              threadId: THREAD.threadId,
              turnId: "turn-burst",
              turn: { id: "turn-burst", status: "completed", output: [{ type: "text", text: "Done." }] },
            },
          },
        });
        await reattachIfReset();
        // Advance timers after turn completion to ensure no stray delayed reset fires.
        vi.advanceTimersByTime(2_000);
        await reattachIfReset();

        resetsByK.push(totalResets);
        publisher.dispose();
        abort.abort();
      }

      // Bounded O(1) resets per burst (1 leading + 1 flush at turn completion),
      // instead of O(K) = [5, 10, 20].
      expect(resetsByK[0]).toBeLessThanOrEqual(2);
      expect(resetsByK[1]).toBeLessThanOrEqual(2);
      expect(resetsByK[2]).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("transfers O(K + page_size) turns instead of O(K * page_size) when the owner confirms earlier turns, across K = 5, 10, 20 spaced mid-turn refreshes on a 20-turn thread (confirms %s)", async (confirms) => {
    const pageSize = 20;
    const transferredByK: number[] = [];

    for (const toolCount of [5, 10, 20]) {
      const turns: TurnSpec[] = Array.from({ length: pageSize - 1 }, (_, i) => makeTurn(i, "completed"));
      turns.push(makeTurn(pageSize - 1, "in_progress", 0));

      const journal = makeJournal(turns);
      const harness = makeNativeReadClient(() => turns, journal.snapshot, confirms ? journal.earlierRevision : undefined);
      // Initial cold hydration loads the 20-turn page.
      const initial = await harness.backend.readThread({ ...THREAD, limit: pageSize });
      expect(initial.replay.entries).toHaveLength((pageSize - 1) * 2 + 1);
      expect(initial.threadStatus).toBe("active");
      harness.resetCounters();

      // Simulate K spaced tool-call refreshes (every refresh hits readThread(limit: 20)).
      for (let tool = 1; tool <= toolCount; tool += 1) {
        turns[turns.length - 1] = makeTurn(pageSize - 1, "in_progress", tool);
        journal.report("item/completed", { turnId: `turn-${pageSize - 1}` });
        journal.report("thread/status/changed");
        const refreshed = await harness.backend.readThread({ ...THREAD, limit: pageSize });
        expect(refreshed.threadStatus).toBe("active");
        expect(refreshed.replay.entries.at(-1)?.id).toBe(`tool:turn-${pageSize - 1}:${tool - 1}`);
      }
      expect(harness.counters().turnsTransferred).toBe(confirms ? toolCount : toolCount * pageSize);
      // The turn-completion refresh probes once, then rereads the full page.
      turns[turns.length - 1] = makeTurn(pageSize - 1, "completed", toolCount);
      journal.report("turn/completed", { turnId: `turn-${pageSize - 1}` });
      const completed = await harness.backend.readThread({ ...THREAD, limit: pageSize });
      expect(completed.threadStatus).toBe("idle");
      expect(completed.replay.entries.at(-1)?.id).toBe(`assistant:turn-${pageSize - 1}`);

      transferredByK.push(harness.counters().turnsTransferred);
    }

    // Exactly 1 turn per mid-turn refresh, plus one probe and one page for
    // completion, eliminating the * page_size (20x) multiplier. An older owner
    // cannot confirm the earlier turns, so its viewer rereads each page.
    expect(transferredByK).toEqual(confirms ? [26, 31, 41] : [120, 220, 420]);
  });

  it("scopes NativeEventSubscriptionManager resets to the reset thread without triggering peer-wide navigation or cross-thread invalidations", () => {
    const peerId = "owner-m4" as FederationInstanceId;
    const events: AgentEvent[] = [];
    let streamClearedCount = 0;
    const manager = new NativeEventSubscriptionManager({
      onStreamReady: () => undefined,
      onStreamCleared: () => { streamClearedCount += 1; },
      onEvent: (event) => events.push(event),
    });
    const retainedThreads = [
      { backend: "claude" as const, threadId: "thread-a" },
      { backend: "claude" as const, threadId: "thread-b" },
      { backend: "codex" as const, threadId: "thread-c" },
    ];
    let installA: (() => void) | undefined;
    manager.sync(
      peerId,
      {
        subscribeThread(key, _changed, _failed, install) {
          if (key.threadId === "thread-a") installA = install;
          return { suspend: () => undefined, resume: async () => undefined };
        },
      },
      {
        eventClasses: new Set(["transcript"]),
        threadSelection: { kind: "threads", threads: [retainedThreads[0]!] },
      },
    );

    installA?.();
    for (const resetCount of [5, 10, 20]) {
      resetPwf3Telemetry();
      events.length = 0;
      for (let i = 0; i < resetCount; i += 1) installA?.();
      expect(events).toHaveLength(resetCount);
      expect(snapshotPwf3Telemetry().history).toEqual({ "viewer.reset": resetCount });

      let navInvalidations = 0;
      let unrelatedThreadInvalidations = 0;
      for (const event of events) {
        if (event.notification.method !== "federation/eventStream/changed") continue;
        if (navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params)) {
          navInvalidations += 1;
        }
        expect(event.notification.params.navigationContinuous).toBe(true);
        expect(event.notification.params.fullNavigationContinuous).toBe(true);
        expect(event.notification.params.threadId).toBe("thread-a");
        for (const other of retainedThreads.slice(1)) {
          const matchesOther =
            !event.notification.params.threadId
            || (event.backend === other.backend && event.notification.params.threadId === other.threadId);
          if (matchesOther) unrelatedThreadInvalidations += 1;
        }
      }
      expect(navInvalidations).toBe(0);
      expect(unrelatedThreadInvalidations).toBe(0);
      expect(streamClearedCount).toBe(0);
    }
    manager.clearAll();
    expect(streamClearedCount).toBe(1);
  });
});

describe("Incremental readNativeThread differential oracle MBT", () => {
  type HistoryOp =
    | { kind: "startTurn"; inProgressTaskInEarlier: boolean }
    | { kind: "appendTool" }
    | { kind: "finishTurn"; status: "completed" | "failed" | "cancelled" }
    | { kind: "rewind"; dropCount: number }
    | { kind: "completeEarlierTask" }
    | { kind: "lateFiles"; turn: number }
    | { kind: "read"; limit: number };

  const historyOpArb: fc.Arbitrary<HistoryOp> = fc.oneof(
    fc.record({ kind: fc.constant("startTurn" as const), inProgressTaskInEarlier: fc.boolean() }),
    fc.constant({ kind: "appendTool" as const }),
    fc.record({
      kind: fc.constant("finishTurn" as const),
      status: fc.constantFrom("completed" as const, "failed" as const, "cancelled" as const),
    }),
    fc.record({ kind: fc.constant("rewind" as const), dropCount: fc.integer({ min: 1, max: 3 }) }),
    fc.constant({ kind: "completeEarlierTask" as const }),
    fc.record({ kind: fc.constant("lateFiles" as const), turn: fc.nat({ max: 5 }) }),
    fc.record({ kind: fc.constant("read" as const), limit: fc.constantFrom(1, 2, 4, 10) }),
  );

  it("always matches a fresh uncached readNativeThread across tool appends, completions, new turns, rewinds, outliving tasks, and late edits to settled turns", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(historyOpArb, { minLength: 4, maxLength: 24, size: "max" }),
        fc.boolean(),
        async (ops, confirms) => {
          let turnCounter = 0;
          let toolCounter = 0;
          let fileCounter = 0;
          const turns: TurnSpec[] = [makeTurn(turnCounter++, "completed", 1)];
          const journal = makeJournal(turns);
          const cachedHarness = makeNativeReadClient(() => turns, journal.snapshot, confirms ? journal.earlierRevision : undefined);

          for (const op of ops) {
            if (op.kind === "startTurn") {
              const latest = turns.at(-1);
              if (latest && latest.entries.some((e) => e.turn?.status === "in_progress")) continue;
              const newTurn = makeTurn(turnCounter++, "in_progress", 0);
              if (op.inProgressTaskInEarlier && turns.length > 0) {
                const earlier = turns[0]!;
                earlier.entries.push({
                  type: "activity",
                  id: `bg-task:${turnCounter}`,
                  summary: "Background task",
                  status: "in_progress",
                  createdAt: 500,
                  details: [{ id: `bg-task:${turnCounter}`, kind: "command", label: "watch", status: "in_progress" }],
                  turn: earlier.entries[0]?.turn,
                });
              }
              turns.push(newTurn);
              journal.report("turn/started", { turn: { id: newTurn.turnId } });
            } else if (op.kind === "appendTool") {
              const latest = turns.at(-1);
              if (!latest || !latest.entries.some((e) => e.turn?.status === "in_progress")) continue;
              toolCounter += 1;
              latest.entries.push({
                type: "activity",
                id: `tool:${latest.turnId}:${toolCounter}`,
                summary: `Tool ${toolCounter}`,
                status: "completed",
                createdAt: 2_000 + toolCounter,
                details: [{ id: `tool:${latest.turnId}:${toolCounter}`, kind: "command", label: `cmd ${toolCounter}`, status: "completed" }],
                turn: latest.entries[0]?.turn,
              });
              journal.report("item/completed", { turnId: latest.turnId });
            } else if (op.kind === "finishTurn") {
              const latest = turns.at(-1);
              if (!latest || !latest.entries.some((e) => e.turn?.status === "in_progress")) continue;
              const settled = {
                id: latest.turnId,
                status: op.status,
                startedAt: 1_000,
                completedAt: 3_000,
              };
              latest.entries = latest.entries.map((entry) => ({ ...entry, turn: settled }));
              latest.entries.push({
                type: "message",
                id: `assistant:${latest.turnId}`,
                role: "assistant",
                text: `Final ${latest.turnId}`,
                createdAt: 3_000,
                turn: settled,
              });
              journal.report("turn/completed", { turnId: latest.turnId });
            } else if (op.kind === "rewind") {
              if (turns.length <= 1) continue;
              const keep = Math.max(1, turns.length - op.dropCount);
              turns.splice(keep);
              journal.report("thread/rewound");
            } else if (op.kind === "completeEarlierTask") {
              for (const turn of turns.slice(0, -1)) {
                turn.entries = turn.entries.map((entry) =>
                  entry.type === "activity" && entry.status === "in_progress"
                    ? {
                        ...entry,
                        status: "completed",
                        details: entry.details.map((d) => ({ ...d, status: "completed" as const })),
                      }
                    : entry,
                );
                journal.report("item/completed", { turnId: turn.turnId });
              }
            } else if (op.kind === "lateFiles") {
              const turn = turns[op.turn];
              if (!turn || turn.turnId === journal.running()) continue;
              fileCounter += 1;
              addLateFiles(turn, `reports:${fileCounter}`);
              journal.report("item/completed", { turnId: turn.turnId });
            } else {
              const actual = await cachedHarness.backend.readThread({ ...THREAD, limit: op.limit });
              const oracleHarness = makeNativeReadClient(() => turns, journal.snapshot);
              const expected = await oracleHarness.backend.readThread({ ...THREAD, limit: op.limit });
              expect(actual.threadStatus).toBe(expected.threadStatus);
              expect(actual.replay.threadStatus).toBe(expected.replay.threadStatus);
              expect(actual.replay.entries).toEqual(expected.replay.entries);
              expect(actual.replay.messages).toEqual(expected.replay.messages);
              expect(actual.replay.pagination).toEqual(expected.replay.pagination);
            }
          }
        },
      ),
      {
        numRuns: dstRunCount(50),
        examples: [
          // A rewind makes the cached turn the latest again, after an earlier
          // settled turn gained a row. The turn ID alone cannot show that.
          [[
            { kind: "startTurn", inProgressTaskInEarlier: false },
            { kind: "read", limit: 4 },
            { kind: "finishTurn", status: "completed" },
            { kind: "startTurn", inProgressTaskInEarlier: true },
            { kind: "rewind", dropCount: 1 },
            { kind: "read", limit: 4 },
          ], true],
          // A settled turn gains files while a later turn runs.
          [[
            { kind: "startTurn", inProgressTaskInEarlier: false },
            { kind: "read", limit: 4 },
            { kind: "lateFiles", turn: 0 },
            { kind: "read", limit: 4 },
          ], true],
        ],
      },
    );
  });

  it("shows a late edit to a settled turn once the running turn ends", async () => {
    const turns: TurnSpec[] = [makeTurn(0, "completed", 1), makeTurn(1, "in_progress")];
    const journal = makeJournal(turns);
    const cachedHarness = makeNativeReadClient(() => turns, journal.snapshot, journal.earlierRevision);
    await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });

    // Claude adds a finished task's files to the completed row that started
    // it, which can belong to an earlier turn than the running one.
    addLateFiles(turns[0]!, "reports:1");
    journal.report("item/completed", { turnId: "turn-0" });
    turns[1] = makeTurn(1, "completed");
    journal.report("turn/completed", { turnId: "turn-1" });

    const completed = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    const fresh = await makeNativeReadClient(() => turns, journal.snapshot)
      .backend.readThread({ ...THREAD, limit: 10 });
    expect(JSON.stringify(fresh.replay.entries)).toContain("reports:1");
    expect(completed.replay.entries).toEqual(fresh.replay.entries);
  });

  it("shows a late edit to a settled turn while a later turn still runs", async () => {
    const turns: TurnSpec[] = [makeTurn(0, "completed", 1), makeTurn(1, "in_progress")];
    const journal = makeJournal(turns);
    const harness = makeNativeReadClient(() => turns, journal.snapshot, journal.earlierRevision);
    await harness.backend.readThread({ ...THREAD, limit: 10 });

    addLateFiles(turns[0]!, "reports:1");
    journal.report("item/completed", { turnId: "turn-0" });
    turns[1] = makeTurn(1, "in_progress", 1);
    journal.report("item/completed", { turnId: "turn-1" });

    harness.resetCounters();
    const edited = await harness.backend.readThread({ ...THREAD, limit: 10 });
    const fresh = await makeNativeReadClient(() => turns, journal.snapshot).backend.readThread({ ...THREAD, limit: 10 });
    expect(edited.threadStatus).toBe("active");
    expect(JSON.stringify(fresh.replay.entries)).toContain("reports:1");
    expect(edited.replay.entries).toEqual(fresh.replay.entries);
    // One probe, then the page. The next refresh is back to one turn.
    expect(harness.counters().turnsTransferred).toBe(3);
    harness.resetCounters();
    await harness.backend.readThread({ ...THREAD, limit: 10 });
    expect(harness.counters().turnsTransferred).toBe(1);
  });

  it("drops its pages when the connection closes, though its signal is still held", async () => {
    const turns: TurnSpec[] = [makeTurn(0, "completed", 1), makeTurn(1, "in_progress")];
    const journal = makeJournal(turns);
    const harness = makeNativeReadClient(() => turns, journal.snapshot, journal.earlierRevision);
    await harness.backend.readThread({ ...THREAD, limit: 10 });
    harness.sessionAbort.abort();
    harness.resetCounters();
    await harness.backend.readThread({ ...THREAD, limit: 10 });
    expect(harness.counters().turnsTransferred).toBe(2);
  });

  // A sidebar row follows Git, pull requests and goals throughout a turn.
  it.each([3, 6, 12])("sends one turn per read while the thread's sidebar row changes (K = %i)", async (reads) => {
    const turns: TurnSpec[] = [...Array.from({ length: 19 }, (_, index) => makeTurn(index, "completed", 1)), makeTurn(19, "in_progress")];
    const journal = makeJournal(turns);
    const harness = makeNativeReadClient(() => turns, journal.snapshot, journal.earlierRevision);
    await harness.backend.readThread({ ...THREAD, limit: 20 });
    harness.resetCounters();
    for (let read = 0; read < reads; read += 1) {
      journal.report("navigation/invalidated", { sourceMethod: "navigation/threadSummary/updated" });
      journal.report("thread/goal/updated", { goal: null });
      await harness.backend.readThread({ ...THREAD, limit: 20 });
    }
    expect(harness.counters().turnsTransferred).toBe(reads);
  });

  // The transcript, a detached window and an agent's inspection tool read the
  // same running thread with different limits.
  it.each([3, 6, 12])("sends one turn per read when two readers alternate limits (K = %i)", async (reads) => {
    const turns: TurnSpec[] = [...Array.from({ length: 20 }, (_, index) => makeTurn(index, "completed", 1)), makeTurn(20, "in_progress")];
    const journal = makeJournal(turns);
    const harness = makeNativeReadClient(() => turns, journal.snapshot, journal.earlierRevision);
    await harness.backend.readThread({ ...THREAD, limit: 20 });
    harness.resetCounters();
    for (let read = 0; read < reads; read += 1) {
      turns[20] = makeTurn(20, "in_progress", read + 1);
      journal.report("item/completed", { turnId: "turn-20" });
      const limit = read % 2 ? 20 : 5;
      const actual = await harness.backend.readThread({ ...THREAD, limit });
      const fresh = await makeNativeReadClient(() => turns, journal.snapshot).backend.readThread({ ...THREAD, limit });
      expect(actual.replay).toEqual(fresh.replay);
    }
    expect(harness.counters().turnsTransferred).toBe(reads);
  });

  it("recovers cleanly on rewind without duplicating the preceding turn (MBT counterexample)", async () => {
    const turns: TurnSpec[] = [
      makeTurn(0, "completed"),
      makeTurn(1, "completed"),
      makeTurn(2, "in_progress", 0),
    ];
    const journal = makeJournal(turns);
    const cachedHarness = makeNativeReadClient(() => turns, journal.snapshot, journal.earlierRevision);

    const initial = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    expect(initial.threadStatus).toBe("active");
    expect(initial.replay.entries.map((entry) => entry.id)).toEqual([
      "user:turn-0",
      "assistant:turn-0",
      "user:turn-1",
      "assistant:turn-1",
      "user:turn-2",
    ]);

    // Rewind drops the active trailing turn. The next read must miss the
    // cached active-turn prefix and match a fresh uncached read.
    turns.pop();
    journal.report("thread/rewound");

    const afterRewind = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    const oracleHarness = makeNativeReadClient(() => turns, journal.snapshot);
    const expected = await oracleHarness.backend.readThread({ ...THREAD, limit: 10 });

    expect(afterRewind.threadStatus).toBe("idle");
    expect(afterRewind.replay.entries).toEqual(expected.replay.entries);
    expect(afterRewind.replay.pagination).toEqual(expected.replay.pagination);
  });

  it("restarts a clean single-snapshot read on probe miss even when snapshot advances across RTTs", async () => {
    let seq = 1n;
    const turns: TurnSpec[] = [
      makeTurn(0, "completed"),
      makeTurn(1, "completed"),
      makeTurn(2, "in_progress", 0),
    ];
    // Advance snapshot.seq on every history.read RPC to simulate an active
    // streaming turn changing state between RTT 1 (probe) and RTT 2 (fallback).
    const cachedHarness = makeNativeReadClient(() => turns, () => ({ epoch: 1n, seq: seq++ }), () => ({ epoch: 1n, seq: 0n }));

    const initial = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    expect(initial.threadStatus).toBe("active");

    // Previous active turn finishes and a brand-new active turn starts.
    turns[2] = makeTurn(2, "completed", 1);
    turns.push(makeTurn(3, "in_progress", 0));

    const refreshed = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    expect(refreshed.threadStatus).toBe("active");
    expect(refreshed.replay.entries.map((entry) => entry.id)).toEqual([
      "user:turn-0",
      "assistant:turn-0",
      "user:turn-1",
      "assistant:turn-1",
      "user:turn-2",
      "tool:turn-2:0",
      "assistant:turn-2",
      "user:turn-3",
    ]);
  });

  it("does not cache earlier turns whose entries lack terminal turn metadata", async () => {
    let epoch = 1n;
    const turns: TurnSpec[] = [
      {
        turnId: "turn-0",
        entries: [
          {
            type: "message",
            id: "user:turn-0",
            role: "user",
            text: "Metadata-less entry",
            createdAt: 100,
          },
        ],
      },
      makeTurn(1, "in_progress", 0),
    ];
    const cachedHarness = makeNativeReadClient(() => turns, () => ({ epoch, seq: 0n }), () => ({ epoch: 1n, seq: 0n }));

    const initial = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    expect(initial.threadStatus).toBe("active");
    cachedHarness.resetCounters();

    epoch += 1n;
    turns[0]!.entries.push({
      type: "message",
      id: "assistant:turn-0",
      role: "assistant",
      text: "Late update",
      createdAt: 200,
    });
    turns[1] = makeTurn(1, "in_progress", 1);

    const refreshed = await cachedHarness.backend.readThread({ ...THREAD, limit: 10 });
    expect(cachedHarness.counters().turnsTransferred).toBe(2);
    expect(refreshed.replay.entries.some((entry) => entry.id === "assistant:turn-0")).toBe(true);
  });
});

describe("Owner coalesced rotation DST — transcript parity & immediate terminal recovery", () => {
  type PubOp =
    | { kind: "start" }
    | { kind: "delta"; text: string }
    | { kind: "tool" }
    | { kind: "meta" }
    | { kind: "complete"; matchText: boolean }
    | { kind: "fail" }
    | { kind: "cancel" }
    | { kind: "rewind" }
    | { kind: "tick"; ms: number }
    | { kind: "clockJumpBack"; ms: number };

  const pubOpArb: fc.Arbitrary<PubOp> = fc.oneof(
    fc.constant({ kind: "start" as const }),
    fc.record({ kind: fc.constant("delta" as const), text: fc.constantFrom("Hi ", "ok.") }),
    fc.constant({ kind: "tool" as const }),
    fc.constant({ kind: "meta" as const }),
    fc.record({ kind: fc.constant("complete" as const), matchText: fc.boolean() }),
    fc.constant({ kind: "fail" as const }),
    fc.constant({ kind: "cancel" as const }),
    fc.constant({ kind: "rewind" as const }),
    fc.record({ kind: fc.constant("tick" as const), ms: fc.integer({ min: 10, max: 1_200 }) }),
    fc.record({ kind: fc.constant("clockJumpBack" as const), ms: fc.integer({ min: 100, max: 10_000 }) }),
  );

  it("never drops a completed tool or delays terminal turn recovery across arbitrary timings and clock jumps", async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(pubOpArb, { minLength: 3, maxLength: 24, size: "max" }),
          async (ops) => {
            vi.setSystemTime(1_700_000_000_000);
            const { publisher, watch, abort } = createPublisherHarness();
            const feed = publisher.thread("viewer", THREAD, abort.signal);
            let receiver = await watch(feed.cursor());

            let turnSeq = 0;
            let activeTurn: string | undefined;
            let streamedText = "";
            let toolSeq = 0;
            let toolUnseenByViewer = false;

            const observe = async () => {
              const resets = receiver.resetCount();
              if (resets > 0) {
                toolUnseenByViewer = false;
                receiver = await watch(feed.cursor());
              }
            };

            try {
              for (const op of ops) {
                switch (op.kind) {
                  case "start": {
                    if (activeTurn) continue;
                    turnSeq += 1;
                    activeTurn = `t-${turnSeq}`;
                    streamedText = "";
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: "turn/started",
                        params: { threadId: THREAD.threadId, turn: { id: activeTurn } },
                      },
                    });
                    await observe();
                    break;
                  }
                  case "delta": {
                    if (!activeTurn) continue;
                    streamedText += op.text;
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: "item/agentMessage/delta",
                        params: { threadId: THREAD.threadId, turnId: activeTurn, itemId: `m-${turnSeq}`, delta: op.text },
                      },
                    });
                    await observe();
                    break;
                  }
                  case "tool": {
                    if (!activeTurn) continue;
                    toolSeq += 1;
                    toolUnseenByViewer = true;
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: "item/completed",
                        params: {
                          threadId: THREAD.threadId,
                          turnId: activeTurn,
                          item: { id: `tool-${toolSeq}`, type: "commandExecution", command: "ls", status: "completed" },
                        },
                      },
                    });
                    await observe();
                    break;
                  }
                  case "meta": {
                    if (!activeTurn) continue;
                    toolUnseenByViewer = true;
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: "item/transientMessage/updated",
                        params: { threadId: THREAD.threadId, turnId: activeTurn, itemId: "t-msg", text: "Working" },
                      } as AgentEvent["notification"],
                    });
                    await observe();
                    break;
                  }
                  case "complete": {
                    if (!activeTurn) continue;
                    const turnId = activeTurn;
                    activeTurn = undefined;
                    const outputText = op.matchText ? streamedText : `${streamedText}!`;
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: "turn/completed",
                        params: {
                          threadId: THREAD.threadId,
                          turnId,
                          turn: {
                            id: turnId,
                            status: "completed",
                            output: outputText ? [{ type: "text", text: outputText }] : [],
                          },
                        },
                      },
                    });
                    // Invariant 1 (immediate terminal recovery): completion must
                    // notify immediately (either SUB_RESET or terminal EVENT_BATCH),
                    // never waiting for a coalescing timer. Flush microtasks only
                    // (no timer advancement) so async ReplayLog/sendStream drains.
                    const isTerminalDelivered = () =>
                      receiver.resetCount() > 0
                      || receiver.batches().some((batch) =>
                        batch.events.some((event) => event.turnId === turnId && event.status === "completed"),
                      );
                    for (let tick = 0; tick < 256 && !isTerminalDelivered(); tick += 1) {
                      await Promise.resolve();
                    }
                    const hadReset = receiver.resetCount() > 0;
                    const hadTerminalBatch = receiver.batches().some((batch) =>
                      batch.events.some((event) => event.turnId === turnId && event.status === "completed"),
                    );
                    expect(hadReset || hadTerminalBatch).toBe(true);
                    // Invariant 2 (transcript parity): if any tool/meta remained
                    // coalesced, turn/completed MUST have rotated immediately.
                    if (toolUnseenByViewer) expect(hadReset).toBe(true);
                    await observe();
                    expect(toolUnseenByViewer).toBe(false);
                    break;
                  }
                  case "fail":
                  case "cancel": {
                    if (!activeTurn) continue;
                    const turnId = activeTurn;
                    activeTurn = undefined;
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: op.kind === "fail" ? "turn/failed" : "turn/cancelled",
                        params: { threadId: THREAD.threadId, turnId, turn: { id: turnId, status: op.kind === "fail" ? "failed" : "cancelled" } },
                      } as AgentEvent["notification"],
                    });
                    // Terminal failures/cancellations always rotate immediately.
                    expect(receiver.resetCount()).toBeGreaterThan(0);
                    await observe();
                    expect(toolUnseenByViewer).toBe(false);
                    break;
                  }
                  case "rewind": {
                    activeTurn = undefined;
                    publisher.agent("viewer", {
                      backend: "claude",
                      notification: {
                        method: "thread/rewound",
                        params: { threadId: THREAD.threadId },
                      } as AgentEvent["notification"],
                    });
                    expect(receiver.resetCount()).toBeGreaterThan(0);
                    await observe();
                    expect(toolUnseenByViewer).toBe(false);
                    break;
                  }
                  case "tick": {
                    vi.advanceTimersByTime(op.ms);
                    await observe();
                    break;
                  }
                  case "clockJumpBack": {
                    vi.setSystemTime(Date.now() - op.ms);
                    break;
                  }
                }
              }

              // After timers drain, no tool/meta may ever remain unseen.
              vi.advanceTimersByTime(5_000);
              await observe();
              expect(toolUnseenByViewer).toBe(false);
            } finally {
              publisher.dispose();
              abort.abort();
            }
          },
        ),
        { numRuns: dstRunCount(50) },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes a pending coalesced mid-turn rotation when start() replaces an admitted placeholder or starts a new turn", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_700_000_000_000);
      const { publisher, watch, abort } = createPublisherHarness();
      const feed = publisher.thread("viewer", THREAD, abort.signal, `pending:${THREAD.threadId}`);
      let receiver = await watch(feed.cursor());

      // Tool 1 rotates on leading edge; Tool 2 sets pendingMidTurnRotate = true.
      publisher.agent("viewer", {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: THREAD.threadId,
            item: { id: "tool-1", type: "commandExecution", command: "ls", status: "completed" },
          },
        },
      });
      expect(receiver.resetCount()).toBe(1);
      receiver = await watch(feed.cursor());

      vi.advanceTimersByTime(50);
      publisher.agent("viewer", {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: THREAD.threadId,
            item: { id: "tool-2", type: "commandExecution", command: "pwd", status: "completed" },
          },
        },
      });
      expect(receiver.resetCount()).toBe(0);

      // Concrete provider turnId replaces the admitted placeholder -> must flush SUB_RESET immediately.
      publisher.agent("viewer", {
        backend: "claude",
        notification: {
          method: "turn/started",
          params: { threadId: THREAD.threadId, turn: { id: "real-turn-1" } },
        },
      });
      expect(receiver.resetCount()).toBe(1);
      publisher.dispose();
      abort.abort();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears armed mid-turn coalescing timers when the feed detaches via authorization denial or dispose()", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_700_000_000_000);
      let allow = true;
      const abort = new AbortController();
      const server = new NativeSubscriptionServer({
        localId: "owner",
        authorize: (_, path) => ({ caller: path[0]!, grants: 8191n }),
      });
      const publisher = createDesktopEventPublisher({
        owner: "owner",
        server,
        authorized: () => allow,
      });
      const feed = publisher.thread("viewer", THREAD, abort.signal, "t-detach-1");

      // Tool 1 rotates immediately; Tool 2 arms the trailing timer.
      publisher.agent("viewer", {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: THREAD.threadId,
            turnId: "t-detach-1",
            item: { id: "tool-1", type: "commandExecution", command: "ls", status: "completed" },
          },
        },
      });
      vi.advanceTimersByTime(50);
      publisher.agent("viewer", {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: THREAD.threadId,
            turnId: "t-detach-1",
            item: { id: "tool-2", type: "commandExecution", command: "pwd", status: "completed" },
          },
        },
      });
      expect(vi.getTimerCount()).toBe(1);

      // Revoke authorization and emit an event so internal feed.deny() detaches the feed.
      allow = false;
      const cursorBeforeDeny = feed.cursor();
      publisher.agent("viewer", {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: THREAD.threadId,
            turnId: "t-detach-1",
            item: { id: "tool-3", type: "commandExecution", command: "id", status: "completed" },
          },
        },
      });
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(5_000);
      expect(feed.cursor()).toEqual(cursorBeforeDeny);

      publisher.dispose();
      abort.abort();
    } finally {
      vi.useRealTimers();
    }
  });
});
