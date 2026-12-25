import fc from "fast-check";
import { expect, it } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { HistoryProjection, type HistoryRequest } from "../app-server/pwf3-history-projection";
import { createDesktopHistoryAdapter } from "../federation/pwf3-desktop-history-adapter";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const signal = new AbortController().signal;

function makeMessage(id: string, turnId: string, text: string, role: "user" | "assistant" = "assistant"): AppServerThreadEntry {
  return { type: "message", id, role, text, turn: { id: turnId } };
}

function makePage(entries: AppServerThreadEntry[], previousCursor?: string): AppServerReadThreadResponse {
  return {
    ...thread,
    fetchedAt: 0,
    replay: {
      entries,
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: !!previousCursor, previousCursor },
    },
  };
}

function createInMemoryStack(options: {
  entries: () => AppServerThreadEntry[];
  cursor: () => { epoch: bigint; seq: bigint };
  activeTurnId: () => string | undefined;
  pageSize?: number;
  onRead?: (callIndex: number, before: string | undefined) => void;
  interceptHistoryRead?: (
    callIndex: number,
    request: HistoryRequest,
    next: () => ReturnType<HistoryProjection["read"]>,
  ) => ReturnType<HistoryProjection["read"]>;
}) {
  let providerCalls = 0;
  let historyReadCalls = 0;
  const host = createDesktopHistoryAdapter({
    registry: {
      getActiveTurnForThread: () => {
        const turnId = options.activeTurnId();
        return turnId ? { turnId } as never : undefined;
      },
      readThread: async ({ before, limit }) => {
        const callIndex = providerCalls++;
        const all = options.entries().slice();
        options.onRead?.(callIndex, before);
        const pageSize = options.pageSize ?? Math.max(all.length, limit ?? 20, 1);
        const end = before !== undefined ? Number(before) : all.length;
        const start = Math.max(0, end - pageSize);
        return makePage(all.slice(start, end), start > 0 ? String(start) : undefined);
      },
    },
    cursor: options.cursor,
    visible: () => true,
  });
  const projection = new HistoryProjection(host("viewer")!.capture);
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "viewer",
    remoteInstanceId: "owner",
    sendEnvelope: () => { throw new Error("unexpected compatibility fallback"); },
  });
  const client = {
    desktopHistory: true,
    shareRead: (_req: unknown, load: () => Promise<unknown>) => load(),
    history: {
      read: async (request: HistoryRequest, _budget: number, abortSignal: AbortSignal) => {
        const callIndex = historyReadCalls++;
        const run = async () => {
          try {
            return await projection.read(request, abortSignal);
          } catch (error) {
            if (error instanceof Error && "code" in error && typeof error.code === "number"
              && Object.hasOwn(wireRetryable, error.code)) {
              return failure(error.code as E);
            }
            throw error;
          }
        };
        return options.interceptHistoryRead
          ? options.interceptHistoryRead(callIndex, request, run)
          : run();
      },
    },
  };
  const backend = new DesktopRemoteBackend(() => client as never, () => [], rpc);
  return {
    backend,
    projection,
    capture: host("viewer")!.capture,
    get providerCalls() { return providerCalls; },
    get historyReadCalls() { return historyReadCalls; },
  };
}

// Counterexample 1: owner live capture re-captures cleanly when the same-epoch
// seq advances during provider.snapshot, returning fresh consistent data and cursor.
it("counterexample: owner live capture re-captures on mid-read seq advance with consistent cursor", async () => {
  const cursor = { epoch: 1n, seq: 1n };
  let activeTurnId: string | undefined = "active";
  const entries: AppServerThreadEntry[] = [makeMessage("m1", "active", "part-1")];
  const stack = createInMemoryStack({
    entries: () => entries,
    cursor: () => cursor,
    activeTurnId: () => activeTurnId,
    onRead: callIndex => {
      if (callIndex === 0) {
        cursor.seq++;
        entries[0] = makeMessage("m1", "active", "part-1-and-2");
      }
    },
  });

  const live = await stack.capture(thread, signal, 20, { desktop: true });
  expect(live).toBeDefined();
  expect(live?.snapshot).toEqual({ epoch: 1n, seq: 2n });
  expect(live?.at(0).items.find(item => !item.entry && typeof item.content === "string")?.content).toBe("part-1-and-2");
  expect(stack.providerCalls).toBe(2);

  // Settled read at the same seq can safely reuse the consistent seq=2 snapshot.
  activeTurnId = undefined;
  const settled = await stack.capture(thread, signal, 20, { desktop: true });
  expect(settled?.at(0).items.find(item => !item.entry && typeof item.content === "string")?.content).toBe("part-1-and-2");
  expect(stack.providerCalls).toBe(2);
});

