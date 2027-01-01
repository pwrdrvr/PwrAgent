import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonRpcTransport } from "@pwrdrvr/agent-transport";
import type {
  AppServerThreadReviewEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  computeNextCodexArtifactCursor,
} from "@pwragent/owner-core/codex-app-server/completion-recovery";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function completedTurnOutputText(turn: unknown): string {
  const output = (turn as { output?: Array<{ type?: string; text?: string }> } | undefined)?.output;
  return output?.[0]?.type === "text" && typeof output[0].text === "string" ? output[0].text : "";
}

type FakeWireTurn = {
  id: string;
  rootTurnId?: string | null;
  status: "completed" | "failed" | "interrupted" | "inProgress";
  error?: { message: string } | null;
  startedAt?: number | null;
  completedAt?: number | null;
  items: Array<Record<string, unknown>>;
};

type FakeWireThread = {
  id: string;
  status: "idle" | "active" | "systemError";
  turns: FakeWireTurn[];
};

type FakeTransportMode = {
  serverVersion?: string;
  /** Return inline turns directly on thread/read (legacy server). */
  inlineThreadRead?: boolean;
  /** Reject thread/turns/list with method-not-found or ephemeral error. */
  turnsListError?: { code: number; message: string };
  /** Ignore itemsView="notLoaded" and always return itemsView="full". */
  ignoreNotLoadedView?: boolean;
  /** Reject thread/items/list with method-not-found. */
  itemsListUnavailable?: boolean;
  /** Reject thread/turns/items/list with method-not-found too. */
  legacyTurnItemsListUnavailable?: boolean;
  /** Reject deferOutput field on thread/items/list once or always. */
  rejectDeferOutput?: boolean;
  /** Return a repeated nextCursor on page 2 to verify fail-closed cursor handling. */
  repeatNextCursor?: boolean;
  /** Reject thread/read with unmaterialized rollout error. */
  unmaterializedThread?: boolean;
  /** Optional hook to delay or inspect requests. */
  onRequest?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void> | void;
};

type WireStats = {
  threadReadCalls: number;
  turnsListCalls: number;
  itemsListCalls: number;
  legacyItemsListCalls: number;
  headerTurnsReturned: number;
  fullTurnsReturned: number;
  itemRowsReturned: number;
  deferredCommandOutputs: number;
  responseBytes: number;
  turnIdsHydrated: string[];
};

function emptyWireStats(): WireStats {
  return {
    threadReadCalls: 0,
    turnsListCalls: 0,
    itemsListCalls: 0,
    legacyItemsListCalls: 0,
    headerTurnsReturned: 0,
    fullTurnsReturned: 0,
    itemRowsReturned: 0,
    deferredCommandOutputs: 0,
    responseBytes: 0,
    turnIdsHydrated: [],
  };
}

class FakeCodexWireTransport implements JsonRpcTransport {
  static active: FakeCodexWireTransport | undefined;
  static mode: FakeTransportMode = {};
  static threads = new Map<string, FakeWireThread>();
  static stats: WireStats = emptyWireStats();
  static nextTurnToStart = new Map<string, { turnId: string; onStart?: () => void }>();

  private messageHandler: (line: string) => void = () => undefined;
  private closeHandler: (error?: Error) => void = () => undefined;

  constructor() {
    FakeCodexWireTransport.active = this;
  }

  async connect(): Promise<void> {}

  async close(): Promise<void> {
    this.closeHandler();
  }

  setMessageHandler(handler: (line: string) => void): void {
    this.messageHandler = handler;
  }

