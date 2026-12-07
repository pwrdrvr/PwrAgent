import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { AcpAgentClient, AcpSessionTransferBusyError, type AcpAgentClientOptions } from "../acp/acp-client";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { AcpSessionStore } from "../storage/acp-session-store";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const backendId = "acp:grok";

class WakeTransport extends FakeAcpAgentTransport {
  disconnected = false;
  disconnect?: () => void;
  onDisconnect(listener: () => void) {
    this.disconnect = () => { this.disconnected = true; listener(); };
    return () => { this.disconnect = undefined; };
  }
}

async function wakeSession(db: StateDb, rolloutStore?: AcpAgentClientOptions["rolloutStore"]) {
  const transport = new WakeTransport({ "_x.ai/interject": { status: "queued" } });
  const starts = vi.fn();
  const updates = vi.fn();
  const errors = vi.fn();
  const store = new AcpSessionStore(db);
  const client = new AcpAgentClient({ backendId, store, transport, rolloutStore, onSessionUpdate: updates,
    onNativeTurnStarted: starts, onPromptError: errors, supportsTurnSteering: true });
  await client.initialize();
  const { sessionId } = await client.startSession({ cwd: "/repo", executionMode: "default" });
  const queue = (promptId: string) => transport.emitNotification("_x.ai/queue/changed", {
    sessionId, runningPromptId: promptId, entries: [], runningKind: "prompt",
  });
  const chunk = (promptId: string, index: number, replay = false) => transport.emitSessionUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" },
  }, { promptId, eventId: `event-${index}`, ...(replay ? { isReplay: true } : {}) });
  const end = (promptId: string, stopReason: string, replay = false) => transport.emitNotification("_x.ai/session_notification", {
    sessionId, update: { sessionUpdate: "turn_completed", prompt_id: promptId, stop_reason: stopReason },
    ...(replay ? { _meta: { isReplay: true } } : {}),
  });
  return { client, store, transport, starts, updates, errors, sessionId, queue, chunk, end };
}

it("matches a prompt-keyed model across repeated, stale and replayed Grok frames", async () => {
  const db = openInMemoryStateDb();
  try {
    const turn = fc.record({
      scheduled: fc.boolean(), queueFirst: fc.boolean(), cancelled: fc.boolean(),
      chunks: fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 1, maxLength: 45, size: "max" }),
    });
    await fc.assert(fc.asyncProperty(fc.array(turn, { minLength: 2, maxLength: 5 }), async (turns) => {
      const t = await wakeSession(db);
      try {
        const answers: Array<{ id: string; text: string; status: string }> = [];
        for (const [i, next] of turns.entries()) {
          const id = (next.scheduled ? "subagent" : "task") + "-completed-" + i;
          if (next.queueFirst) t.queue(id);
          const expected = new Set<number>();
          for (const index of next.chunks) {
            t.chunk(id, index);
            expected.add(index);
            t.queue(id);
            t.end(id, "end_turn", true);
            t.chunk(id, 99, true);
            if (i > 0) {
              const old = answers[i - 1]!.id;
              t.queue(old);
              t.chunk(old, 80);
              t.end(old, "cancelled");
            }
            expect(t.client.hasActiveTurns()).toBe(true);
          }
          t.end(id, next.cancelled ? "cancelled" : "end_turn");
          t.end(id, "end_turn");
          expect(t.client.hasActiveTurns()).toBe(false);
          answers.push({ id, text: "x".repeat(expected.size), status: next.cancelled ? "interrupted" : "completed" });
        }
        expect(t.client.readReplay(t.sessionId).entries.flatMap(e =>
          e.type === "message" ? [{ id: e.turn?.id, text: e.text, status: e.turn?.status }] : [],
        )).toEqual(answers);
        expect(t.starts).toHaveBeenCalledTimes(answers.length);
      } finally {
        await t.client.dispose();
      }
    }), { numRuns: 5 });
  } finally {
    db.close();
  }
});

