import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient, type AcpJsonRpcTransport } from "../acp/acp-client";
import { drainSchedulerUntil } from "./helpers/dst-kit";

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MemoryAcpSessionStore {
  private readonly rows = new Map<string, AcpSessionMetadata>();

  private key(backendId: AcpBackendId, sessionId: string): string {
    return `${backendId}\0${sessionId}`;
  }

  getSession(backendId: AcpBackendId, sessionId: string): AcpSessionMetadata | undefined {
    const row = this.rows.get(this.key(backendId, sessionId));
    return row ? { ...row } : undefined;
  }

  listSessions(backendId: AcpBackendId): AcpSessionMetadata[] {
    return [...this.rows.values()].filter((row) => row.backendId === backendId).map((row) => ({ ...row }));
  }

  upsertSession(record: AcpSessionMetadata): AcpSessionMetadata {
    const copy = { ...record };
    this.rows.set(this.key(record.backendId, record.sessionId), copy);
    return { ...copy };
  }
}

const ANTIGRAVITY_INIT = {
  protocolVersion: 1,
  agentInfo: { name: "antigravity", version: "1.6.0" },
  agentCapabilities: {
    loadSession: true,
    mcpCapabilities: { http: true },
    sessionCapabilities: { close: {}, list: {}, resume: {} },
  },
};

class ScheduledAcpTransport implements AcpJsonRpcTransport {
  disconnected = false;
  readonly requestLog: Array<{ method: string; params?: Record<string, unknown> }> = [];
  readonly openAgentSessions = new Set<string>();
  private readonly notificationListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private readonly requestListeners = new Set<
    (method: string, params: Record<string, unknown>, id?: number | string) => Promise<unknown> | unknown
  >();
  private readonly disconnectListeners = new Set<() => void>();
  private readonly pendingPrompts = new Map<
    string,
    Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }>
  >();
  private nextSessionSeq = 1;

  private scheduler?: fc.Scheduler;

  constructor(
    private readonly options?: {
      onRequest?: (method: string, params?: Record<string, unknown>) => Promise<unknown> | undefined;
    },
  ) {}

  attachScheduler(scheduler: fc.Scheduler): void {
    this.scheduler = scheduler;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.requestLog.push({ method, params });
    if (this.disconnected) {
      throw new Error(`ACP transport disconnected before ${method}`);
    }
    const custom = this.options?.onRequest?.(method, params);
    if (custom !== undefined) {
      return await custom;
    }
    if (this.scheduler) {
      await this.scheduler.schedule(Promise.resolve(), `rpc:${method}`);
    }
    if (this.disconnected) {
      throw new Error(`ACP transport disconnected during ${method}`);
    }
    if (method === "initialize") {
      return ANTIGRAVITY_INIT;
    }
    if (method === "session/new") {
      const id = `agent-session-${this.nextSessionSeq++}`;
      this.openAgentSessions.add(id);
      return { sessionId: id };
    }
    if (method === "session/load") {
      const id = String(params?.sessionId ?? "");
      this.openAgentSessions.add(id);
      return {};
    }
    if (method === "session/close") {
      const id = String(params?.sessionId ?? "");
      this.openAgentSessions.delete(id);
      return {};
    }
    if (method === "session/prompt") {
      const id = String(params?.sessionId ?? "");
      if (this.scheduler) {
        const entry = deferred<unknown>();
        const list = this.pendingPrompts.get(id) ?? [];
        list.push(entry);
        this.pendingPrompts.set(id, list);
        // Schedule prompt completion under fc.scheduler so cancel/steer/dispose can interleave.
        void this.scheduler.schedule(Promise.resolve(), `prompt-complete:${id}:${list.length}`).then(() => {
          const current = this.pendingPrompts.get(id);
          const idx = current?.indexOf(entry) ?? -1;
          if (idx >= 0) {
            current!.splice(idx, 1);
            this.emitNotification("session/update", {
              sessionId: id,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
            });
            entry.resolve({ stopReason: "end_turn" });
          }
        });
        return await entry.promise;
      }
      return { stopReason: "end_turn" };
    }
    return {};
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    this.requestLog.push({ method, params });
    if (this.scheduler) {
      await this.scheduler.schedule(Promise.resolve(), `notify:${method}`);
    }
    if (method === "session/cancel") {
      const id = String(params?.sessionId ?? "");
      const list = this.pendingPrompts.get(id);
      if (list && list.length > 0) {
        for (const pending of list.splice(0)) {
          pending.resolve({ stopReason: "cancelled" });
        }
      }
    }
  }

  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onRequest(
    listener: (method: string, params: Record<string, unknown>, id?: number | string) => Promise<unknown> | unknown,
  ): () => void {
    this.requestListeners.add(listener);
    return () => {
      this.requestListeners.delete(listener);
    };
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  emitNotification(method: string, params: Record<string, unknown>): void {
    for (const listener of this.notificationListeners) {
      listener(method, params);
    }
  }

  async emitServerRequest(method: string, params: Record<string, unknown>, id: number): Promise<unknown> {
    for (const listener of this.requestListeners) {
      return await listener(method, params, id);
    }
    return undefined;
  }

  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    for (const list of this.pendingPrompts.values()) {
      for (const pending of list.splice(0)) {
        pending.reject(new Error("ACP transport disconnected"));
      }
    }
    this.pendingPrompts.clear();
    for (const listener of this.disconnectListeners) {
      listener();
    }
  }

  async close(): Promise<void> {
    this.disconnect();
  }
}

