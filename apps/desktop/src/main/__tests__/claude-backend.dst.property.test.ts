import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Options, Query, SDKMessage, SDKUserMessage, query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  ClaudeBackend,
  ClaudeTurnActiveError,
} from "../claude/claude-backend";
import type { ClaudeSession, ClaudeSessionStore, ClaudeTurnEndRecord } from "../claude/claude-session-store";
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

class MemoryClaudeSessionStore {
  private readonly sessions = new Map<string, ClaudeSession>();
  private readonly history = new Map<string, AppServerThreadEntry[]>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly forgotten = new Set<string>();
  private rateLimits: { limits: unknown[] } = { limits: [] };
  onRead?: (threadId: string) => Promise<void> | void;

  seedThread(threadId: string, cwd = "/tmp/dst-claude"): void {
    const now = 1_700_000_000_000;
    this.sessions.set(threadId, {
      cwd,
      thread: {
        id: threadId,
        source: "claude",
        title: "DST Claude Thread",
        titleSource: "explicit",
        linkedDirectories: [],
        createdAt: now,
        updatedAt: now,
      },
    });
    this.history.set(threadId, []);
  }

  private clone(session: ClaudeSession): ClaudeSession {
    return structuredClone(session);
  }

  async read(threadId: string): Promise<ClaudeSession> {
    if (this.onRead) await this.onRead(threadId);
    const session = this.sessions.get(threadId);
    if (!session) {
      const error = new Error(`ENOENT: ${threadId}`) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return this.clone(session);
  }

  async readListedSession(threadId: string): Promise<ClaudeSession | undefined> {
    const session = this.sessions.get(threadId);
    return session && !session.ephemeral ? this.clone(session) : undefined;
  }

  async save(session: ClaudeSession): Promise<void> {
    this.sessions.set(session.thread.id, this.clone(session));
  }

  async delete(threadId: string): Promise<void> {
    this.sessions.delete(threadId);
    this.history.delete(threadId);
  }

  async list(): Promise<ClaudeSession[]> {
    return [...this.sessions.values()].filter((s) => !s.ephemeral).map((s) => this.clone(s));
  }

  async entries(threadId: string): Promise<AppServerThreadEntry[]> {
    return [...(this.history.get(threadId) ?? [])];
  }

  async append(threadId: string, entries: AppServerThreadEntry[], _end?: ClaudeTurnEndRecord): Promise<void> {
    const list = this.history.get(threadId) ?? [];
    for (const entry of entries) {
      const idx = list.findIndex((existing) => existing.id === entry.id);
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
    }
    this.history.set(threadId, list);
  }

  async appendChecklistDelta(): Promise<void> {}

  async withMutation<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(threadId) ?? Promise.resolve();
    const gate = deferred<void>();
    const next = prev.catch(() => undefined).then(() => gate.promise);
    this.locks.set(threadId, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      gate.resolve();
      if (this.locks.get(threadId) === next) this.locks.delete(threadId);
    }
  }

  async withMetadataMutation<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    return await this.withMutation(threadId, fn);
  }

  async readRateLimits(): Promise<{ limits: unknown[] }> {
    return this.rateLimits;
  }

  async saveRateLimits(value: { limits: unknown[] }): Promise<void> {
    this.rateLimits = value;
  }

  holdEphemeral(session: ClaudeSession): void {
    this.sessions.set(session.thread.id, this.clone(session));
  }

  forgetEphemeral(threadId: string): void {
    this.forgotten.add(threadId);
    this.sessions.delete(threadId);
  }

  holdUnsaved(): void {}

  async saveAllUnsaved(): Promise<string[]> {
    return [];
  }

  isForgotten(threadId: string): boolean {
    return this.forgotten.has(threadId);
  }

  changeToken(): number {
    return 0;
  }
}

class ControllableSdkQuery {
  readonly queue: SDKMessage[] = [];
  readonly receivedPrompts: SDKUserMessage[] = [];
  closed = false;
  inFlightReconfigures = 0;
  maxConcurrentReconfigures = 0;
  completedMcpUpdates = 0;
  interruptCalls = 0;
  private waiter?: ReturnType<typeof deferred<IteratorResult<SDKMessage, void>>>;