  setCloseHandler(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  getProcessInfo(): { pid: number; startedAt: number } | undefined {
    return { pid: 4242, startedAt: 0 };
  }

  takeLastStopReport(): { descendants: number; orphansReaped: number } | undefined {
    return undefined;
  }

  emitInbound(payload: unknown): void {
    this.messageHandler(JSON.stringify(payload));
  }

  ownedProcess(): undefined {
    return undefined;
  }

  send(raw: string): void {
    const message = JSON.parse(raw) as {
      id?: number | string;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (message.id === undefined || !message.method) return;
    void this.handle(message.id, message.method, message.params ?? {});
  }

  private reply(id: number | string, result: unknown, trackBytes = false): void {
    const serialized = JSON.stringify(result);
    if (trackBytes) {
      FakeCodexWireTransport.stats.responseBytes += Buffer.byteLength(serialized);
    }
    this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private fail(id: number | string, code: number, message: string): void {
    this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }

  private async handle(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const mode = FakeCodexWireTransport.mode;
    const stats = FakeCodexWireTransport.stats;
    await mode.onRequest?.(method, params);

    if (method === "initialize") {
      const version = mode.serverVersion ?? "0.174.0";
      this.reply(id, {
        userAgent: `codex-app-server/${version} (darwin; arm64)`,
        codexHome: "/tmp/synthetic-codex-home",
        platformFamily: "unix",
        platformOs: "macos",
        methods: [
          "thread/read",
          "thread/turns/list",
          "thread/items/list",
          "thread/resume",
          "thread/revert",
          "turn/start",
        ],
      });
      return;
    }

    if (method === "account/read") {
      this.reply(id, { type: "chatgpt", accountId: "acct-test" });
      return;
    }

    if (method === "thread/list") {
      this.reply(id, { data: [], nextCursor: null });
      return;
    }

    const threadId = String(params.threadId ?? "");
    const thread = FakeCodexWireTransport.threads.get(threadId);

    if (method === "thread/resume") {
      this.reply(id, {
        thread: {
          id: threadId,
          status: { type: thread?.status ?? "idle" },
          historyMode: "paginated",
          ephemeral: false,
          turns: [],
        },
        model: "gpt-5.4",
        modelProvider: "openai",
        cwd: "/tmp/synthetic",
      });
      return;
    }

    if (method === "turn/start") {
      const scripted = FakeCodexWireTransport.nextTurnToStart.get(threadId);
      const turnId = scripted?.turnId ?? `turn-${(thread?.turns.length ?? 0) + 1}`;
      scripted?.onStart?.();
      this.reply(id, { turn: { id: turnId, status: "inProgress" } });
      return;
    }

    if (method === "thread/revert") {
      const beforeTurnId = String(params.beforeTurnId ?? "");
      if (thread) {
        const index = thread.turns.findIndex((turn) => turn.id === beforeTurnId);
        if (index >= 0) {
          thread.turns.splice(index);
        }
      }
      this.reply(id, { updatedAt: Date.now() });
      return;
    }

    if (method === "thread/read") {
      stats.threadReadCalls += 1;
      if (mode.unmaterializedThread) {
        this.fail(id, -32600, "thread not materialized yet (includeTurns unavailable before first user message)");
        return;
      }
      const includeTurns = params.includeTurns === true || mode.inlineThreadRead === true;
      const turns = includeTurns
        ? (thread?.turns ?? []).map((turn) => ({
            id: turn.id,
            rootTurnId: turn.rootTurnId ?? null,
            status: turn.status,
            error: turn.error ?? null,
            startedAt: turn.startedAt ?? null,
            completedAt: turn.completedAt ?? null,
            durationMs: null,
            itemsView: "full",
            items: turn.items,
          }))
        : [];
      if (includeTurns) {
        stats.fullTurnsReturned += turns.length;
      }
      this.reply(id, {
        thread: {
          id: threadId,
          status: { type: thread?.status ?? "idle" },
          historyMode: mode.inlineThreadRead ? "inline" : "paginated",
          ephemeral: false,
          turns,
        },
      }, true);
      return;
    }

    if (method === "thread/turns/list") {
      stats.turnsListCalls += 1;
      if (mode.turnsListError) {
        this.fail(id, mode.turnsListError.code, mode.turnsListError.message);
        return;
      }
      const ordered = params.sortDirection === "asc"
        ? [...(thread?.turns ?? [])]
        : [...(thread?.turns ?? [])].reverse();
      const offset = params.cursor ? Number(params.cursor) : 0;
      const limit = Number(params.limit ?? 100);
      const slice = ordered.slice(offset, offset + limit);
      const wantsFull = params.itemsView === "full" || mode.ignoreNotLoadedView === true;
      const data = slice.map((turn) => ({
        id: turn.id,
        rootTurnId: turn.rootTurnId ?? null,
        status: turn.status,
        error: turn.error ?? null,
        startedAt: turn.startedAt ?? null,
        completedAt: turn.completedAt ?? null,
        durationMs: null,
        itemsView: wantsFull ? "full" : "notLoaded",
        items: wantsFull ? turn.items : [],
      }));
      stats.headerTurnsReturned += data.length;
      if (wantsFull) {
        stats.fullTurnsReturned += data.length;
      }
      const nextOffset = offset + slice.length;
      let nextCursor: string | null = nextOffset < ordered.length ? String(nextOffset) : null;
      if (mode.repeatNextCursor && offset > 0 && nextCursor) {
        nextCursor = String(offset);
      }
      this.reply(id, { data, nextCursor, backwardsCursor: null }, true);
      return;
    }

    if (method === "thread/items/list" || method === "thread/turns/items/list") {
      if (method === "thread/items/list") {
        stats.itemsListCalls += 1;
        if (mode.itemsListUnavailable) {
          this.fail(id, -32601, "Method not found: thread/items/list");
          return;
        }
      } else {
        stats.legacyItemsListCalls += 1;
        if (mode.legacyTurnItemsListUnavailable) {
          this.fail(id, -32601, "Method not found: thread/turns/items/list");
          return;
        }
      }
      const deferOutput = params.deferOutput as { commandExecution?: boolean } | undefined;
      if (deferOutput?.commandExecution && mode.rejectDeferOutput) {
        this.fail(id, -32602, "unknown field `deferOutput`");
        return;
      }
      const turnId = String(params.turnId ?? "");
      const turn = thread?.turns.find((candidate) => candidate.id === turnId);
      const items = turn?.items ?? [];
      const offset = typeof params.cursor === "string" ? Number(params.cursor) : 0;
      const limit = Number(params.limit ?? 100);
      const slice = items.slice(offset, offset + limit);
      if (offset === 0) {
        stats.turnIdsHydrated.push(turnId);
      }
      stats.itemRowsReturned += slice.length;
      const data = slice.map((rawItem) => {
        const isDeferrableCommand =
          deferOutput?.commandExecution === true
          && rawItem.type === "commandExecution"
          && rawItem.status === "completed"
          && (rawItem.exitCode === 0 || rawItem.exitCode === null || rawItem.exitCode === undefined)
          && typeof rawItem.aggregatedOutput === "string"
          && rawItem.aggregatedOutput.length > 0;
        if (isDeferrableCommand) {
          stats.deferredCommandOutputs += 1;
        }
        const item = isDeferrableCommand
          ? { ...rawItem, aggregatedOutput: null }
          : rawItem;
        if (method === "thread/turns/items/list") {
          return item;
        }
        return {
          turnId,
          item,
          ...(isDeferrableCommand ? { outputDeferred: true } : {}),
          startedAtMs: typeof rawItem.startedAtMs === "number" ? rawItem.startedAtMs : null,
          completedAtMs: typeof rawItem.completedAtMs === "number" ? rawItem.completedAtMs : null,
        };
      });
      const nextOffset = offset + slice.length;
      this.reply(id, {
        data,
        nextCursor: nextOffset < items.length ? String(nextOffset) : null,
        backwardsCursor: null,
      }, true);
      return;
    }

    this.reply(id, {});
  }
}

vi.mock("../codex-app-server/stdio-transport", () => ({
  StdioJsonRpcTransport: class StdioJsonRpcTransportMock {
    private readonly inner = new FakeCodexWireTransport();
    connect() { return this.inner.connect(); }
    close() { return this.inner.close(); }
    setMessageHandler(handler: (line: string) => void) { this.inner.setMessageHandler(handler); }
    setCloseHandler(handler: (error?: Error) => void) { this.inner.setCloseHandler(handler); }
    getProcessInfo() { return this.inner.getProcessInfo(); }
    takeLastStopReport() { return this.inner.takeLastStopReport(); }
    send(raw: string) { this.inner.send(raw); }
    ownedProcess() { return this.inner.ownedProcess(); }
  },
}));

function makeOrdinaryTurn(
  turnId: string,
  text: string,
  options?: {
    status?: FakeWireTurn["status"];
    withLargeCommand?: boolean;
    withImageAttachment?: boolean;
    withUsage?: boolean;
    completedAt?: number;
  },
): FakeWireTurn {
  const items: Array<Record<string, unknown>> = [
    { type: "userMessage", id: `${turnId}-user`, content: [{ type: "text", text: `Prompt ${turnId}` }] },
  ];
  if (options?.withLargeCommand) {
    items.push({
      type: "commandExecution",
      id: `${turnId}-cmd`,
      command: "pnpm test",
      cwd: "/tmp/synthetic",
      status: "completed",
      exitCode: 0,
      aggregatedOutput: `cmd-output-${turnId}-${"Z".repeat(8192)}`,
      commandActions: [],
      durationMs: 12,
    });
  }
  if (options?.withImageAttachment) {
    items.push({
      type: "mcpToolCall",
      id: `${turnId}-shot`,
      server: "pwrsnap",
      tool: "capture",
      status: "completed",
      arguments: {},
      result: {
        content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }],
      },
      error: null,
    });
  }
  if (options?.withUsage) {
    items.push({
      type: "tokenUsage",
      id: `${turnId}-usage`,
      tokenUsage: {
        model: "gpt-5.4",
        last: {
          inputTokens: 1_000,
          cachedInputTokens: 400,
          outputTokens: 200,
          reasoningOutputTokens: 0,
          totalTokens: 1_200,
        },
      },
    });
  }
  if (options?.status !== "inProgress") {
    items.push({
      type: "agentMessage",
      id: `${turnId}-msg`,
      text,
      phase: "final",
      memoryCitation: null,
    });
  }
  return {
    id: turnId,
    status: options?.status ?? "completed",
    ...(options?.status === "failed" ? { error: { message: `Turn ${turnId} failed` } } : {}),
    completedAt: options?.completedAt ?? Math.floor(Date.now() / 1000),
    items,
  };
}

function makeNativeReviewTurn(
  turnId: string,
  reviewId: string,
  reviewText: string,
  createdAtMs: number,
  options?: { openOnly?: boolean },
): FakeWireTurn {
  const items: Array<Record<string, unknown>> = [
    { type: "enteredReviewMode", id: `${reviewId}-enter`, review: "Review changes", startedAtMs: createdAtMs - 500 },
  ];
  if (!options?.openOnly) {
    items.push({
      type: "exitedReviewMode",
      id: reviewId,
      review: reviewText,
      completedAtMs: createdAtMs,
    });
  }
  return {
    id: turnId,
    status: options?.openOnly ? "inProgress" : "completed",
    completedAt: options?.openOnly ? null : Math.floor(createdAtMs / 1000),
    items,
  };
}

function makeNativeWorkerTurn(
  turnId: string,
  workerThreadId: string,
  status: "completed" | "running" = "completed",
): FakeWireTurn {
  return {
    id: turnId,
    status: "completed",
    completedAt: Math.floor(Date.now() / 1000),
    items: [
      {
        type: "collabAgentToolCall",
        id: `${turnId}-collab`,
        tool: "wait",
        status: "completed",
        senderThreadId: "parent",
        receiverThreadIds: [workerThreadId],
        prompt: "Check subsystem",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        agentsStates: {
          [workerThreadId]: { status, message: "Done" },
        },
      },
      {
        type: "agentMessage",
        id: `${turnId}-msg`,
        text: `Merged worker ${workerThreadId}`,
        phase: "final",
        memoryCitation: null,
      },
    ],
  };
}

describe("Codex bounded completion recovery", () => {
  let tempDir: string;
  let db: StateDb;
  let store: SqliteOverlayStore;

  beforeEach(() => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb("codex-completion-recovery-");
    tempDir = fixture.tempDir;
    db = StateDb.open(fixture.dbPath);
    store = new SqliteOverlayStore(db);
    FakeCodexWireTransport.mode = {};
    FakeCodexWireTransport.threads.clear();
    FakeCodexWireTransport.stats = emptyWireStats();
    FakeCodexWireTransport.nextTurnToStart.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
    removeTempStateDbDir(tempDir);
  });

  it("differential oracle: recovers reviews, workers, usage, status, and replies across synthetic histories without re-hydrating covered turns", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const kindArb = fc.constantFrom<"ordinary" | "review" | "worker" | "usage" | "failed">(
      "ordinary",
      "review",
      "worker",
      "usage",
      "failed",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(kindArb, { minLength: 3, maxLength: 8 }),
        fc.array(kindArb, { minLength: 1, maxLength: 4 }),
        async (initialKinds, deltaKinds) => {
          FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
          FakeCodexWireTransport.stats = emptyWireStats();
          const threadId = `oracle-${Math.random().toString(36).slice(2, 10)}`;
          const nowMs = Date.now();
          const turns: FakeWireTurn[] = [];
          const expectedReviewIds: string[] = [];
          const expectedWorkerIds: string[] = [];
          const expectedUsageTurnIds: string[] = [];

          const appendByKind = (kind: typeof initialKinds[number], index: number) => {
            const turnId = `t-${index}`;
            if (kind === "review") {
              const reviewId = `rev-${index}`;
              expectedReviewIds.push(reviewId);
              turns.push(makeNativeReviewTurn(turnId, reviewId, `Review findings ${index}`, nowMs - 1000 + index));
            } else if (kind === "worker") {
              const workerId = `worker-${index}`;
              expectedWorkerIds.push(workerId);
              turns.push(makeNativeWorkerTurn(turnId, workerId));
            } else if (kind === "usage") {
              expectedUsageTurnIds.push(turnId);
              turns.push(makeOrdinaryTurn(turnId, `Usage reply ${index}`, { withUsage: true, withLargeCommand: true }));
            } else if (kind === "failed") {
              turns.push(makeOrdinaryTurn(turnId, `Failed partial ${index}`, { status: "failed" }));
            } else {
              turns.push(makeOrdinaryTurn(turnId, `Reply ${index}`, { withLargeCommand: true }));
            }
          };

          initialKinds.forEach((kind, index) => appendByKind(kind, index + 1));
          const firstAcceptedId = `t-${turns.length + 1}`;
          turns.push(makeOrdinaryTurn(firstAcceptedId, "First accepted final reply", { withImageAttachment: true }));

          FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });
          FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: firstAcceptedId });