const IDLE_MS = 10 * 60_000;

type DstOp =
  | { kind: "startPrompt" }
  | { kind: "cancelSession" }
  | { kind: "steerSession" }
  | { kind: "closeIdleSweep" }
  | { kind: "closeArchive" }
  | { kind: "permissionRequest" }
  | { kind: "advanceClock"; deltaMs: number }
  | { kind: "backwardClockJump"; deltaMs: number }
  | { kind: "dispose" };

const opArb: fc.Arbitrary<DstOp> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: "startPrompt" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "cancelSession" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "steerSession" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "closeIdleSweep" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "closeArchive" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "permissionRequest" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("advanceClock" as const), deltaMs: fc.constantFrom(60_000, IDLE_MS) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("backwardClockJump" as const), deltaMs: fc.constantFrom(60_000, 3_600_000) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "dispose" as const }) },
);

describe("AcpAgentClient DST", () => {
  it("preserves MCP release conservation, post-dispose fencing, and idle/archive lifecycle under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 5, maxLength: 16 }),
        async (scheduler, ops) => {
          const store = new MemoryAcpSessionStore();
          let clock = 1_700_000_000_000;
          let liveMcpRegistrations = 0;
          let disposed = false;
          let reqId = 1;
          const postDisposeViolations: string[] = [];
          const transport = new ScheduledAcpTransport();
          let scheduling = false;

          const client = new AcpAgentClient({
            backendId: "acp:antigravity",
            store,
            transport,
            now: () => clock,
            supportsTurnSteering: true,
            mcpServers: async () => {
              if (scheduling) {
                await scheduler.schedule(Promise.resolve(), "buildMcpServers");
              }
              liveMcpRegistrations += 1;
              let released = false;
              return {
                servers: [{ name: "pwragent", command: "node", args: ["bridge.js"], env: {} }],
                releaseSessionRegistration: () => {
                  if (released) return;
                  released = true;
                  liveMcpRegistrations -= 1;
                },
              };
            },
            onSessionRuntimeStateChange: () => {
              if (disposed) postDisposeViolations.push("onSessionRuntimeStateChange after dispose");
            },
            onRequest: async () => {
              if (scheduling) {
                await scheduler.schedule(Promise.resolve(), "onRequest");
              }
              return { outcome: { outcome: "selected", optionId: "allow" } };
            },
          });

          await client.initialize();
          const session = await client.startSession({
            cwd: "/tmp/dst-acp",
            executionMode: "default",
            title: "DST Session",
          });
          const sessionId = session.sessionId;
          const protocolSessionId = session.agentSessionId ?? sessionId;
          scheduling = true;
          transport.attachScheduler(scheduler);

          let pendingOps = 0;
          const opPromises: Array<Promise<unknown>> = [];
          const spawnOp = (label: string, fn: () => Promise<void>) => {
            pendingOps += 1;
            const p = scheduler
              .schedule(Promise.resolve(), label)
              .then(async () => {
                try {
                  await fn();
                } catch {
                  // Expected lifecycle rejections (already active, disposed, busy archive, etc.)
                } finally {
                  pendingOps -= 1;
                }
              });
            opPromises.push(p);
          };

          for (const [idx, op] of ops.entries()) {
            spawnOp(`op:${idx}:${op.kind}`, async () => {
              switch (op.kind) {
                case "startPrompt":
                  await client.startPrompt({
                    sessionId,
                    prompt: `prompt-${idx}`,
                    readAgentMemory: async () => {
                      await scheduler.schedule(Promise.resolve(), `readMemory:${idx}`);
                      return undefined;
                    },
                  });
                  break;
                case "cancelSession":
                  await client.cancelSession(sessionId);
                  break;
                case "steerSession":
                  await client.steerSession({
                    sessionId,
                    text: `steer-${idx}`,
                    content: [{ type: "text", text: `steer-${idx}` }],
                    interjectionId: `steer-${idx}`,
                  });
                  break;
                case "closeIdleSweep":
                  await client.closeIdleSessions({ idleMs: IDLE_MS });
                  break;
                case "closeArchive":
                  await client.closeSessionForArchive(sessionId);
                  break;
                case "permissionRequest":
                  await transport.emitServerRequest(
                    "session/request_permission",
                    {
                      sessionId: protocolSessionId,
                      toolCall: { toolCallId: `tc-${idx}`, title: "Run tool" },
                      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
                    },
                    reqId++,
                  );
                  break;
                case "advanceClock":
                  clock += op.deltaMs;
                  break;
                case "backwardClockJump":
                  clock -= op.deltaMs;
                  break;
                case "dispose":
                  disposed = true;
                  await client.dispose();
                  break;
              }
            });
          }

          await drainSchedulerUntil(scheduler, () => pendingOps === 0 && scheduler.count() === 0, 500);
          await Promise.allSettled(opPromises);

          if (!disposed) {
            disposed = true;
            await client.dispose();
          }
          await drainSchedulerUntil(scheduler, () => scheduler.count() === 0, 200);

          expect(postDisposeViolations).toEqual([]);
          expect(client.hasOpenSessions()).toBe(false);
          expect(liveMcpRegistrations).toBe(0);
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  it("keeps hasActiveSessionWork true and prevents archive/transfer close from skipping session/close while an idle-closed reopen is in flight after pre-dispatch cancel", async () => {
    const store = new MemoryAcpSessionStore();
    let clock = 1_700_000_000_000;
    const loadGate = deferred<unknown>();
    const transport = new ScheduledAcpTransport({
      onRequest: (method) => {
        if (method === "session/load") {
          return loadGate.promise;
        }
        return undefined;
      },
    });

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      now: () => clock,
      mcpServers: () => [{ name: "pwragent", command: "node", args: ["bridge.js"], env: {} }],
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Reopen Race",
    });

    // Idle-close the session first.
    clock += IDLE_MS;
    expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual([session.sessionId]);
    expect(transport.openAgentSessions.size).toBe(0);

    // Start a prompt (triggers idle-closed reopen via session/load), then cancel before dispatch.
    const promptPromise = client.startPrompt({ sessionId: session.sessionId, prompt: "hello" });
    await new Promise<void>((r) => setImmediate(r));
    await client.cancelSession(session.sessionId);
    await expect(promptPromise).rejects.toThrow(/cancelled before it was sent/i);

    // session/load is STILL in flight on the agent: archive close must treat the session as busy.
    expect(client.hasActiveSessionWork(session.sessionId)).toBe(true);
    await expect(client.closeSessionForArchive(session.sessionId)).rejects.toThrow(/still active/i);

    // Let session/load finish; archive close now succeeds and sends session/close so no agent session leaks.
    loadGate.resolve({});
    transport.openAgentSessions.add(session.agentSessionId ?? session.sessionId);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    expect(await client.closeSessionForArchive(session.sessionId)).toBe(true);
    expect(transport.openAgentSessions.size).toBe(0);
    await client.dispose();
  });

  it("releases MCP registrations and avoids repopulating state when loadSessionFromAgent resolves after dispose()", async () => {
    const store = new MemoryAcpSessionStore();
    let clock = 1_700_000_000_000;
    let liveMcpRegistrations = 0;
    let runtimeStateCallbacksAfterDispose = 0;
    let disposed = false;
    const loadGate = deferred<unknown>();
    const transport = new ScheduledAcpTransport({
      onRequest: (method) => {
        if (method === "session/load") {
          return loadGate.promise;
        }
        return undefined;
      },
    });

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      now: () => clock,
      mcpServers: () => {
        liveMcpRegistrations += 1;
        let released = false;
        return {
          servers: [{ name: "pwragent", command: "node", args: ["bridge.js"], env: {} }],
          releaseSessionRegistration: () => {
            if (released) return;
            released = true;
            liveMcpRegistrations -= 1;
          },
        };
      },
      onSessionRuntimeStateChange: () => {
        if (disposed) runtimeStateCallbacksAfterDispose += 1;
      },
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Dispose Load Race",
    });

    // Idle-close so the next load hits loadSessionFromAgent.
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });
    expect(liveMcpRegistrations).toBe(0);

    const loadPromise = client.loadSession(session);
    await new Promise<void>((r) => setImmediate(r));
    expect(liveMcpRegistrations).toBe(1);

    disposed = true;
    await client.dispose();

    // Transport resolves session/load after dispose() completed.
    loadGate.resolve({
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    await loadPromise.catch(() => undefined);

    expect(liveMcpRegistrations).toBe(0);
    expect(client.hasOpenSessions()).toBe(false);
    expect(runtimeStateCallbacksAfterDispose).toBe(0);
  });

  // A provider failure must settle the owning turn exactly once, even if the
  // RPC stays open. A late reply cannot complete a different turn.
  it.each([
    "end_turn", "silent", "steered", "recovered", "cancelled", "stop",
    "handoff", "unconfirmed", "unconfirmed-end", "tool-progress",
    "handoff-silent", "unconfirmed-stop", "worker-progress", "steered-quote",
  ] as const)(
    "settles an Antigravity executor warning according to subsequent progress (%s)",
    async (outcome) => {
      const store = new MemoryAcpSessionStore();
      const original = deferred<unknown>();
      const replacement = deferred<unknown>();
      const prompts = [original, replacement, deferred<unknown>()];
      const transport = new ScheduledAcpTransport({
        onRequest: (method) => method === "session/prompt" ? prompts.shift()?.promise : undefined,
      });
      const events: string[] = [];
      const timers = new Set<() => void>();
      const client = new AcpAgentClient({
        backendId: "acp:antigravity",
        store,
        transport,
        supportsTurnSteering: true,
        scheduleExecutorExpiry: (expire) => {
          timers.add(expire);
          return () => timers.delete(expire);
        },
        onPromptError: ({ error }) => { events.push((error as Error).message); },
        onSessionUpdate: ({ update }) => {
          if (update.kind === "turn_finished") events.push(String(update.stopReason ?? "completed"));
        },
      });
      const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
      try {
        await client.initialize();
        const session = await client.startSession({ cwd: "/tmp/dst-acp", executionMode: "default" });
        const { sessionId } = session;
        const emit = (update: Record<string, unknown>) => transport.emitNotification("session/update", {
          sessionId: session.agentSessionId ?? sessionId, update,
        });
        await client.startPrompt({ sessionId, prompt: "first", turnId: "first" });
        const steered = outcome === "steered";
        const unconfirmed = outcome === "unconfirmed" || outcome === "unconfirmed-end";
        const stopped = outcome === "unconfirmed-stop";
        const quoted = outcome === "steered-quote";
        const accepted = outcome === "handoff" || outcome === "handoff-silent" || quoted;
        const handoff = accepted || unconfirmed || stopped;
        const steer = () => client.steerSession({
          sessionId, text: "second", content: [{ type: "text", text: "second" }], interjectionId: "next",
        });
        if (steered) {
          const receipt = steer();
          original.resolve({ stopReason: "end_turn" });
          await drain();
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working" } });
          await expect(receipt).resolves.toEqual({ delivery: "currentTurn" });
        }
        emit({ sessionUpdate: "tool_call", toolCallId: "done", title: "Saved", status: "completed" });
        const receipt = handoff ? steer().then(() => "accepted", (error: Error) => error.message) : undefined;
        if (handoff) await drain();
        if (unconfirmed || stopped || quoted) {
          original.resolve({ stopReason: "end_turn" });
          await drain();
        }
        const index = steered ? 632 : 625;
        if (quoted) {
          emit({ sessionUpdate: "agent_message_chunk", messageId: `step-${index + 1}`, content: { type: "text", text: "The log said:\n" } });
        }
        const warning = `⚠ agent executor error: expected pending tool step at index ${index}, got status CORTEX_STEP_STATUS_CANCELED`;
        for (const text of [warning.slice(0, 24), warning.slice(24)]) {
          emit({ sessionUpdate: "agent_message_chunk", messageId: `step-${index + 1}`, content: { type: "text", text } });
        }
        if (outcome === "recovered") {
          emit({ sessionUpdate: "tool_call", toolCallId: "later", title: "Recovered", status: "completed" });
          expect(timers.size).toBe(0);
        }
        if (outcome === "tool-progress") {
          emit({ sessionUpdate: "tool_call_update", toolCallId: "active", status: "in_progress" });
          expect(timers.size).toBe(0);
        }
        if (outcome === "worker-progress" || unconfirmed) {
          const [deadline] = timers;
          emit({
            sessionUpdate: "tool_call", toolCallId: "0c0b1a2e-1111-4222-8333-444455556666:ls",
            title: "ls", status: "in_progress",
          });
          expect([...timers]).toEqual([deadline]);
          emit({ sessionUpdate: "tool_call_update", toolCallId: "done", status: "completed" });
          expect(timers.size).toBe(1);
          expect(timers.has(deadline!)).toBe(false);
        }
        const silent = steered || outcome === "silent";
        if (outcome === "stop" || stopped) await client.cancelSession(sessionId);
        if (outcome === "handoff") {
          original.resolve({ stopReason: "end_turn" });
          await drain();
          emit({ sessionUpdate: "agent_message_chunk", messageId: "step-630", content: { type: "text", text: "Recovered" } });
          replacement.resolve({ stopReason: "end_turn" });
        } else if (outcome === "handoff-silent") {
          original.resolve({ stopReason: "end_turn" });
          await drain();
          replacement.resolve({ stopReason: "end_turn" });
        } else if (stopped) {
          replacement.reject(new Error("the running prompt is being cancelled"));
        } else if (outcome === "unconfirmed-end" || quoted) {
          replacement.resolve({ stopReason: "end_turn" });
        } else if (silent || outcome === "stop" || outcome === "unconfirmed") {
          expect(timers.size).toBe(1);
          for (const expire of [...timers]) expire();
        } else {
          original.resolve({ stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" });
        }
        await drain();
        const failed = silent || outcome === "end_turn" || unconfirmed
          || outcome === "handoff-silent" || outcome === "worker-progress";
        const cancelled = outcome === "cancelled" || outcome === "stop" || stopped;
        if (handoff) {
          // Only explicit refusals permit automatic redelivery.
          expect(await receipt).toBe(accepted ? "accepted"
            : stopped ? "the running prompt is being cancelled" : warning);
        }
        expect(events).toEqual([failed ? warning : cancelled ? "cancelled" : "completed"]);
        expect(client.hasActiveTurns()).toBe(false);
        const sentCancel = silent || outcome === "stop" || stopped || outcome === "unconfirmed";
        expect(transport.requestLog.filter(({ method }) => method === "session/cancel")).toHaveLength(sentCancel ? 1 : 0);
        expect(client.readReplay(sessionId).entries).toContainEqual(expect.objectContaining({ id: "done", status: "completed" }));
        if (failed) {
          expect(store.getSession("acp:antigravity", sessionId)?.lastError).toBe("Antigravity reported an executor error.");
        }
        if (silent) {
          await client.startPrompt({ sessionId, prompt: "continue", turnId: "next" });
          (steered ? replacement : original).resolve({ stopReason: "end_turn" });
          await drain();
          expect(events).toEqual([warning]);
          expect(client.hasActiveTurns()).toBe(true);
        }
      } finally {
        await client.dispose();
      }
    },
  );

  it("rejects pending Antigravity steerSession handoff on dispose() instead of hanging forever", async () => {
    const store = new MemoryAcpSessionStore();
    const clock = 1_700_000_000_000;
    const prompt1 = deferred<unknown>();
    const prompt2 = deferred<unknown>();
    let promptCount = 0;
    // Custom transport whose close() does NOT automatically reject prompt2 (simulating a hung stdio close
    // or a prompt1 end_turn waiting on replacementReady when dispose() fires).
    const transport = new ScheduledAcpTransport({
      onRequest: (method) => {
        if (method === "session/prompt") {
          promptCount += 1;
          return promptCount === 1 ? prompt1.promise : prompt2.promise;
        }
        return undefined;
      },
    });
    transport.close = async () => {
      transport.disconnected = true;
    };

    const postDisposeSessionUpdates: string[] = [];
    let disposed = false;
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      now: () => clock,
      supportsTurnSteering: true,
      onSessionUpdate: (event) => {
        if (disposed) postDisposeSessionUpdates.push(String(event.update.kind));
      },
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Steer Dispose",
    });

    await client.startPrompt({ sessionId: session.sessionId, prompt: "first" });
    const steerPromise = client.steerSession({
      sessionId: session.sessionId,
      text: "second",
      content: [{ type: "text", text: "second" }],
      interjectionId: "steer-1",
    });
    const steerOutcome = steerPromise.then(
      () => ({ status: "resolved" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    await new Promise<void>((r) => setImmediate(r));

    const requestCountBeforeDispose = transport.requestLog.length;
    disposed = true;
    await client.dispose();
    const raced = await Promise.race([
      steerOutcome,
      new Promise<{ status: "timeout" }>((resolve) => setTimeout(() => resolve({ status: "timeout" }), 100)),
    ]);
    expect(raced.status).toBe("rejected");
    if (raced.status === "rejected") {
      expect(String(raced.error)).toMatch(/disposed/i);
    }
    const postDisposeMethods = transport.requestLog
      .slice(requestCountBeforeDispose)
      .map((entry) => entry.method);
    expect(postDisposeMethods).not.toContain("session/cancel");
    expect(postDisposeSessionUpdates).toEqual([]);
  });

  it("re-anchors idle tracking on backward wall-clock jumps so idle sessions still close after idleMs", async () => {
    const store = new MemoryAcpSessionStore();
    let clock = 1_700_000_000_000;
    const transport = new ScheduledAcpTransport();
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      now: () => clock,
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Clock Jump",
    });

    // Clock steps backward by 1 hour after the session was touched.
    clock -= 3_600_000;
    expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual([]);

    // After IDLE_MS elapses from the stepped-back clock, the session must close (not stall for 1 hour + IDLE_MS).
    clock += IDLE_MS;
    expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual([session.sessionId]);
    await client.dispose();
  });

  it("treats a pending operator permission request as active session work for archive close", async () => {
    const store = new MemoryAcpSessionStore();
    const clock = 1_700_000_000_000;
    const permissionGate = deferred<unknown>();
    const transport = new ScheduledAcpTransport();
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      now: () => clock,
      onRequest: async () => await permissionGate.promise,
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Pending Permission",
    });
    const protocolSessionId = session.agentSessionId ?? session.sessionId;

    const reqPromise = transport.emitServerRequest(
      "session/request_permission",
      {
        sessionId: protocolSessionId,
        toolCall: { toolCallId: "tc-1", title: "Confirm" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
      1,
    );
    await new Promise<void>((r) => setImmediate(r));

    expect(client.hasActiveSessionWork(session.sessionId)).toBe(true);
    await expect(client.closeSessionForArchive(session.sessionId)).rejects.toThrow(/still active/i);

    permissionGate.resolve({ outcome: { outcome: "selected", optionId: "allow" } });
    await reqPromise;
    expect(await client.closeSessionForArchive(session.sessionId)).toBe(true);
    await client.dispose();
  });

  it("clears terminalResponseGraceTimer on dispose() and emits no post-dispose error events", async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryAcpSessionStore();
      const promptGate = deferred<Record<string, unknown>>();
      const transport = new ScheduledAcpTransport({
        onRequest: (method) => {
          if (method === "session/prompt") return promptGate.promise;
          return undefined;
        },
      });
      const eventsAfterDispose: string[] = [];
      let disposed = false;
      const client = new AcpAgentClient({
        backendId: "acp:antigravity",
        store,
        transport,
        onPromptError: (event) => {
          if (disposed) eventsAfterDispose.push(`promptError:${event.turnId}`);
        },
        onSessionUpdate: (event) => {
          if (disposed) eventsAfterDispose.push(`sessionUpdate:${event.update.kind}`);
        },
      });
      await client.initialize();
      const session = await client.startSession({
        cwd: "/tmp/dst-acp",
        executionMode: "default",
        title: "Grace Timer Cleanup",
      });
      const protocolSessionId = session.agentSessionId ?? session.sessionId;

      await client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Hello",
      });
      // Emit a terminal update while session/prompt has not closed yet to arm the 30s grace timer.
      transport.emitNotification("session/update", {
        sessionId: protocolSessionId,
        update: { sessionUpdate: "turn_completed" },
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      disposed = true;
      await client.dispose();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(eventsAfterDispose).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears activeTurns on dispose() and rejects post-dispose startPrompt() instead of leaving hasOpenSessions() true", async () => {
    const store = new MemoryAcpSessionStore();
    const promptGate = deferred<Record<string, unknown>>();
    const transport = new ScheduledAcpTransport({
      onRequest: (method) => {
        if (method === "session/prompt") return promptGate.promise;
        return undefined;
      },
    });
    transport.close = async () => {
      transport.disconnected = true;
    };
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Dispose Active Turn",
    });

    await client.startPrompt({
      sessionId: session.sessionId,
      prompt: "in flight",
    });
    expect(client.hasOpenSessions()).toBe(true);

    await client.dispose();
    expect(client.hasOpenSessions()).toBe(false);
    expect(() =>
      client.startPrompt({
        sessionId: session.sessionId,
        prompt: "after dispose",
      }),
    ).toThrow(/disposed/i);
    expect(client.hasOpenSessions()).toBe(false);
  });

  it("skips confirmAntigravityMode() and keeps hasOpenSessions() false when session/load resolves after dispose()", async () => {
    const store = new MemoryAcpSessionStore();
    const loadGate = deferred<unknown>();
    const transport = new ScheduledAcpTransport({
      onRequest: (method) => {
        if (method === "session/load") return loadGate.promise;
        if (transport.disconnected) {
          return Promise.reject(new Error(`ACP transport disconnected during ${method}`));
        }
        return undefined;
      },
    });
    transport.close = async () => {
      transport.disconnected = true;
    };
    let liveMcp = 0;
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      mcpServers: () => {
        liveMcp += 1;
        return {
          servers: [],
          releaseSessionRegistration: () => {
            liveMcp -= 1;
          },
        };
      },
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: "/tmp/dst-acp",
      executionMode: "default",
      title: "Mode Confirm After Dispose",
    });
    const stored = store.getSession("acp:antigravity", session.sessionId);
    expect(stored).toBeDefined();
    store.upsertSession({
      ...stored!,
      acpRuntime: {
        currentModeId: "plan",
        configValues: { mode: "plan" },
        updatedAt: 1_700_000_000_000,
      },
    });
    await client.closeIdleSessions({ idleMs: 0 });

    const refreshPromise = client.refreshSession(store.getSession("acp:antigravity", session.sessionId)!);
    await new Promise<void>((r) => setImmediate(r));

    const requestsBeforeDispose = transport.requestLog.length;
    await client.dispose();

    // Load resolves with "default" (mismatching saved "plan") AFTER dispose().
    loadGate.resolve({
      configOptions: [
        {
          id: "mode",
          category: "mode",
          name: "Mode",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
      },
    });
    await refreshPromise.catch(() => undefined);

    const postDisposeMethods = transport.requestLog
      .slice(requestsBeforeDispose)
      .map((entry) => entry.method);
    expect(postDisposeMethods).not.toContain("session/set_config_option");
    expect(postDisposeMethods).not.toContain("session/set_mode");
    expect(postDisposeMethods).not.toContain("session/close");
    expect(client.hasOpenSessions()).toBe(false);
    expect(liveMcp).toBe(0);
  });
});