it("targets operator interjection and cancellation, and fails a disconnected native turn once", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  try {
    const first = "task-completed-first";
    const second = "subagent-completed-second";
    t.queue(first);
    await expect(t.client.steerSession({ sessionId: t.sessionId, expectedTurnId: first, text: "detail",
      content: [{ type: "text", text: "detail" }], interjectionId: "operator" })).resolves.toEqual({ delivery: "currentTurn" });
    expect(t.client.readReplay(t.sessionId).entries).toContainEqual(expect.objectContaining({
      id: `user:${first}:steer:operator`, text: "detail", turn: expect.objectContaining({ id: first }),
    }));
    await t.client.cancelSession(t.sessionId, first);
    expect(t.client.hasActiveTurns()).toBe(true);
    t.end(first, "cancelled");
    t.queue(second);
    await expect(t.client.cancelSession(t.sessionId, first)).rejects.toThrow(/finished/);
    expect(t.transport.notifications.filter(n => n.method === "session/cancel")).toHaveLength(1);
    t.chunk(second, 42);
    t.transport.disconnect?.();
    t.transport.disconnect?.();
    t.end(second, "end_turn");
    expect(t.client.hasActiveTurns()).toBe(false);
    expect(t.errors.mock.calls.map(([e]) => e.turnId)).toEqual([second]);
    expect(t.client.readReplay(t.sessionId).entries).toContainEqual(expect.objectContaining({
      text: "x", turn: expect.objectContaining({ id: second, status: "failed" }),
    }));
  } finally {
    await t.client.dispose();
    db.close();
  }
});

it("keeps an accepted operator interjection on its wake when the terminal shares its stdio batch", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  try {
    const reply = Promise.withResolvers<unknown>();
    vi.spyOn(t.transport, "request").mockReturnValueOnce(reply.promise);
    const id = "task-completed-first";
    t.queue(id);
    const steer = t.client.steerSession({ sessionId: t.sessionId, expectedTurnId: id, text: "guidance",
      content: [{ type: "text", text: "guidance" }], interjectionId: "one" });
    reply.resolve({ result: { status: "queued" } });
    t.end(id, "end_turn");
    t.queue("subagent-completed-second");
    t.chunk("subagent-completed-second", 1);
    await steer;
    expect(t.client.readReplay(t.sessionId).entries.filter(e => e.type === "message")).toMatchObject([
      { text: "guidance", turn: { id, status: "completed" } },
      { text: "x", turn: { id: "subagent-completed-second", status: "in_progress" } },
    ]);
  } finally {
    await t.client.dispose();
    db.close();
  }
});

it("yields an unsent operator prompt when the native wake arrives during client preflight", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const memory = Promise.withResolvers<string>();
  try {
    const started = vi.fn();
    const operator = t.client.startPrompt({ sessionId: t.sessionId, prompt: "continue",
      readAgentMemory: () => memory.promise, publishStarted: started });
    const id = "task-completed-preflight";
    t.queue(id);
    t.chunk(id, 1);
    memory.resolve("memory");
    await expect(operator).rejects.toThrow("won admission");
    expect(started).not.toHaveBeenCalled();
    expect(t.transport.requests.filter(r => r.method === "session/prompt")).toHaveLength(0);
    t.end(id, "end_turn");
    expect(t.client.readReplay(t.sessionId).entries.filter(e => e.type === "message"))
      .toMatchObject([{ text: "x", turn: { id, status: "completed" } }]);
  } finally {
    memory.resolve("memory");
    await t.client.dispose();
    db.close();
  }
});