          const client = new CodexAppServerClient({ directoryResolver: async () => [] });
          const registry = createDesktopBackendRegistry({
            codexClient: client,
            overlayStore: store,
            threadTitleGenerationService: null,
          });
          const importedReviewIds = new Set<string>();
          const restoredWorkerIds = new Set<string>();
          const completedByTurn = new Map<string, string>();

          registry.setPwrAgentThreadTodoHandler({
            add: vi.fn(),
            update: vi.fn(),
            list: vi.fn(),
            resolve: vi.fn(),
            importReviews: (_target, entries) => {
              for (const entry of entries) importedReviewIds.add(entry.id);
              return [];
            },
          });
          vi.spyOn(registryModules(registry).threadDirectoryService, "repairCodexThreadDirectoryRelationship")
            .mockResolvedValue(undefined);
          vi.spyOn(registryModules(registry).subAgentMonitorService, "restoreCodexNativeSubAgentsFromReplay")
            .mockImplementation(async (_tid, replay) => {
              for (const entry of replay.entries) {
                if (entry.type !== "activity") continue;
                for (const detail of entry.details) {
                  if (detail.command?.subAgent?.origin !== "codex-native") continue;
                  for (const agent of detail.command.subAgent.agents) {
                    restoredWorkerIds.add(agent.threadId);
                  }
                }
              }
            });
          registry.onEvent(({ backend, notification }) => {
            if (backend !== "codex" || notification.method !== "turn/completed") return;
            if (notification.params.threadId !== threadId) return;
            const turnId = notification.params.turnId ?? "";
            completedByTurn.set(turnId, completedTurnOutputText(notification.params.turn));
          });