  constructor(
    readonly id: number,
    readonly options: Options,
    private readonly promptStream: AsyncIterable<SDKUserMessage>,
    private readonly hooks: {
      scheduler?: fc.Scheduler;
      onPrompt?: (msg: SDKUserMessage, q: ControllableSdkQuery) => void;
      onSetModel?: (model: string | undefined, q: ControllableSdkQuery) => Promise<void>;
      onInterrupt?: (q: ControllableSdkQuery) => Promise<{ cancelled?: string[] }>;
      onUsage?: () => Promise<unknown>;
    } = {},
  ) {
    void this.pumpPromptStream();
  }

  private async pumpPromptStream(): Promise<void> {
    try {
      for await (const msg of this.promptStream) {
        if (this.closed) break;
        this.receivedPrompts.push(msg);
        this.hooks.onPrompt?.(msg, this);
      }
    } catch {
      // Prompt stream ended on abort/close.
    }
  }

  push(message: SDKMessage): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve({ value: message, done: false });
    } else {
      this.queue.push(message);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve({ value: undefined, done: true });
    }
  }

  toSdkQuery(): Query {
    const iterable: AsyncIterable<SDKMessage> & Record<string, unknown> = {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<SDKMessage, void>> => {
          if (this.queue.length > 0) {
            return { value: this.queue.shift()!, done: false };
          }
          if (this.closed) {
            return { value: undefined, done: true };
          }
          this.waiter = deferred<IteratorResult<SDKMessage, void>>();
          return await this.waiter.promise;
        },
        return: async (): Promise<IteratorResult<SDKMessage, void>> => {
          this.close();
          return { value: undefined, done: true };
        },
      }),
      close: () => {
        this.close();
      },
      setModel: async (model?: string) => {
        this.inFlightReconfigures += 1;
        this.maxConcurrentReconfigures = Math.max(this.maxConcurrentReconfigures, this.inFlightReconfigures);
        try {
          if (this.hooks.onSetModel) {
            await this.hooks.onSetModel(model, this);
          } else if (this.hooks.scheduler) {
            await this.hooks.scheduler.schedule(Promise.resolve(), `setModel:${this.id}:${model}`);
          }
        } finally {
          this.inFlightReconfigures -= 1;
        }
      },
      applyFlagSettings: async () => {
        this.inFlightReconfigures += 1;
        this.maxConcurrentReconfigures = Math.max(this.maxConcurrentReconfigures, this.inFlightReconfigures);
        try {
          if (this.hooks.scheduler) {
            await this.hooks.scheduler.schedule(Promise.resolve(), `applyFlagSettings:${this.id}`);
          }
        } finally {
          this.inFlightReconfigures -= 1;
        }
      },
      setPermissionMode: async () => {
        this.inFlightReconfigures += 1;
        this.maxConcurrentReconfigures = Math.max(this.maxConcurrentReconfigures, this.inFlightReconfigures);
        try {
          if (this.hooks.scheduler) {
            await this.hooks.scheduler.schedule(Promise.resolve(), `setPermissionMode:${this.id}`);
          }
        } finally {
          this.inFlightReconfigures -= 1;
        }
      },
      setMcpServers: async (servers: NonNullable<Options["mcpServers"]>) => {
        this.inFlightReconfigures += 1;
        this.maxConcurrentReconfigures = Math.max(this.maxConcurrentReconfigures, this.inFlightReconfigures);
        try {
          if (this.hooks.scheduler) {
            await this.hooks.scheduler.schedule(Promise.resolve(), `setMcpServers:${this.id}`);
          }
          this.completedMcpUpdates += 1;
          const added = Object.keys(servers).filter((name) => name !== "offline");
          return { added, removed: [], errors: Object.hasOwn(servers, "offline") ? { offline: "fixture refusal" } : {} };
        } finally {
          this.inFlightReconfigures -= 1;
        }
      },
      interrupt: async (_opts?: { cancelQueued?: boolean }) => {
        this.interruptCalls += 1;
        if (this.hooks.onInterrupt) {
          return await this.hooks.onInterrupt(this);
        }
        if (this.hooks.scheduler) {
          await this.hooks.scheduler.schedule(Promise.resolve(), `interrupt:${this.id}`);
          void this.hooks.scheduler.schedule(Promise.resolve(), `interrupt-result:${this.id}`).then(() => {
            if (this.closed) return;
            const uuids = this.receivedPrompts
              .map((p) => p.uuid)
              .filter((u): u is NonNullable<typeof u> => typeof u === "string");
            this.push(makeSuccessResult(`sdk-session-${this.id}`, uuids));
          });
        }
        return { cancelled: [] };
      },
      initializationResult: async () => ({ capabilities: ["interrupt_cancel_queued_v1"] }),
      supportedModels: async () => [],
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        if (this.hooks.onUsage) {
          return await this.hooks.onUsage();
        }
        return { session: { model_usage: {} } };
      },
    };
    return iterable as unknown as Query;
  }
}