// Counterexample 2: viewer readThread recovers when a new message arrives on an
// idle owner during capture, causing ERR_CONFLICT on the first attempt.
it("counterexample: remote readThread retries ERR_CONFLICT when a new message arrives mid-capture", async () => {
  const cursor = { epoch: 1n, seq: 1n };
  const entries: AppServerThreadEntry[] = [makeMessage("m1", "t1", "hello", "user")];
  const stack = createInMemoryStack({
    entries: () => entries,
    cursor: () => cursor,
    activeTurnId: () => undefined,
    onRead: callIndex => {
      if (callIndex === 0) {
        entries.push(makeMessage("m2", "t2", "new arrival", "user"));
        cursor.seq++;
      }
    },
  });

  const result = await stack.backend.readThread({ ...thread, limit: 20 });
  expect(result.replay.entries.map(entry => entry.id)).toEqual(["m1", "m2"]);
  expect(stack.historyReadCalls).toBe(2);
});

// Counterexample 3: owner live capture whose active turn completes mid-read
// re-captures the settled turn cleanly with consistent cursor instead of stale draft.
it("counterexample: owner live capture re-captures final text when active turn completes mid-read", async () => {
  const cursor = { epoch: 1n, seq: 1n };
  let activeTurnId: string | undefined = "t1";
  const entries: AppServerThreadEntry[] = [makeMessage("m1", "t1", "draft")];
  const stack = createInMemoryStack({
    entries: () => entries,
    cursor: () => cursor,
    activeTurnId: () => activeTurnId,
    onRead: callIndex => {
      if (callIndex === 0) {
        activeTurnId = undefined;
        entries[0] = makeMessage("m1", "t1", "final");
        cursor.seq++;
      }
    },
  });

  const response = await stack.backend.readThread({ ...thread, limit: 20 });
  expect(response.replay.entries.map(entry => entry.type === "message" ? entry.text : "")).toEqual(["final"]);
  expect(stack.historyReadCalls).toBe(1);
  expect(stack.providerCalls).toBe(2);
});

type ConcurrentMutation = "same_turn_stream" | "new_turn" | "epoch_reset" | "cursor_expired" | "none";

// Property/model test: under arbitrary concurrent owner transcript mutations
// during remote readThread, owner live re-capture + viewer bounded retry keep
// results consistent with the owner oracle and strictly bounded in attempts.
it("model: concurrent transcript updates during remote readThread stay consistent and bounded", async () => {
  const mutationArb = fc.constantFrom<ConcurrentMutation>(
    "same_turn_stream",
    "new_turn",
    "epoch_reset",
    "cursor_expired",
    "none",
  );
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        initialTurns: fc.integer({ min: 1, max: 5 }),
        startsLive: fc.boolean(),
        limit: fc.integer({ min: 1, max: 6 }),
        // Use size: "max" up to 12 so runs cross both owner live retries (2) and viewer retries (3).
        mutations: fc.array(mutationArb, { minLength: 1, maxLength: 12, size: "max" }),
      }),
      async ({ initialTurns, startsLive, limit, mutations }) => {
        const cursor = { epoch: 1n, seq: 1n };
        const entries: AppServerThreadEntry[] = Array.from({ length: initialTurns }, (_, i) =>
          makeMessage(`m${i}`, `t${i}`, `msg-${i}`, i % 2 === 0 ? "user" : "assistant"),
        );
        let activeTurnId: string | undefined = startsLive ? `t${initialTurns - 1}` : undefined;

        // Mirror the exact two-level retry model (owner: up to 2 live same-epoch
        // re-captures; viewer: up to 3 wire retries on ERR_CONFLICT / ERR_CURSOR_EXPIRED).
        const maxViewerAttempts = 4;
        const maxOwnerLiveRetries = 2;
        let simIdx = 0;
        let simLive = startsLive;
        let expectedViewerCalls = 0;
        let expectedOutcome: "ok" | "fail" = "fail";

        for (let viewerAttempt = 0; viewerAttempt < maxViewerAttempts; viewerAttempt++) {
          expectedViewerCalls++;
          const firstOp = mutations[simIdx] ?? "none";
          if (firstOp === "cursor_expired") {
            simIdx++;
            continue;
          }
          let ownerSucceeded = false;
          for (let ownerAttempt = 0; ; ownerAttempt++) {
            const wasLive = simLive;
            const op = mutations[simIdx++] ?? "none";
            if (op === "none") {
              ownerSucceeded = true;
              break;
            }
            if (op === "same_turn_stream") {
              if (wasLive && ownerAttempt < maxOwnerLiveRetries) continue;
              break;
            }
            if (op === "new_turn") {
              simLive = false;
              if (wasLive && ownerAttempt < maxOwnerLiveRetries) continue;
              break;
            }
            if (op === "epoch_reset") {
              // Epoch reset never retries inside the owner adapter; viewer retries it.
              break;
            }
            // cursor_expired cannot occur inside provider.snapshot; treated as no-op there.
            ownerSucceeded = true;
            break;
          }
          if (ownerSucceeded) {
            expectedOutcome = "ok";
            break;
          }
        }

        let opIndex = 0;
        const stack = createInMemoryStack({
          entries: () => entries,
          cursor: () => cursor,
          activeTurnId: () => activeTurnId,
          pageSize: 64,
          onRead: () => {
            const op = mutations[opIndex++] ?? "none";
            if (op === "same_turn_stream") {
              cursor.seq++;
            } else if (op === "new_turn") {
              const id = entries.length;
              entries.push(makeMessage(`m${id}`, `t${id}`, `msg-${id}`, "user"));
              activeTurnId = undefined;
              cursor.seq++;
            } else if (op === "epoch_reset") {
              cursor.epoch++;
              cursor.seq = 0n;
            }
          },
          interceptHistoryRead: async (_callIndex, _request, next) => {
            if ((mutations[opIndex] ?? "none") === "cursor_expired") {
              opIndex++;
              return failure(E.ERR_CURSOR_EXPIRED);
            }
            return next();
          },
        });

        if (expectedOutcome === "ok") {
          const response = await stack.backend.readThread({ ...thread, limit });
          const ids = response.replay.entries.map(entry => entry.id);
          const oracleIds = entries.map(entry => entry.id);
          expect(ids).toEqual(oracleIds.slice(-Math.min(limit, oracleIds.length)));
          expect(stack.historyReadCalls).toBe(expectedViewerCalls);
          expect(stack.historyReadCalls).toBeLessThanOrEqual(maxViewerAttempts);
        } else {
          await expect(stack.backend.readThread({ ...thread, limit })).rejects.toSatisfy(
            (error: { code?: number }) => error.code === E.ERR_CONFLICT || error.code === E.ERR_CURSOR_EXPIRED,
          );
          expect(stack.historyReadCalls).toBe(maxViewerAttempts);
        }
      },
    ),
    { numRuns: 80 },
  );
});

