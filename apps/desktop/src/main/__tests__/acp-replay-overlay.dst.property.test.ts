import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient } from "../acp/acp-client";
import type { AcpRolloutRecord } from "../acp/acp-rollout-store";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type ReplayTurnMode = "normal" | "split" | "swappedSteer" | "omitted";

interface ReplayDstScenario {
  turns: ReplayTurnMode[];
  concurrentLoad: boolean;
  deleteDuringLoad: boolean;
  failLoadOnDelete: boolean;
  clockJumpMs: number;
}

function buildScenarioRecords(
  turns: readonly ReplayTurnMode[],
  baseAt: number,
): {
  records: AcpRolloutRecord[];
  updates: Array<Record<string, unknown>>;
  expectedTurnIds: string[];
  expectedTimestamps: Map<string, number>;
} {
  const records: AcpRolloutRecord[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const expectedTurnIds: string[] = [];
  const expectedTimestamps = new Map<string, number>();
  let ts = baseAt;

  for (const [index, mode] of turns.entries()) {
    const turnId = `dst-turn-${index}`;
    const promptAt = ts;
    ts += 10_000;
    const promptText = `Prompt ${index}\nBody ${index}`;
    records.push({
      type: "update",
      receivedAt: promptAt,
      update: {
        kind: "pwragent_user_prompt",
        turnId,
        prompt: promptText,
        pwragentAntigravityProviderHistory: true,
      },
    });
    if (mode === "swappedSteer") {
      const steerAt = promptAt + 2_000;
      const steerText = `Steer ${index}`;
      records.push({
        type: "update",
        receivedAt: steerAt,
        update: {
          kind: "pwragent_steered_user_prompt",
          turnId,
          messageId: `user:${turnId}:steer:1`,
          prompt: steerText,
          pwragentAntigravityProviderHistory: true,
        },
      });
      records.push({
        type: "update",
        receivedAt: steerAt + 5,
        update: { kind: "turn_finished", turnId },
      });
      expectedTurnIds.push(turnId);
      expectedTimestamps.set(turnId, promptAt);
      updates.push(
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: steerText } },
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${index}` } },
      );
    } else if (mode === "omitted") {
      records.push({
        type: "update",
        receivedAt: promptAt + 3_000,
        update: { kind: "turn_finished", turnId },
      });
    } else if (mode === "split") {
      records.push({
        type: "update",
        receivedAt: promptAt + 3_000,
        update: { kind: "turn_finished", turnId },
      });
      expectedTurnIds.push(turnId);
      expectedTimestamps.set(turnId, promptAt);
      updates.push(
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: `Prompt ${index}` } },
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: `Body ${index}` } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${index}` } },
      );
    } else {
      records.push({
        type: "update",
        receivedAt: promptAt + 3_000,
        update: { kind: "turn_finished", turnId },
      });
      expectedTurnIds.push(turnId);
      expectedTimestamps.set(turnId, promptAt);
      updates.push(
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${index}` } },
      );
    }
  }

  // Always end with two normal anchor turns so even after >4 omitted turns
  // distant resync confirms and restores exact local timestamps.
  for (let tail = 0; tail < 2; tail += 1) {
    const turnId = `dst-tail-${tail}`;
    const promptAt = ts;
    ts += 10_000;
    const promptText = `Tail ${tail}`;
    records.push(
      {
        type: "update",
        receivedAt: promptAt,
        update: {
          kind: "pwragent_user_prompt",
          turnId,
          prompt: promptText,
          pwragentAntigravityProviderHistory: true,
        },
      },
      {
        type: "update",
        receivedAt: promptAt + 3_000,
        update: { kind: "turn_finished", turnId },
      },
    );
    expectedTurnIds.push(turnId);
    expectedTimestamps.set(turnId, promptAt);
    updates.push(
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Tail reply ${tail}` } },
    );
  }

  return { records, updates, expectedTurnIds, expectedTimestamps };
}