function makeInitMessage(sessionId: string): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    capabilities: ["interrupt_cancel_queued_v1"],
  } as unknown as SDKMessage;
}

function makeSuccessResult(sessionId: string, uuids: string[]): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    session_id: sessionId,
    result: "done",
    is_error: false,
    duration_ms: 10,
    num_turns: 1,
    total_cost_usd: 0.001,
    usage: { input_tokens: 10, output_tokens: 5 },
    modelUsage: {},
    user_message_uuids: uuids,
  } as unknown as SDKMessage;
}

const THREAD_ID = "claude-dst-thread-1";

type ClaudeDstOp =
  | { kind: "startTurn"; model: "claude-sonnet-4-6" | "claude-opus-4-6"; instructions: string; offlineMcp: boolean }
  | { kind: "steerTurn"; delivery: "next" | "now" }
  | { kind: "interruptTurn"; keepTasks: boolean }
  | { kind: "emitTaskStarted" }
  | { kind: "emitTaskDoneAndFollowUp" }
  | { kind: "emitResult" }
  | { kind: "releaseIdle" }
  | { kind: "close" };

const claudeOpArb: fc.Arbitrary<ClaudeDstOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("startTurn" as const),
      model: fc.constantFrom("claude-sonnet-4-6" as const, "claude-opus-4-6" as const),
      instructions: fc.constantFrom("inst-a", "inst-b"),
      offlineMcp: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("steerTurn" as const),
      delivery: fc.constantFrom("next" as const, "now" as const),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("interruptTurn" as const),
      keepTasks: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "emitTaskStarted" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "emitTaskDoneAndFollowUp" as const }) },
  { weight: 4, arbitrary: fc.constant({ kind: "emitResult" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "releaseIdle" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "close" as const }) },
);