          try {
            // Cold first accepted turn: recovers everything once and establishes cursor.
            await registry.startTurn({
              backend: "codex",
              threadId,
              input: [{ type: "text", text: "First run" }],
            });
            await vi.waitFor(() => expect(completedByTurn.get(firstAcceptedId)).toBe("First accepted final reply"));
            await vi.waitFor(async () => {
              expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe(firstAcceptedId);
            });

            // Append new offline delta turns + second accepted turn.
            const offset = turns.length;
            deltaKinds.forEach((kind, index) => appendByKind(kind, offset + index + 1));
            const secondAcceptedId = `t-${turns.length + 1}`;
            turns.push(makeOrdinaryTurn(secondAcceptedId, "Second accepted final reply", { withLargeCommand: true }));
            FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: secondAcceptedId });
            FakeCodexWireTransport.stats = emptyWireStats();

            await registry.startTurn({
              backend: "codex",
              threadId,
              input: [{ type: "text", text: "Second run" }],
            });
            await vi.waitFor(() => expect(completedByTurn.get(secondAcceptedId)).toBe("Second accepted final reply"));
            await vi.waitFor(async () => {
              expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe(secondAcceptedId);
            });

            // Differential oracle assertions: every eligible review, worker, usage line, and reply matches full replay.
            for (const reviewId of expectedReviewIds) {
              expect(importedReviewIds.has(reviewId)).toBe(true);
            }
            for (const workerId of expectedWorkerIds) {
              expect(restoredWorkerIds.has(workerId)).toBe(true);
            }
            const pricing = await store.readThreadPricing({ backend: "codex", threadId });
            for (const usageTurnId of expectedUsageTurnIds) {
              expect(pricing.lines.some((line) => line.turnId === usageTurnId)).toBe(true);
            }

            // Boundedness assertion: second turn NEVER re-hydrated any turn from the initial covered history!
            const initialTurnIds = new Set(turns.slice(0, offset).map((turn) => turn.id));
            for (const hydratedId of FakeCodexWireTransport.stats.turnIdsHydrated) {
              expect(initialTurnIds.has(hydratedId)).toBe(false);
            }
            expect(FakeCodexWireTransport.stats.turnIdsHydrated).toHaveLength(deltaKinds.length + 1);
          } finally {
            await registry.close();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("startup: recovers two large threads across restart from durable SQLite cursors including an offline native review", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadA = "startup-thread-a";
    const threadB = "startup-thread-b";
    const turnsA = Array.from({ length: 200 }, (_, i) =>
      makeOrdinaryTurn(`a-${i + 1}`, `A reply ${i + 1}`, { withLargeCommand: true }),
    );
    const turnsB = Array.from({ length: 200 }, (_, i) =>
      makeOrdinaryTurn(`b-${i + 1}`, `B reply ${i + 1}`, { withLargeCommand: true }),
    );
    FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
    FakeCodexWireTransport.threads.set(threadA, { id: threadA, status: "idle", turns: turnsA });
    FakeCodexWireTransport.threads.set(threadB, { id: threadB, status: "idle", turns: turnsB });

    // Session 1: foreground open covers both threads and persists durable cursors.
    const client1 = new CodexAppServerClient({ directoryResolver: async () => [] });
    const registry1 = createDesktopBackendRegistry({
      codexClient: client1,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    try {
      await registry1.readThread({ backend: "codex", threadId: threadA });
      await registry1.readThread({ backend: "codex", threadId: threadB });
      expect((await store.readCodexArtifactCursor(threadA))?.coveredTurnId).toBe("a-200");
      expect((await store.readCodexArtifactCursor(threadB))?.coveredTurnId).toBe("b-200");
    } finally {
      await registry1.close();
    }

    // While offline: an inline native review completed on thread B, then startup resumes both threads.
    turnsA.push(makeOrdinaryTurn("a-201", "A resumed startup reply", { withLargeCommand: true }));
    turnsB.push(makeNativeReviewTurn("b-201-review", "offline-review-b", "Offline review finding", Date.now() - 500));
    turnsB.push(makeOrdinaryTurn("b-202", "B resumed startup reply", { withLargeCommand: true }));
    FakeCodexWireTransport.nextTurnToStart.set(threadA, { turnId: "a-201" });
    FakeCodexWireTransport.nextTurnToStart.set(threadB, { turnId: "b-202" });
    FakeCodexWireTransport.stats = emptyWireStats();

    // Session 2 (fresh startup against the same StateDb).
    const client2 = new CodexAppServerClient({ directoryResolver: async () => [] });
    const registry2 = createDesktopBackendRegistry({
      codexClient: client2,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    const imported: AppServerThreadReviewEntry[] = [];
    registry2.setPwrAgentThreadTodoHandler({
      add: vi.fn(),
      update: vi.fn(),
      list: vi.fn(),
      resolve: vi.fn(),
      importReviews: (_target, entries) => {
        imported.push(...entries);
        return [];
      },
    });
    const completed = new Map<string, string>();
    registry2.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/completed") {
        completed.set(notification.params.threadId, completedTurnOutputText(notification.params.turn));
      }
    });

    try {
      await Promise.all([
        registry2.startTurn({ backend: "codex", threadId: threadA, input: [{ type: "text", text: "Continue A" }] }),
        registry2.startTurn({ backend: "codex", threadId: threadB, input: [{ type: "text", text: "Continue B" }] }),
      ]);
      await vi.waitFor(() => {
        expect(completed.get(threadA)).toBe("A resumed startup reply");
        expect(completed.get(threadB)).toBe("B resumed startup reply");
      });
      // Offline review on thread B was recovered without opening the transcript.
      expect(imported.filter((entry) => entry.displayText === undefined).map((entry) => entry.id))
        .toEqual(["offline-review-b"]);
      // Only 3 turns hydrated across 403 total turns (a-201, b-201-review, b-202)!
      expect(FakeCodexWireTransport.stats.turnIdsHydrated.sort()).toEqual(["a-201", "b-201-review", "b-202"]);
      // Command outputs on the hydrated turns were deferred across stdio.
      expect(FakeCodexWireTransport.stats.deferredCommandOutputs).toBe(2);
      expect((await store.readCodexArtifactCursor(threadA))?.coveredTurnId).toBe("a-201");
      expect((await store.readCodexArtifactCursor(threadB))?.coveredTurnId).toBe("b-202");
    } finally {
      await registry2.close();
    }
  });

  it("handles stale/overlapping work: in-progress skip, foreground-ahead cursor match, rewind invalidation, and retry after failed review import", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "overlap-thread";
    const turns: FakeWireTurn[] = [
      makeOrdinaryTurn("t-1", "First reply"),
      makeOrdinaryTurn("t-2", "Second reply"),
    ];
    FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
    FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });
    await store.setCodexArtifactCursor(threadId, { v: 1, coveredTurnId: "t-2", coveredAt: Date.now() });

    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    let failReviewOnce = true;
    const importedIds: string[] = [];
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(),
      update: vi.fn(),
      list: vi.fn(),
      resolve: vi.fn(),
      importReviews: (_target, entries) => {
        if (failReviewOnce) {
          failReviewOnce = false;
          return entries.map((entry) => entry.id);
        }
        importedIds.push(
          ...entries.filter((entry) => entry.displayText === undefined).map((entry) => entry.id),
        );
        return [];
      },
    });
    const completedTurns: string[] = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/completed" && notification.params.threadId === threadId) {
        completedTurns.push(notification.params.turnId ?? "");
      }
    });

    try {
      // 1) Normal in-progress accepted turn with warm cursor: zero thread/items/list calls and zero SQLite writes!
      turns.push(makeOrdinaryTurn("t-3", "", { status: "inProgress" }));
      FakeCodexWireTransport.threads.get(threadId)!.status = "active";
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-3" });
      FakeCodexWireTransport.stats = emptyWireStats();

      const inProgressWrites = await measureSqliteWrites(async () => {
        await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Live work" }] });
        await vi.waitFor(() => expect(FakeCodexWireTransport.stats.turnsListCalls).toBeGreaterThanOrEqual(1));
        for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      });
      expect(FakeCodexWireTransport.stats.itemsListCalls).toBe(0);
      expect(completedTurns).toEqual([]);
      expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-2");
      // startTurn may persist thread metadata once, but in-progress recovery
      // writes zero cursor rows.
      expect(
        inProgressWrites.writes.tables.find((table) => table.table === "codex_artifact_cursors"),
      ).toBeUndefined();

      // Finish t-3 live so registry accepts next turn.
      turns[2] = makeOrdinaryTurn("t-3", "Third finished");
      FakeCodexWireTransport.threads.get(threadId)!.status = "idle";
      FakeCodexWireTransport.active!.emitInbound({
        method: "turn/completed",
        params: { threadId, turnId: "t-3", turn: { id: "t-3", status: "completed", output: [] } },
      });
      await vi.waitFor(() => expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false));

      // 2) Failed review import on t-4 pins cursor at t-3; next turn t-5 retries and succeeds!
      turns.push(makeNativeReviewTurn("t-4", "retry-review", "Must retry import", Date.now()));
      turns.push(makeOrdinaryTurn("t-5", "Fifth reply"));
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-5" });
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Trigger review import" }] });
      await vi.waitFor(() => expect(completedTurns).toContain("t-5"));
      expect(importedIds).toEqual([]);
      expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-3");

      // Next turn retries t-4's review and advances cursor to t-6!
      turns.push(makeOrdinaryTurn("t-6", "Sixth reply"));
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-6" });
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Retry review import" }] });
      await vi.waitFor(() => expect(completedTurns).toContain("t-6"));
      await vi.waitFor(() => expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false));
      expect(importedIds).toEqual(["retry-review"]);
      expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-6");

      // 3) Rewind invalidates the durable cursor; next recovery rescans cleanly.
      FakeCodexWireTransport.active!.emitInbound({
        method: "turn/completed",
        params: { threadId, turnId: "t-6", turn: { id: "t-6", status: "completed", output: [] } },
      });
      await vi.waitFor(() => expect(registryModules(registry).turnState.hasRetry(threadId)).toBe(false));
      await registry.rewindThread({
        backend: "codex",
        threadId,
        mode: "conversation",
        target: { messageId: "t-3-user", turnId: "t-3" },
      });
      await vi.waitFor(async () => {
        expect(await store.readCodexArtifactCursor(threadId)).toBeUndefined();
      });
      turns.push(makeOrdinaryTurn("t-7", "Post-rewind reply"));
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-7" });
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "After rewind" }] });
      await vi.waitFor(() => expect(completedTurns).toContain("t-7"));
      expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-7");
    } finally {
      await registry.close();
    }
  });

  it("recovers accepted turn reply when a foreground readThread already advanced coveredTurnId to recoverTurnId", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "foreground-ahead";
    const turns: FakeWireTurn[] = [
      makeOrdinaryTurn("t-1", "Earlier reply"),
      makeOrdinaryTurn("t-2", "Foreground-already-covered reply"),
    ];
    FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
    FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });
    // Pre-seed cursor right at t-2 (simulating foreground readThread winning the race before setTimeout(0)).
    await store.setCodexArtifactCursor(threadId, { v: 1, coveredTurnId: "t-2", coveredAt: Date.now() });
    FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-2" });

    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    const completed = vi.fn();
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/completed" && notification.params.threadId === threadId) {
        completed(notification.params);
      }
    });
    try {
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Check reply" }] });
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(completed.mock.calls[0]?.[0]).toMatchObject({
        turnId: "t-2",
        turn: { output: [{ type: "text", text: "Foreground-already-covered reply" }] },
      });
      // Only t-2 hydrated, NOT t-1!
      expect(FakeCodexWireTransport.stats.turnIdsHydrated).toEqual(["t-2"]);
    } finally {
      await registry.close();
    }
  });

  it("wire transport: preserves queued older worker behind in-flight repair, split native reviews, attachments, and monotonic cursor under overlapping reads", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "wire-invariants";
    const turns: FakeWireTurn[] = [
      makeNativeWorkerTurn("t-1", "older-wire-worker"),
      makeOrdinaryTurn("t-2", "Second reply with image", { withImageAttachment: true }),
    ];
    FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
    FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });

    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const modules = registryModules(registry);
    vi.spyOn(modules.threadDirectoryService, "repairCodexThreadDirectoryRelationship").mockResolvedValue(undefined);
    const repairSpy = vi.spyOn(modules.subAgentMonitorService, "restoreCodexNativeSubAgentsFromReplay")
      .mockResolvedValue(undefined)
      .mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
    const importedReviews: string[] = [];
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(),
      update: vi.fn(),
      list: vi.fn(),
      resolve: vi.fn(),
      importReviews: (_target, entries) => {
        importedReviews.push(...entries.filter((e) => e.displayText === undefined).map((e) => e.id));
        return [];
      },
    });
    const completed = new Map<string, string>();
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/completed" && notification.params.threadId === threadId) {
        completed.set(notification.params.turnId ?? "", completedTurnOutputText(notification.params.turn));
      }
    });

    try {
      // Hold first repair in flight, then queue fuller replay with older-wire-worker.
      await registry.readThread({ backend: "codex", threadId });
      await entered.promise;
      await registry.readThread({ backend: "codex", threadId });

      // Append an open split native review + its child turn, then an accepted turn.
      // Because t-3-review is open (enteredReviewMode without exitedReviewMode),
      // cursor must NOT advance past t-3-review.
      turns.push(makeNativeReviewTurn("t-3-review", "split-rev", "Unused", Date.now(), { openOnly: true }));
      turns.push({
        id: "t-4-child",
        rootTurnId: "t-3-review",
        status: "completed",
        completedAt: Math.floor(Date.now() / 1000),
        items: [{ type: "agentMessage", id: "t-4-msg", text: "Inner review work", phase: "commentary", memoryCitation: null }],
      });
      turns.push(makeOrdinaryTurn("t-5", "Accepted turn with attachment", { withImageAttachment: true }));
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-5" });

      // Verify tool output image attachment survives delta normalization.
      const deltaWithAttachment = await client.readThreadCompletionDelta({
        threadId,
        recoverTurnId: "t-5",
        coveredTurnId: "t-2",
      });
      expect(deltaWithAttachment.replay.entries.some(
        (entry) => entry.type === "message"
          && entry.role === "assistant"
          && entry.turn?.id === "t-5"
          && Boolean(entry.parts?.some((part) => part.type === "image")),
      )).toBe(true);

      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Run t-5" }] });
      await vi.waitFor(() => expect(completed.get("t-5")).toBe("Accepted turn with attachment"));

      // Release blocked repair: second repair MUST still carry older-wire-worker!
      release.resolve();
      await vi.waitFor(() => expect(repairSpy).toHaveBeenCalledTimes(2));
      expect(
        repairSpy.mock.calls[1]?.[1].entries.some(
          (entry) => entry.type === "activity" && entry.details.some(
            (detail) => detail.command?.subAgent?.agents.some((agent) => agent.threadId === "older-wire-worker"),
          ),
        ),
      ).toBe(true);
      // Cursor stays pinned at t-2 while t-3-review is still open!
      await vi.waitFor(async () => {
        expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-2");
      });

      // Now close t-3-review with exitedReviewMode and run t-6: review imports and cursor advances to t-6!
      turns[2] = makeNativeReviewTurn("t-3-review", "split-rev", "Split review landed.", Date.now());
      turns.push(makeOrdinaryTurn("t-6", "After split review"));
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-6" });
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Run t-6" }] });
      await vi.waitFor(() => expect(completed.get("t-6")).toBe("After split review"));
      expect(importedReviews).toEqual(["split-rev"]);
      await vi.waitFor(async () => {
        expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-6");
      });

      // Overlapping stale recovery: pause a read for t-6 while t-7 advances cursor to t-7.
      let pauseRead = true;
      const stalePaused = Promise.withResolvers<void>();
      const releaseStale = Promise.withResolvers<void>();
      FakeCodexWireTransport.mode = {
        serverVersion: "0.174.0",
        onRequest: async (method) => {
          if (pauseRead && method === "thread/turns/list") {
            pauseRead = false;
            stalePaused.resolve();
            await releaseStale.promise;
          }
        },
      };
      const staleRead = registry.readThread({ backend: "codex", threadId });
      await stalePaused.promise;

      turns.push(makeOrdinaryTurn("t-7", "Newer turn 7"));
      FakeCodexWireTransport.nextTurnToStart.set(threadId, { turnId: "t-7" });
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Run t-7" }] });
      await vi.waitFor(() => expect(completed.get("t-7")).toBe("Newer turn 7"));
      expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-7");

      releaseStale.resolve();
      await staleRead;
      // Stale read MUST NOT regress durable cursor from t-7 back to t-6!
      expect((await store.readCodexArtifactCursor(threadId))?.coveredTurnId).toBe("t-7");
    } finally {
      release.resolve();
      await registry.close();
    }
  });

  it.each([
    {
      name: "thread/turns/list method unavailable -> inline thread/read fallback with cursor slice",
      mode: { serverVersion: "0.174.0", turnsListError: { code: -32601, message: "Method not found: thread/turns/list" } },
      expectInlineFallback: true,
      expectComplete: true,
    },
    {
      name: "ephemeral thread refuses thread/turns/list -> inline thread/read fallback",
      mode: { serverVersion: "0.174.0", turnsListError: { code: -32600, message: "ephemeral threads do not support thread/turns/list" } },
      expectInlineFallback: true,
      expectComplete: true,
    },
    {
      name: "server ignores itemsView=notLoaded and returns full turns -> bounded limit, zero items/list calls",
      mode: { serverVersion: "0.150.0", ignoreNotLoadedView: true },
      expectInlineFallback: false,
      expectComplete: true,
    },
    {
      name: "thread/items/list unavailable -> falls back to thread/turns/items/list",
      mode: { serverVersion: "0.174.0", itemsListUnavailable: true },
      expectInlineFallback: false,
      expectComplete: true,
    },
    {
      name: "both item-list endpoints unavailable -> falls back to thread/turns/list(itemsView=full)",
      mode: { serverVersion: "0.174.0", itemsListUnavailable: true, legacyTurnItemsListUnavailable: true },
      expectInlineFallback: false,
      expectComplete: true,
    },
    {
      name: "deferOutput unsupported -> retries thread/items/list without deferOutput",
      mode: { serverVersion: "0.174.0", rejectDeferOutput: true },
      expectInlineFallback: false,
      expectComplete: true,
    },
  ])("provider capability failure: $name", async ({ mode, expectInlineFallback, expectComplete }) => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "cap-thread";
    const turns = Array.from({ length: 20 }, (_, i) =>
      makeOrdinaryTurn(`t-${i + 1}`, `Reply ${i + 1}`, { withLargeCommand: true }),
    );
    FakeCodexWireTransport.mode = mode;
    FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });

    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    try {
      const result = await client.readThreadCompletionDelta({
        threadId,
        recoverTurnId: "t-20",
        coveredTurnId: "t-19",
      });
      expect(result.coverage.complete).toBe(expectComplete);
      expect(result.coverage.matchedCursor).toBe(true);
      expect(result.metrics.usedInlineFallback).toBe(expectInlineFallback);
      if (mode.rejectDeferOutput) {
        expect(result.metrics.usedDeferredCommandOutput).toBe(false);
      }
      expect(result.metrics.projectedTurns).toBe(1);
      expect(result.replay.entries.some(
        (entry) => entry.type === "message" && entry.role === "assistant" && entry.text === "Reply 20",
      )).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("provider capability failure: repeated nextCursor fails closed without advancing cursor, and unmaterialized thread returns empty", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "cap-loop-thread";
    const turns = Array.from({ length: 250 }, (_, i) => makeOrdinaryTurn(`t-${i + 1}`, `Reply ${i + 1}`));
    FakeCodexWireTransport.mode = { serverVersion: "0.174.0", repeatNextCursor: true };
    FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });

    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    try {
      const looped = await client.readThreadCompletionDelta({
        threadId,
        recoverTurnId: "t-250",
      });
      expect(looped.coverage.complete).toBe(false);
      expect(computeNextCodexArtifactCursor({
        previousCoveredTurnId: undefined,
        coverage: looped.coverage,
        failedReviewTurnIds: new Set(),
        failedReviewWithoutTurnId: false,
        usagePersisted: true,
        workersRepaired: true,
      })).toBeUndefined();

      FakeCodexWireTransport.mode = { serverVersion: "0.174.0", unmaterializedThread: true };
      const unmaterialized = await client.readThreadCompletionDelta({
        threadId: "unmaterialized",
        recoverTurnId: "t-1",
      });
      expect(unmaterialized.replay.entries).toEqual([]);
      expect(unmaterialized.coverage.complete).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("keeps SQLite cursor writes within checked-in budget (1 commit on advance, 0 commits on repeat or clear-absent)", async () => {
    const threadId = "budget-thread";
    const first = await measureSqliteWrites(async () => {
      await store.setCodexArtifactCursor(threadId, { v: 1, coveredTurnId: "turn-1", coveredAt: 1_000 });
      // Repeat write for same turn must do zero writes.
      await store.setCodexArtifactCursor(threadId, { v: 1, coveredTurnId: "turn-1", coveredAt: 2_000 });
    });
    expectSqliteWriteBudget({
      scenario: "codex-artifact-cursor-advance",
      note: "Advance one Codex artifact cursor once; repeated observations of the same settled turn write nothing (~8.3 KB WAL per settled turn; ~0.83 MB/day at 100 settled Codex turns/day).",
      writes: first.writes,
    });

    const repeat = await measureSqliteWrites(async () => {
      await store.setCodexArtifactCursor(threadId, { v: 1, coveredTurnId: "turn-1", coveredAt: 3_000 });
    });
    expect(repeat.writes.commits).toBe(0);
    expect(repeat.writes.walBytes).toBe(0);

    const cleared = await measureSqliteWrites(async () => {
      await store.clearCodexArtifactCursor(threadId);
      await store.clearCodexArtifactCursor(threadId);
    });
    expect(cleared.writes.commits).toBe(1);
  });

  it("scaling budget: keeps warm completion recovery O(1) across 100/200/400-turn histories and bulk-pages gaps > 8 turns", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    try {
      for (const historySize of [100, 200, 400]) {
        const threadId = `scaling-${historySize}`;
        const turns: FakeWireTurn[] = [];
        for (let i = 1; i <= historySize; i += 1) {
          turns.push(makeOrdinaryTurn(`t-${i}`, `Reply ${i}`));
        }
        FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
        FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });
        FakeCodexWireTransport.stats = emptyWireStats();

        const result = await client.readThreadCompletionDelta({
          threadId,
          recoverTurnId: `t-${historySize}`,
          coveredTurnId: `t-${historySize - 1}`,
        });
        expect(result.coverage.complete).toBe(true);
        expect(result.coverage.matchedCursor).toBe(true);
        expect(result.metrics.headerTurnsRead).toBe(8);
        expect(result.metrics.hydratedTurns).toBe(1);
        expect(result.metrics.projectedTurns).toBe(1);
        expect(result.replay.entries.length).toBe(2);
        expect(FakeCodexWireTransport.stats.threadReadCalls).toBe(1);
        expect(FakeCodexWireTransport.stats.turnsListCalls).toBe(1);
        expect(FakeCodexWireTransport.stats.itemsListCalls).toBe(1);
        expect(FakeCodexWireTransport.stats.turnIdsHydrated).toEqual([`t-${historySize}`]);
      }

      // Gap > 8 turns (15 uncovered turns out of 200) must fall back to a
      // single bulk itemsView:"full" page instead of 15 per-turn item RPCs
      // or 2+16+100 tiny pages.
      FakeCodexWireTransport.stats = emptyWireStats();
      const gapResult = await client.readThreadCompletionDelta({
        threadId: "scaling-200",
        recoverTurnId: "t-200",
        coveredTurnId: "t-185",
      });
      expect(gapResult.coverage.complete).toBe(true);
      expect(gapResult.coverage.matchedCursor).toBe(true);
      expect(gapResult.coverage.scannedTurns.length).toBe(15);
      expect(FakeCodexWireTransport.stats.itemsListCalls).toBe(0);
      // 2 notLoaded header pages (8 + 100) to find t-185 + 1 bulk full page (limit 100) = 3 turnsList calls.
      expect(FakeCodexWireTransport.stats.turnsListCalls).toBe(3);
    } finally {
      await client.close();
    }
  });

  it("recovers recoverTurnId on paginated path even when coveredTurnId is already ahead of it (same page and >1 page ahead)", async () => {
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const threadId = "cursor-ahead-of-recover";
    const turns = Array.from({ length: 25 }, (_, i) =>
      makeOrdinaryTurn(`t-${i + 1}`, `Reply ${i + 1}`),
    );
    FakeCodexWireTransport.mode = { serverVersion: "0.174.0" };
    FakeCodexWireTransport.threads.set(threadId, { id: threadId, status: "idle", turns });

    const client = new CodexAppServerClient({ directoryResolver: async () => [] });
    try {
      // Case A: coveredTurnId is 3 turns ahead of recoverTurnId (within first page of 8).
      FakeCodexWireTransport.stats = emptyWireStats();
      const samePage = await client.readThreadCompletionDelta({
        threadId,
        recoverTurnId: "t-22",
        coveredTurnId: "t-25",
      });
      expect(samePage.coverage.complete).toBe(true);
      expect(samePage.coverage.matchedCursor).toBe(true);
      expect(samePage.coverage.alreadyCoveredTurnIds).toEqual(["t-22"]);
      expect(samePage.replay.entries.some(
        (entry) => entry.type === "message" && entry.role === "assistant" && entry.text === "Reply 22",
      )).toBe(true);
      expect(FakeCodexWireTransport.stats.turnsListCalls).toBe(1);
      expect(FakeCodexWireTransport.stats.turnIdsHydrated).toEqual(["t-22"]);

      // Case B: coveredTurnId is 15 turns ahead of recoverTurnId (>1 page ahead).
      // Must hydrate t-10 directly via thread/items/list without walking older pages.
      FakeCodexWireTransport.stats = emptyWireStats();
      const olderPage = await client.readThreadCompletionDelta({
        threadId,
        recoverTurnId: "t-10",
        coveredTurnId: "t-25",
      });
      expect(olderPage.coverage.complete).toBe(true);
      expect(olderPage.coverage.matchedCursor).toBe(true);
      expect(olderPage.coverage.alreadyCoveredTurnIds).toEqual(["t-10"]);
      expect(olderPage.replay.entries.some(
        (entry) => entry.type === "message" && entry.role === "assistant" && entry.text === "Reply 10",
      )).toBe(true);
      expect(FakeCodexWireTransport.stats.turnsListCalls).toBe(1);
      expect(FakeCodexWireTransport.stats.turnIdsHydrated).toEqual(["t-10"]);
    } finally {
      await client.close();
    }
  });

  it("removes codex_artifact_cursors rows when forgetThreadArchiveStates purges a Codex thread", async () => {
    await store.setCodexArtifactCursor("purge-me", { v: 1, coveredTurnId: "t-5", coveredAt: 1_000 });
    await store.setCodexArtifactCursor("keep-me", { v: 1, coveredTurnId: "t-9", coveredAt: 1_000 });

    await store.forgetThreadArchiveStates([
      { backend: "codex", threadId: "purge-me" },
      { backend: "claude", threadId: "keep-me" },
    ]);

    expect(await store.readCodexArtifactCursor("purge-me")).toBeUndefined();
    expect((await store.readCodexArtifactCursor("keep-me"))?.coveredTurnId).toBe("t-9");
  });
});