async function runReplayDstScenario(
  scheduler: fc.Scheduler,
  scenario: ReplayDstScenario,
): Promise<void> {
  const baseAt = 1_795_600_000_000;
  const reloadAt = 1_798_554_033_000;
  const clock = createSimulatedClock(reloadAt);
  const sessions = new Map<string, AcpSessionMetadata>();
  const store = {
    getSession: (_backendId: AcpSessionMetadata["backendId"], id: string) => sessions.get(id),
    listSessions: () => [...sessions.values()],
    upsertSession: (session: AcpSessionMetadata) => { sessions.set(session.sessionId, session); },
  };
  const sessionId = "dst-replay-session";
  const { records, updates, expectedTurnIds, expectedTimestamps } = buildScenarioRecords(
    scenario.turns,
    baseAt,
  );
  const metadata: AcpSessionMetadata = {
    backendId: "acp:antigravity",
    sessionId,
    cwd: "/tmp/dst-replay",
    title: "DST Replay",
    executionMode: "default",
    status: "idle",
    createdAt: baseAt,
    updatedAt: baseAt + 120_000,
    hasConversationHistory: true,
  };
  store.upsertSession(metadata);

  let loadCalls = 0;
  let deletedOnAgent = false;
  const transport = new FakeAcpAgentTransport({
    initialize: {
      protocolVersion: 1,
      agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {} } },
    },
  });
  const baseRequest = transport.request.bind(transport);
  transport.request = async (method, params, timeoutMs) => {
    if (method === "session/load") {
      if (deletedOnAgent) {
        throw new Error("session not found");
      }
      loadCalls += 1;
      return await scheduler.schedule(Promise.resolve(), `session/load:start:${loadCalls}`).then(async () => {
        for (const [index, update] of updates.entries()) {
          if (index === Math.floor(updates.length / 2) && scenario.clockJumpMs !== 0) {
            clock.jump(scenario.clockJumpMs);
          }
          await scheduler.schedule(Promise.resolve(), `session/update:${index}`);
          transport.emitSessionUpdate(sessionId, update);
        }
        await scheduler.schedule(Promise.resolve(), `session/load:finish:${loadCalls}`);
        if (scenario.deleteDuringLoad && scenario.failLoadOnDelete) {
          throw new Error("session deleted while loading");
        }
        return {};
      });
    }
    if (method === "session/delete") {
      const res = await scheduler.schedule(Promise.resolve({}), "session/delete");
      deletedOnAgent = true;
      return res;
    }
    return await baseRequest(method, params, timeoutMs);
  };

  const client = new AcpAgentClient({
    backendId: "acp:antigravity",
    store,
    transport,
    now: clock.now,
    rolloutStore: {
      appendUpdate() {},
      readUpdates: () => (deletedOnAgent ? [] : records),
      readUpdatesAsync: () => {
        const snapshot = deletedOnAgent ? [] : records;
        return scheduler.schedule(Promise.resolve(snapshot), "rollout:readUpdatesAsync");
      },
    },
  });

  try {
    await client.initialize();
    let doneCount = 0;
    const targetOps = 1 + (scenario.concurrentLoad ? 1 : 0) + (scenario.deleteDuringLoad ? 1 : 0);
    const loadResults: Array<Awaited<ReturnType<AcpAgentClient["loadSession"]>>> = [];
    const loadErrors: unknown[] = [];
    let deleteSucceeded = false;

    void client.loadSession(metadata).then(
      (replay) => { loadResults.push(replay); },
      (error: unknown) => { loadErrors.push(error); },
    ).finally(() => { doneCount += 1; });

    if (scenario.concurrentLoad) {
      void scheduler.schedule(Promise.resolve(), "concurrent:loadSession").then(async () => {
        try {
          loadResults.push(await client.loadSession(metadata));
        } catch (error: unknown) {
          loadErrors.push(error);
        }
      }).finally(() => { doneCount += 1; });
    }

    if (scenario.deleteDuringLoad) {
      void scheduler.schedule(Promise.resolve(), "concurrent:deleteSession").then(async () => {
        deleteSucceeded = await client.deleteSession(sessionId);
      }).finally(() => { doneCount += 1; });
    }

    await drainSchedulerUntil(scheduler, () => doneCount === targetOps);

    if (deleteSucceeded) {
      // Deleting a session during an in-flight loadWithReplayOverlay must never
      // leave a resurrected normalizer or stale loaded state behind.
      expect(client.hasOpenSessions()).toBe(false);
      expect(client.didSessionLoadReplayHistory(sessionId)).toBe(false);
      expect(client.readReplay(sessionId).entries).toEqual([]);
      return;
    }

    const replay = client.readReplay(sessionId);
    expect(loadCalls).toBe(1);
    const assistantReplies = replay.entries.filter(
      (entry) => entry.type === "message" && entry.role === "assistant",
    );
    expect(assistantReplies).toHaveLength(expectedTurnIds.length);
    for (const reply of assistantReplies) {
      expect(reply.createdAt).toBeLessThan(reloadAt - Math.max(0, -scenario.clockJumpMs));
    }
    // Every replay entry must have globally non-decreasing timestamps.
    for (let index = 1; index < replay.entries.length; index += 1) {
      const prev = replay.entries[index - 1]!.createdAt;
      const curr = replay.entries[index]!.createdAt;
      if (typeof prev === "number" && typeof curr === "number") {
        expect(curr).toBeGreaterThanOrEqual(prev);
      }
    }
    // Final tail turn always binds to its exact recorded turn ID and timestamp.
    const lastReply = assistantReplies[assistantReplies.length - 1]!;
    const lastTurnId = expectedTurnIds[expectedTurnIds.length - 1]!;
    expect(lastReply.turn?.id).toBe(lastTurnId);
    expect(lastReply.createdAt).toBe(expectedTimestamps.get(lastTurnId));

    // Concurrent readers must never reject when the session stays live, and
    // must observe the exact same settled replay without duplicates.
    expect(loadErrors).toEqual([]);
    expect(loadResults).toHaveLength(scenario.concurrentLoad ? 2 : 1);
    for (const readerReplay of loadResults) {
      expect(readerReplay.entries).toEqual(replay.entries);
      expect(readerReplay.messages).toEqual(replay.messages);
    }
    const userIds = replay.messages.filter((m) => m.role === "user").map((m) => m.id);
    expect(new Set(userIds).size).toBe(userIds.length);
  } finally {
    await client.dispose();
    clock.restore();
  }
}