it("never retries non-retryable history read errors", async () => {
  for (const code of [E.ERR_ITEM_TOO_LARGE, E.ERR_PROTOCOL_VIOLATION, E.ERR_SCOPE_DENIED, E.ERR_RESOURCE_NOT_FOUND]) {
    const stack = createInMemoryStack({
      entries: () => [makeMessage("m1", "t1", "hello")],
      cursor: () => ({ epoch: 1n, seq: 1n }),
      activeTurnId: () => undefined,
      interceptHistoryRead: async () => failure(code),
    });
    await expect(stack.backend.readThread({ ...thread, limit: 10 })).rejects.toMatchObject({ code });
    expect(stack.historyReadCalls).toBe(1);
  }
});

it("handles live streaming deltas and concurrent user messages over the full PWF3 desktop engine", async () => {
  const { owner, backend, methods } = await network(false);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  let activeTurn: { turnId: string } | undefined = { turnId: "active" };
  Object.assign(owner.desktop.registry, {
    getActiveTurnForThread: () => activeTurn,
  });

  // 1. Streaming deltas and item/started during an active turn succeed on the first RPC with no ERR_CONFLICT.
  const gate1 = Promise.withResolvers<void>();
  owner.reads.set("t", gate1.promise);
  const liveRead = backend.readThread({ ...thread, limit: 20 });
  await new Promise<void>(resolve => setImmediate(resolve));
  emit({ backend: "codex", notification: { method: "item/started", params: { threadId: "t", turnId: "active", item: { id: "cmd1", type: "commandExecution" } as never } } });
  emit({ backend: "codex", notification: { method: "item/commandExecution/outputDelta", params: { threadId: "t", turnId: "active", itemId: "cmd1", delta: "line 1\n" } } });
  emit({ backend: "codex", notification: { method: "item/reasoning/summaryTextDelta", params: { threadId: "t", turnId: "active", itemId: "r1", summaryIndex: 0, delta: "thinking..." } } });
  emit({ backend: "codex", notification: { method: "thread/tokenUsage/updated", params: { threadId: "t", tokenUsage: {} as never } } });
  emit({ backend: "codex", notification: { method: "navigation/thread/seen", params: { threadId: "t", seenAt: 1 } } });
  owner.reads.delete("t");
  gate1.resolve();
  const liveResult = await liveRead;
  expect(liveResult.replay.entries.map(entry => entry.id)).toEqual(["msg"]);
  expect(methods.filter(method => method === "thread.history")).toHaveLength(1);

  // 2. Settle the active turn, then verify a brand-new message arriving on the
  // idle thread mid-capture retries cleanly in readNativeThread and returns it.
  activeTurn = undefined;
  emit({ backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turnId: "active", turn: { id: "active", status: "completed", output: [] } } } });
  const gate2 = Promise.withResolvers<void>();
  owner.reads.set("t", gate2.promise);
  const concurrentRead = backend.readThread({ ...thread, limit: 20 });
  await new Promise<void>(resolve => setImmediate(resolve));
  owner.entries.push(makeMessage("user-2", "turn-2", "follow-up question", "user"));
  emit({ backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } } } });
  owner.reads.delete("t");
  gate2.resolve();
  const concurrentResult = await concurrentRead;
  expect(concurrentResult.replay.entries.map(entry => entry.id)).toEqual(["msg", "user-2"]);
  expect(methods.filter(method => method === "thread.history")).toHaveLength(3);
});