describe("ClaudeBackend DST", () => {
  it("preserves single-reconfigure, steer/interrupt fencing, grant conservation, and clean close under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(claudeOpArb, { minLength: 5, maxLength: 16 }),
        async (scheduler, ops) => {
          const store = new MemoryClaudeSessionStore();
          store.seedThread(THREAD_ID);

          const queries: ControllableSdkQuery[] = [];
          let querySeq = 0;
          let latestTurnId: string | undefined;
          let activeTaskId = 0;
          const releaseCounts: number[] = [];
          let interruptingTurnId: string | undefined;
          const invariantErrors: string[] = [];
          let nextTimerId = 1;
          const activeTimers = new Map<number, { cancelled: boolean }>();
          const scheduledSetTimeout = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
            const id = nextTimerId++;
            const entry = { cancelled: false };
            activeTimers.set(id, entry);
            void scheduler.schedule(Promise.resolve(), `timer:${id}:${ms}ms`).then(() => {
              if (entry.cancelled) return;
              activeTimers.delete(id);
              callback();
            });
            return id as unknown as ReturnType<typeof setTimeout>;
          };
          const scheduledClearTimeout = (timer: ReturnType<typeof setTimeout>): void => {
            const id = timer as unknown as number;
            const entry = activeTimers.get(id);
            if (entry) {
              entry.cancelled = true;
              activeTimers.delete(id);
            }
          };

          const backend = new ClaudeBackend({
            store: store as unknown as ClaudeSessionStore,
            inspectInstallation: async () => ({
              authStatus: "signed-in",
              authMethod: "claude-account",
              executable: "/fake/claude",
              version: "2.1.70",
            }),
            discoverModels: async () => [],
            resolveEnv: async () => {
              await scheduler.schedule(Promise.resolve(), "resolveEnv");
              return {};
            },
            emit: async (event: AgentEvent) => {
              const method = event.notification.method;
              if (method === "turn/started") {
                latestTurnId = (event.notification.params as { turn?: { id?: string } }).turn?.id;
              }
              if (method === "turn/completed" || method === "turn/cancelled" || method === "turn/failed") {
                const tid = (event.notification.params as { turnId?: string }).turnId;
                if (tid && tid === interruptingTurnId) interruptingTurnId = undefined;
              }
              await scheduler.schedule(Promise.resolve(), `emit:${method}`);
            },
            request: async () => ({ behavior: "allow" }),
            cancelRequest: async () => {},
            interruptGraceMs: 25,
            taskFollowUpGraceMs: 25,
            liveUsageIntervalMs: 60_000_000,
            setTimeout: scheduledSetTimeout,
            clearTimeout: scheduledClearTimeout,
            query: ((args: Parameters<typeof query>[0]) => {
              const id = ++querySeq;
              const sdkSessionId = `sdk-session-${id}`;
              const controllable = new ControllableSdkQuery(
                id,
                args.options!,
                args.prompt as AsyncIterable<SDKUserMessage>,
                {
                  scheduler,
                  onPrompt: (_msg, q) => {
                    if (q.receivedPrompts.length === 1) {
                      if (q.completedMcpUpdates !== 1) invariantErrors.push(`first prompt preceded MCP setup on query ${q.id}`);
                      q.push(makeInitMessage(sdkSessionId));
                    }
                  },
                },
              );
              queries.push(controllable);
              return controllable.toSdkQuery();
            }) as unknown as typeof query,
          });

          let pendingOps = 0;
          const opPromises: Array<Promise<unknown>> = [];
          const spawnOp = (label: string, kind: ClaudeDstOp["kind"], fn: () => Promise<void>) => {
            pendingOps += 1;
            const p = scheduler
              .schedule(Promise.resolve(), label)
              .then(async () => {
                try {
                  await fn();
                } catch (error) {
                  // The model races starts with active turns, interrupts, and close.
                  // A provider setup failure must still fail the property.
                  if (kind === "startTurn" && !(error instanceof ClaudeTurnActiveError)
                    && !(error instanceof Error && [
                      "Claude backend is closing.",
                      "Claude turn cancelled before sending the prompt.",
                      "Claude stopped before the message was sent.",
                    ].includes(error.message))) {
                    invariantErrors.push(`${label} unexpectedly rejected: ${String(error)}`);
                  }
                } finally {
                  pendingOps -= 1;
                }
              });
            opPromises.push(p);
          };

          for (const [idx, op] of ops.entries()) {
            spawnOp(`op:${idx}:${op.kind}`, op.kind, async () => {
              const currentQuery = queries.at(-1);
              switch (op.kind) {
                case "startTurn": {
                  const slot = releaseCounts.length;
                  releaseCounts.push(0);
                  const started = await backend.startTurn({
                    threadId: THREAD_ID,
                    input: [{ type: "text", text: `turn-${idx}` }],
                    model: op.model,
                    instructions: op.instructions,
                    mcpServers: {
                      healthy: { type: "stdio", command: "fixture-healthy" },
                      ...(op.offlineMcp ? { offline: { type: "stdio" as const, command: "fixture-offline" } } : {}),
                    },
                    onSessionClosed: () => {
                      releaseCounts[slot] = (releaseCounts[slot] ?? 0) + 1;
                    },
                  });
                  latestTurnId = started.turnId;
                  break;
                }
                case "steerTurn": {
                  if (!latestTurnId) break;
                  const targetTurn = latestTurnId;
                  const alreadyInterruptedBeforeSteer = interruptingTurnId === targetTurn;
                  const steered = await backend.steerTurn({
                    threadId: THREAD_ID,
                    expectedTurnId: targetTurn,
                    input: [{ type: "text", text: `steer-${idx}` }],
                    delivery: op.delivery,
                  });
                  if (alreadyInterruptedBeforeSteer) {
                    invariantErrors.push(`steerTurn accepted into already-interrupted turn ${steered.turnId}`);
                  }
                  break;
                }
                case "interruptTurn": {
                  if (!latestTurnId) break;
                  const targetTurn = latestTurnId;
                  interruptingTurnId = targetTurn;
                  await backend.interruptTurn({ threadId: THREAD_ID, turnId: targetTurn }, { keepTasks: op.keepTasks });
                  break;
                }
                case "emitTaskStarted": {
                  if (!currentQuery || currentQuery.closed) break;
                  const tid = `task-${++activeTaskId}`;
                  currentQuery.push({
                    type: "system",
                    subtype: "task_started",
                    session_id: `sdk-session-${currentQuery.id}`,
                    task_id: tid,
                    tool_use_id: `tool-${tid}`,
                    description: "Background work",
                    is_backgrounded: true,
                  } as unknown as SDKMessage);
                  break;
                }
                case "emitTaskDoneAndFollowUp": {
                  if (!currentQuery || currentQuery.closed) break;
                  currentQuery.push({
                    type: "assistant",
                    parent_tool_use_id: null,
                    session_id: `sdk-session-${currentQuery.id}`,
                    message: { id: `fu-${idx}`, content: [{ type: "text", text: "Follow-up" }] },
                  } as unknown as SDKMessage);
                  break;
                }
                case "emitResult": {
                  if (!currentQuery || currentQuery.closed) break;
                  const uuids = currentQuery.receivedPrompts
                    .map((p) => p.uuid)
                    .filter((u): u is NonNullable<typeof u> => typeof u === "string");
                  currentQuery.push(makeSuccessResult(`sdk-session-${currentQuery.id}`, uuids));
                  currentQuery.push({
                    type: "system",
                    subtype: "session_state_changed",
                    session_id: `sdk-session-${currentQuery.id}`,
                    state: "idle",
                  } as unknown as SDKMessage);
                  break;
                }
                case "releaseIdle": {
                  backend.releaseIdleSession(THREAD_ID);
                  break;
                }
                case "close": {
                  await backend.close();
                  break;
                }
              }
            });
          }

          await drainSchedulerUntil(scheduler, () => pendingOps === 0 && scheduler.count() === 0, 600);
          await Promise.allSettled(opPromises);

          // Drain close() with scheduler active so any emits/callbacks during close complete cleanly.
          let closeDone = false;
          const closePromise = backend.close().finally(() => {
            closeDone = true;
          });
          await drainSchedulerUntil(scheduler, () => closeDone && scheduler.count() === 0, 400);
          await closePromise;

          for (const q of queries) {
            expect(q.maxConcurrentReconfigures).toBeLessThanOrEqual(1);
          }
          expect(invariantErrors).toEqual([]);
          // Every onSessionClosed callback must fire exactly once once the backend is closed.
          for (const count of releaseCounts) {
            expect(count).toBe(1);
          }
          expect(backend.hasLiveSession(THREAD_ID)).toBe(false);
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("rejects steerTurn while interruptKeepingTasks is in flight on an interrupted turn", async () => {
    const store = new MemoryClaudeSessionStore();
    store.seedThread(THREAD_ID);
    const interruptGate = deferred<{ cancelled?: string[] }>();
    let activeQuery!: ControllableSdkQuery;

    const backend = new ClaudeBackend({
      store: store as unknown as ClaudeSessionStore,
      inspectInstallation: async () => ({
        authStatus: "signed-in",
        authMethod: "claude-account",
        executable: "/fake/claude",
        version: "2.1.70",
      }),
      discoverModels: async () => [],
      resolveEnv: async () => ({}),
      emit: async () => {},
      request: async () => ({ behavior: "allow" }),
      cancelRequest: async () => {},
      interruptGraceMs: 25,
      query: ((args: Parameters<typeof query>[0]) => {
        activeQuery = new ControllableSdkQuery(1, args.options!, args.prompt as AsyncIterable<SDKUserMessage>, {
          onPrompt: (_msg, q) => {
            if (q.receivedPrompts.length === 1) {
              q.push(makeInitMessage("sdk-int-1"));
              q.push({
                type: "system",
                subtype: "task_started",
                session_id: "sdk-int-1",
                task_id: "task-1",
                tool_use_id: "tool-task-1",
                description: "Keep session alive",
                is_backgrounded: true,
              } as unknown as SDKMessage);
            }
          },
          onInterrupt: async () => await interruptGate.promise,
        });
        return activeQuery.toSdkQuery();
      }) as unknown as typeof query,
    });

    try {
      const started = await backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Start work" }],
      });
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));

      // Start interruptKeepingTasks (suspends inside query.interrupt).
      const interruptPromise = backend.interruptTurn(
        { threadId: THREAD_ID, turnId: started.turnId },
        { keepTasks: true },
      );
      await new Promise<void>((r) => setImmediate(r));
      expect(activeQuery.interruptCalls).toBe(1);

      // Steer arriving while interrupt is in flight MUST be rejected, not pushed into the interrupted turn.
      await expect(
        backend.steerTurn({
          threadId: THREAD_ID,
          expectedTurnId: started.turnId,
          input: [{ type: "text", text: "Late steer" }],
        }),
      ).rejects.toThrow(/no active turn/i);

      interruptGate.resolve({ cancelled: [] });
      await interruptPromise;
    } finally {
      await backend.close();
    }
  });

  it("prevents concurrent continueSession double-reconfigure and reports hasActiveOperation while continuing", async () => {
    const store = new MemoryClaudeSessionStore();
    store.seedThread(THREAD_ID);
    const setModelGate = deferred<void>();
    const setModelEntered = deferred<void>();
    const turn1Done = deferred<void>();
    const queries: ControllableSdkQuery[] = [];

    const backend = new ClaudeBackend({
      store: store as unknown as ClaudeSessionStore,
      inspectInstallation: async () => ({
        authStatus: "signed-in",
        authMethod: "claude-account",
        executable: "/fake/claude",
        version: "2.1.70",
      }),
      discoverModels: async () => [],
      resolveEnv: async () => ({}),
      emit: async (event) => {
        if (event.notification.method === "turn/completed") {
          turn1Done.resolve();
        }
      },
      request: async () => ({ behavior: "allow" }),
      cancelRequest: async () => {},
      query: ((args: Parameters<typeof query>[0]) => {
        const q = new ControllableSdkQuery(queries.length + 1, args.options!, args.prompt as AsyncIterable<SDKUserMessage>, {
          onPrompt: (msg, self) => {
            if (self.receivedPrompts.length === 1) {
              self.push(makeInitMessage("sdk-reconf-1"));
              self.push({
                type: "system",
                subtype: "task_started",
                session_id: "sdk-reconf-1",
                task_id: "task-1",
                tool_use_id: "tool-task-1",
                description: "Keep live session open",
                is_backgrounded: true,
              } as unknown as SDKMessage);
              self.push(makeSuccessResult("sdk-reconf-1", msg.uuid ? [msg.uuid] : []));
              self.push({
                type: "system",
                subtype: "session_state_changed",
                session_id: "sdk-reconf-1",
                state: "idle",
              } as unknown as SDKMessage);
            }
          },
          onSetModel: async () => {
            setModelEntered.resolve();
            await setModelGate.promise;
          },
        });
        queries.push(q);
        return q.toSdkQuery();
      }) as unknown as typeof query,
    });

    try {
      await backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Turn 1" }],
        model: "claude-sonnet-4-6",
      });
      await turn1Done.promise;
      expect(backend.hasLiveSession(THREAD_ID)).toBe(true);
      expect(backend.hasActiveOperation(THREAD_ID)).toBe(false);

      // Start Turn 2 with a different model -> suspends in reconfigure() -> setModelGate.
      const turn2 = backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Turn 2" }],
        model: "claude-opus-4-6",
      });
      await setModelEntered.promise;

      // Turn 2 must claim active operation so a concurrent Turn 3 rejects immediately with ClaudeTurnActiveError
      // instead of racing reconfigure() on the same live SDK query, and sibling lifecycle guards also refuse.
      expect(backend.hasActiveOperation(THREAD_ID)).toBe(true);
      expect(() => backend.assertWorkspaceMovable(THREAD_ID)).toThrow(/active Claude turn/i);
      await expect(
        backend.forkThread({
          sourceThreadId: THREAD_ID,
          cwd: "/tmp/dst-claude-fork",
          executionMode: "default",
        }),
      ).rejects.toThrow(/active Claude turn/i);
      await expect(
        backend.rewindThread({
          threadId: THREAD_ID,
          target: { messageId: "msg-1" },
          mode: "conversation",
        }),
      ).rejects.toThrow(/active Claude turn/i);
      await expect(backend.continueInNewSession(THREAD_ID)).rejects.toBeInstanceOf(ClaudeTurnActiveError);
      await expect(
        backend.startTurn({
          threadId: THREAD_ID,
          input: [{ type: "text", text: "Turn 3 concurrent" }],
          model: "claude-opus-4-6",
        }),
      ).rejects.toBeInstanceOf(ClaudeTurnActiveError);
      expect(queries[0]!.maxConcurrentReconfigures).toBe(1);

      setModelGate.resolve();
      await turn2;
    } finally {
      setModelGate.resolve();
      await backend.close();
    }
  });

  it("never closes a live session out from under a native follow-up turn started while continueSession reconfigure is in flight", async () => {
    const store = new MemoryClaudeSessionStore();
    store.seedThread(THREAD_ID);
    const setModelGate = deferred<void>();
    const setModelEntered = deferred<void>();
    const turn1Done = deferred<void>();
    const followUpStarted = deferred<void>();
    const queries: ControllableSdkQuery[] = [];
    let turnsStarted = 0;

    const backend = new ClaudeBackend({
      store: store as unknown as ClaudeSessionStore,
      inspectInstallation: async () => ({
        authStatus: "signed-in",
        authMethod: "claude-account",
        executable: "/fake/claude",
        version: "2.1.70",
      }),
      discoverModels: async () => [],
      resolveEnv: async () => ({}),
      taskFollowUpGraceMs: 5_000,
      emit: async (event) => {
        if (event.notification.method === "turn/completed") {
          turn1Done.resolve();
        }
        if (event.notification.method === "turn/started") {
          turnsStarted += 1;
          if (turnsStarted === 2) followUpStarted.resolve();
        }
      },
      request: async () => ({ behavior: "allow" }),
      cancelRequest: async () => {},
      query: ((args: Parameters<typeof query>[0]) => {
        const q = new ControllableSdkQuery(queries.length + 1, args.options!, args.prompt as AsyncIterable<SDKUserMessage>, {
          onPrompt: (msg, self) => {
            if (self.receivedPrompts.length === 1) {
              self.push(makeInitMessage("sdk-fu-1"));
              self.push({
                type: "system",
                subtype: "task_started",
                session_id: "sdk-fu-1",
                task_id: "task-1",
                tool_use_id: "tool-task-1",
                description: "Keep live session open",
                is_backgrounded: true,
              } as unknown as SDKMessage);
              self.push(makeSuccessResult("sdk-fu-1", msg.uuid ? [msg.uuid] : []));
              self.push({
                type: "system",
                subtype: "session_state_changed",
                session_id: "sdk-fu-1",
                state: "idle",
              } as unknown as SDKMessage);
            }
          },
          onSetModel: async () => {
            setModelEntered.resolve();
            await setModelGate.promise;
            throw new Error("model switch requires relaunch");
          },
        });
        queries.push(q);
        return q.toSdkQuery();
      }) as unknown as typeof query,
    });

    try {
      await backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Turn 1" }],
        model: "claude-sonnet-4-6",
      });
      await turn1Done.promise;

      // Finish task-1 so processHoldsWork() is false (reconfigure error returns false to relaunch),
      // while the live session stays open in the post-task-notification follow-up grace window.
      queries[0]!.push({
        type: "system",
        subtype: "task_notification",
        session_id: "sdk-fu-1",
        task_id: "task-1",
        status: "completed",
        summary: "done",
      } as unknown as SDKMessage);
      for (let i = 0; i < 4; i += 1) await new Promise<void>((r) => setImmediate(r));
      expect(backend.hasLiveSession(THREAD_ID)).toBe(true);

      // Start Turn 2 -> reconfigure() starts with keepTasks=false and suspends in setModel().
      const turn2 = backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Turn 2" }],
        model: "claude-opus-4-6",
      });
      await setModelEntered.promise;

      // Claude starts its native follow-up turn while Turn 2's reconfigure() is suspended.
      queries[0]!.push({
        type: "assistant",
        parent_tool_use_id: null,
        session_id: "sdk-fu-1",
        message: { id: "fu-1", content: [{ type: "text", text: "Follow-up answer" }] },
      } as unknown as SDKMessage);
      await followUpStarted.promise;

      // setModel() fails -> reconfigure() returns false. continueSession() must see live.turn
      // and throw ClaudeTurnActiveError WITHOUT closing the live session running the follow-up turn!
      setModelGate.resolve();
      await expect(turn2).rejects.toBeInstanceOf(ClaudeTurnActiveError);
      expect(queries[0]!.closed).toBe(false);
    } finally {
      setModelGate.resolve();
      await backend.close();
    }
  });

  it("does not let a rejected peer startTurn steal and prematurely fire carriedReleases during a session relaunch", async () => {
    const store = new MemoryClaudeSessionStore();
    store.seedThread(THREAD_ID);
    const relaunchEmitGate = deferred<void>();
    const relaunchEmitEntered = deferred<void>();
    const relaunchReadGate = deferred<void>();
    const turn1Done = deferred<void>();
    const relaunchReadEntered = deferred<void>();
    let suspendRelaunchEmit = false;
    let suspendStartSessionRead = false;
    let release1Calls = 0;
    let release2Calls = 0;
    let release3Calls = 0;
    let queryCount = 0;

    const backend = new ClaudeBackend({
      store: store as unknown as ClaudeSessionStore,
      inspectInstallation: async () => ({
        authStatus: "signed-in",
        authMethod: "claude-account",
        executable: "/fake/claude",
        version: "2.1.70",
      }),
      discoverModels: async () => [],
      resolveEnv: async () => ({}),
      emit: async (event) => {
        if (event.notification.method === "turn/completed") {
          turn1Done.resolve();
        }
        if (
          suspendRelaunchEmit
          && event.notification.method === "thread/backgroundTasks/updated"
          && (event.notification.params as { tasks?: unknown[] }).tasks?.length === 0
        ) {
          suspendRelaunchEmit = false;
          relaunchEmitEntered.resolve();
          await relaunchEmitGate.promise;
        }
      },
      request: async () => ({ behavior: "allow" }),
      cancelRequest: async () => {},
      query: ((args: Parameters<typeof query>[0]) => {
        const id = ++queryCount;
        const q = new ControllableSdkQuery(id, args.options!, args.prompt as AsyncIterable<SDKUserMessage>, {
          onPrompt: (msg, self) => {
            if (self.receivedPrompts.length === 1) {
              self.push(makeInitMessage(`sdk-rel-${id}`));
              if (id === 1) {
                self.push({
                  type: "system",
                  subtype: "task_started",
                  session_id: `sdk-rel-${id}`,
                  task_id: "t1",
                  tool_use_id: "tool-t1",
                  description: "Hold open",
                  is_backgrounded: true,
                } as unknown as SDKMessage);
              }
              self.push(makeSuccessResult(`sdk-rel-${id}`, msg.uuid ? [msg.uuid] : []));
              self.push({
                type: "system",
                subtype: "session_state_changed",
                session_id: `sdk-rel-${id}`,
                state: "idle",
              } as unknown as SDKMessage);
            }
          },
        });
        return q.toSdkQuery();
      }) as unknown as typeof query,
    });

    store.onRead = async () => {
      // Suspend Turn 2 inside startSession() AFTER old session closed and BEFORE new session enters `sessions`.
      if (suspendStartSessionRead && !backend.hasLiveSession(THREAD_ID)) {
        suspendStartSessionRead = false;
        relaunchReadEntered.resolve();
        await relaunchReadGate.promise;
      }
    };

    try {
      await backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Turn 1" }],
        strictMcpConfig: false,
        onSessionClosed: () => {
          release1Calls += 1;
        },
      });
      await turn1Done.promise;
      expect(release1Calls).toBe(0);

      // Turn 2 changes strictMcpConfig -> triggers relaunch (moves release1 into carriedReleases, closes old live, starts new session).
      suspendRelaunchEmit = true;
      suspendStartSessionRead = true;
      const turn2Promise = backend.startTurn({
        threadId: THREAD_ID,
        input: [{ type: "text", text: "Turn 2 relaunch" }],
        strictMcpConfig: true,
        onSessionClosed: () => {
          release2Calls += 1;
        },
      });
      await relaunchEmitEntered.promise;

      // While Turn 2 is suspended inside closeSession() AFTER `sessions.delete(threadId)` and BEFORE
      // `startSession()` claims `starting` (ONLY `continuing` is set), sibling lifecycle operations must all reject.
      expect(backend.hasLiveSession(THREAD_ID)).toBe(false);
      expect(() => backend.assertWorkspaceMovable(THREAD_ID)).toThrow(/active Claude turn/i);
      await expect(backend.continueInNewSession(THREAD_ID)).rejects.toBeInstanceOf(ClaudeTurnActiveError);
      await expect(
        backend.forkThread({
          sourceThreadId: THREAD_ID,
          cwd: "/tmp/dst-claude-fork",
          executionMode: "default",
        }),
      ).rejects.toThrow(/active Claude turn/i);
      await expect(
        backend.rewindThread({
          threadId: THREAD_ID,
          target: { messageId: "msg-1" },
          mode: "conversation",
        }),
      ).rejects.toThrow(/active Claude turn/i);

      relaunchEmitGate.resolve();
      await relaunchReadEntered.promise;

      // Turn 3 arrives and rejects with ClaudeTurnActiveError.
      await expect(
        backend.startTurn({
          threadId: THREAD_ID,
          input: [{ type: "text", text: "Turn 3 rejected" }],
          onSessionClosed: () => {
            release3Calls += 1;
          },
        }),
      ).rejects.toBeInstanceOf(ClaudeTurnActiveError);

      // Turn 3 MUST NOT have stolen and fired Turn 1's carried release while Turn 2 is still relaunching!
      expect(release1Calls).toBe(0);
      expect(release3Calls).toBe(1);

      relaunchReadGate.resolve();
      await turn2Promise;
      expect(release1Calls).toBe(0);
      expect(release2Calls).toBe(0);
    } finally {
      relaunchEmitGate.resolve();
      relaunchReadGate.resolve();
      await backend.close();
    }

    // Once the relaunched session closes, both release1 and release2 fire exactly once.
    expect(release1Calls).toBe(1);
    expect(release2Calls).toBe(1);
  });
});