describe("ACP replay overlay DST state-machine invariants", () => {
  it("never resurrects a deleted session's normalizer when deleteSession races with in-flight loadWithReplayOverlay", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        async (scheduler, failLoadOnDelete) => {
          await runReplayDstScenario(scheduler, {
            turns: ["normal", "swappedSteer", "omitted"],
            concurrentLoad: false,
            deleteDuringLoad: true,
            failLoadOnDelete,
            clockJumpMs: 0,
          });
        },
      ),
      { numRuns: dstRunCount(8) },
    );
  });

  it("preserves local timestamps and monotonic ordering across arbitrary async load/update/delete interleavings", async () => {
    const scenarioArb: fc.Arbitrary<ReplayDstScenario> = fc.record({
      turns: fc.array(
        fc.constantFrom<ReplayTurnMode>("normal", "split", "swappedSteer", "omitted"),
        { minLength: 1, maxLength: 7, size: "max" },
      ),
      concurrentLoad: fc.boolean(),
      deleteDuringLoad: fc.boolean(),
      failLoadOnDelete: fc.boolean(),
      clockJumpMs: fc.constantFrom(0, -60_000, 60_000),
    });

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), scenarioArb, runReplayDstScenario),
      { numRuns: dstRunCount(12) },
    );
  });
});