it("admits an operator prompt past older notifications and delivers its text after its start", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const metadata = Promise.withResolvers<void>();
  const publication = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown>();
  const delivered: string[] = [];
  try {
    t.updates.mockImplementationOnce(() => metadata.promise);
    t.transport.emitSessionUpdate(t.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
    t.updates.mockImplementation(({ update }) => { delivered.push(update.sessionUpdate); });
    vi.spyOn(t.transport, "request").mockReturnValueOnce(reply.promise);
    const admission = t.client.startPrompt({ sessionId: t.sessionId, prompt: "continue", publishStarted: async () => {
      delivered.push("start");
      await publication.promise;
    } });
    t.transport.emitSessionUpdate(t.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(delivered).toEqual(["start"]);
    metadata.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(delivered).toEqual(["start"]);
    publication.resolve();
    await admission;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(delivered).toEqual(["start", "agent_message_chunk"]);
  } finally {
    metadata.resolve();
    publication.resolve();
    reply.resolve({ stopReason: "end_turn" });
    await t.client.dispose();
    db.close();
  }
});

it("keeps the buffered prefix while the operator failure notification is pending", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const delivered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    t.errors.mockImplementationOnce(() => { delivered.resolve(); return release.promise; });
    const prompt = Promise.withResolvers<unknown>();
    vi.spyOn(t.transport, "request").mockReturnValueOnce(prompt.promise);
    await t.client.startPrompt({ sessionId: t.sessionId, prompt: "launch" });
    const id = "task-completed-prefix";
    t.queue(id);
    t.chunk(id, 1);
    prompt.reject(new Error("provider error"));
    await delivered.promise;
    t.chunk(id, 2);
    t.end(id, "end_turn");
    release.resolve();
    expect(t.client.readReplay(t.sessionId).entries.filter(e => e.type === "message" && e.turn?.id === id))
      .toMatchObject([{ text: "xx", turn: { status: "completed" } }]);
  } finally {
    release.resolve();
    await t.client.dispose();
    db.close();
  }
});

it.each([["cancelled", "interrupted"], ["end_turn", "completed"]])(
  "preserves a received %s terminal when the pending steer disconnects", async (reason, status) => {
    const db = openInMemoryStateDb();
    const t = await wakeSession(db);
    try {
      const id = "task-completed-steer";
      t.queue(id);
      t.chunk(id, 1);
      const reply = Promise.withResolvers<unknown>();
      vi.spyOn(t.transport, "request").mockReturnValueOnce(reply.promise);
      const steer = t.client.steerSession({ sessionId: t.sessionId, expectedTurnId: id,
        text: "more", content: [], interjectionId: "operator" });
      t.end(id, reason);
      const second = "subagent-completed-before-disconnect";
      t.queue(second);
      t.chunk(second, 2);
      t.end(second, "end_turn");
      t.transport.disconnect?.();
      reply.reject(new Error("transport closed"));
      await expect(steer).rejects.toThrow("transport closed");
      expect(t.client.readReplay(t.sessionId).entries.filter(e => e.type === "message")).toMatchObject([
        { text: "x", turn: { id, status } },
        { text: "x", turn: { id: second, status: "completed" } },
      ]);
      expect(t.errors).not.toHaveBeenCalled();
    } finally {
      await t.client.dispose();
      db.close();
    }
  },
);

it.each(["error", "failed", "rate_limit"])("restores a partial answer when a replayed wake ends with %s", (reason) => {
  const normalizer = new AcpSessionReplayNormalizer({ grok: true });
  const id = "task-completed-replay";
  const apply = (update: Record<string, unknown>) => normalizer.apply({ sessionId: "parent", update });
  apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" }, _meta: { promptId: id } });
  const replay = apply({ sessionUpdate: "turn_completed", prompt_id: id, stop_reason: reason });
  expect(replay.entries.filter(e => e.type === "message")).toMatchObject([{ text: "partial", turn: { id, status: "failed" } }]);
});

it("restores the wake identity before its first replayed tool call", () => {
  const normalizer = new AcpSessionReplayNormalizer({ grok: true });
  const id = "subagent-completed-tool";
  const apply = (update: Record<string, unknown>) => normalizer.apply({ sessionId: "parent", update });
  apply({ sessionUpdate: "tool_call", toolCallId: "first", title: "Read file", kind: "read", status: "in_progress", _meta: { promptId: id } });
  apply({ sessionUpdate: "tool_call_update", toolCallId: "first", status: "completed", _meta: { promptId: id } });
  const replay = apply({ sessionUpdate: "turn_completed", prompt_id: id, stop_reason: "end_turn" });
  expect(replay.entries.filter(e => e.type === "activity")).toMatchObject([{ turn: { id, status: "completed" } }]);
});

it("keeps a scheduled session resident until deletion and the announced parent wake settle", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const schedule = (kind: string, replay = false) => t.transport.emitNotification(`_x.ai/${kind}`, {
    sessionId: t.sessionId, update: { sessionUpdate: kind, task_id: "timer" }, _meta: { isReplay: replay },
  });
  try {
    schedule("scheduled_task_created");
    const busy = await t.client.closeSessionForTransfer(t.sessionId).catch((error: Error) => error);
    expect(busy).toBeInstanceOf(AcpSessionTransferBusyError);
    const ready = vi.fn();
    void (busy as AcpSessionTransferBusyError).ready.then(ready);
    t.transport.emitSessionUpdate(t.sessionId, {
      sessionUpdate: "subagent_finished", subagent_id: "worker", status: "completed", will_wake: true,
    });
    schedule("scheduled_task_deleted");
    expect(t.client.hasActiveTurns()).toBe(false);
    t.queue("subagent-completed-worker");
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    schedule("scheduled_task_created", true);
    t.end("subagent-completed-worker", "end_turn");
    await Promise.resolve();
    expect(ready).toHaveBeenCalledOnce();
  } finally {
    await t.client.dispose();
    db.close();
  }
});

it.each(["scheduled", "background"])("restores the captured %s wake from a cold session/load", async (scenario) => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const metadata = t.store.getSession(backendId, t.sessionId)!;
  await t.client.dispose();
  const transport = new FakeAcpAgentTransport({ initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  const starts = vi.fn();
  const updates = vi.fn();
  const reader = new AcpAgentClient({ backendId, store: t.store, transport, onNativeTurnStarted: starts, onSessionUpdate: updates });
  try {
    const request = transport.request.bind(transport);
    transport.request = async (method, params) => {
      if (method === "session/load") {
        const frames = readFileSync(path.join(import.meta.dirname, "fixtures/grok-native-wakes", scenario + ".jsonl"), "utf8")
          .trim().split("\n").map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> });
        for (const frame of frames.slice(frames.findIndex(f => f.method === "session/load") + 1)) {
          transport.emitNotification(frame.method, frame.params);
          transport.emitNotification(frame.method, frame.params);
        }
      }
      return await request(method, params);
    };
    await reader.initialize();
    const replay = await reader.loadSession(metadata);
    const id = scenario === "background" ? "task-completed-work" : "subagent-completed-work";
    expect(replay.entries.filter(e => e.type === "message" && e.turn?.id === id)).toMatchObject([
      { role: "assistant", text: "DONE", turn: { status: "completed" } },
    ]);
    expect(replay.messages.some(m => m.text.includes("<system-reminder>"))).toBe(false);
    expect(starts).not.toHaveBeenCalled();
    expect(updates.mock.calls.every(([e]) => e.fromSessionLoad)).toBe(true);
    expect(reader.hasActiveTurns()).toBe(false);
  } finally {
    await reader.dispose();
    db.close();
  }
});

it("streams a Grok wake without decoding session metadata for each chunk", async () => {
  const db = openInMemoryStateDb();
  const appendUpdate = vi.fn();
  const t = await wakeSession(db, { appendUpdate, readUpdates: () => [] });
  try {
    const reads = vi.spyOn(t.store, "getSession");
    const id = "task-completed-stream";
    t.queue(id);
    t.chunk(id, 0);
    reads.mockClear();
    appendUpdate.mockClear();
    const count = 16;
    for (let i = 1; i <= count; i++) {
      t.chunk(id, i);
      t.chunk(id, i);
    }
    expect(appendUpdate).toHaveBeenCalledTimes(count);
    expect(t.client.readReplay(t.sessionId).lastAssistantMessage).toBe("x".repeat(1 + count));
    expect(reads).not.toHaveBeenCalled();
  } finally {
    await t.client.dispose();
    db.close();
  }
});

it("replays prompt-tagged chunks without decoding session metadata for each frame", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const metadata = t.store.getSession(backendId, t.sessionId)!;
  await t.client.dispose();
  const transport = new FakeAcpAgentTransport({ initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  const starts = vi.fn();
  const reader = new AcpAgentClient({ backendId, store: t.store, transport, onNativeTurnStarted: starts });
  try {
    const count = 16;
    const reads = vi.spyOn(t.store, "getSession");
    const request = transport.request.bind(transport);
    let streamReads = -1;
    transport.request = async (method, params) => {
      if (method === "session/load") {
        const chunk = (index: number) => transport.emitSessionUpdate(t.sessionId, {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" },
        }, { promptId: "task-completed-replay", eventId: "chunk-" + index, isReplay: true });
        chunk(0);
        reads.mockClear();
        for (let i = 1; i <= count; i++) {
          chunk(i);
          chunk(i);
        }
        streamReads = reads.mock.calls.length;
      }
      return await request(method, params);
    };
    await reader.initialize();
    const replay = await reader.loadSession(metadata);
    expect(replay.lastAssistantMessage).toBe("x".repeat(1 + count));
    expect(starts).not.toHaveBeenCalled();
    expect(streamReads).toBe(0);
  } finally {
    await reader.dispose();
    db.close();
  }
});

it("indexes only new or displaced rows when reasoning starts after the wake answer", async () => {
  const db = openInMemoryStateDb();
  const t = await wakeSession(db);
  const indexes = vi.spyOn(AcpSessionReplayNormalizer.prototype as unknown as {
    indexEntry(entry: { id: string }, index: number): void;
  }, "indexEntry");
  try {
    const turns = 16;
    for (let i = 0; i < turns; i++) {
      const id = "subagent-completed-" + i;
      t.queue(id);
      t.chunk(id, i);
      t.transport.emitSessionUpdate(t.sessionId, { sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" } }, { promptId: id, eventId: "thought-" + i });
      t.end(id, "end_turn");
    }
    expect(t.client.readReplay(t.sessionId).entries.map(e => [e.type, e.turn?.id, e.turn?.status]))
      .toEqual(Array.from({ length: turns }, (_, i) => ["reasoning", "message"].map(type =>
        [type, "subagent-completed-" + i, "completed"])).flat());
    expect(indexes.mock.calls.length).toBeLessThanOrEqual(turns * 3);
  } finally {
    indexes.mockRestore();
    await t.client.dispose();
    db.close();
  }
});

it("keeps the write cost fixed as the wake stream grows", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-wake-writes-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  const t = await wakeSession(db);
  try {
    // Every native follow-up has a launching turn in the session history.
    t.transport.emitSessionUpdate(t.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "arm" } });
    for (const count of [16, 32, 64]) {
      const id = "task-completed-" + count;
      t.updates.mockClear();
      const { writes } = await measureSqliteWrites(async () => {
        t.queue(id);
        for (let i = 0; i < count; i++) {
          t.chunk(id, i);
          t.chunk(id, i);
        }
        t.end(id, "end_turn");
        t.end(id, "end_turn");
      });
      expect(t.updates.mock.calls.filter(([e]) => e.update.sessionUpdate === "agent_message_chunk")).toHaveLength(count);
      expectSqliteWriteBudget({ budgetFile: "grok-native-wake-write-budgets.json", scenario: "native-turn", writes,
        note: "Active and idle session boundaries across a wake with duplicate chunks and terminals." });
    }
    const { writes } = await measureSqliteWrites(async () => {
      t.queue("subagent-completed-lost");
      t.chunk("subagent-completed-lost", 0);
      t.transport.disconnect?.();
      t.transport.disconnect?.();
    });
    expectSqliteWriteBudget({ budgetFile: "grok-native-wake-write-budgets.json", scenario: "disconnected-turn", writes,
      note: "A disconnected native turn records its terminal error once." });
  } finally {
    await t.client.dispose();
    db.close();
    removeTempStateDbDir(dir);
    vi.unstubAllEnvs();
  }
});
