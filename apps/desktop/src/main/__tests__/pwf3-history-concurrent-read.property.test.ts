import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { PWF3_EARLIER_TURNS_VERSION, WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { HistoryProjection, type HistoryRequest } from "../app-server/pwf3-history-projection";
import { createDesktopHistoryAdapter } from "../federation/pwf3-desktop-history-adapter";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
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

        // Mirror the exact two-level retry model (owner: up to 1 live same-epoch
        // re-capture; viewer: up to 3 wire retries on ERR_CONFLICT / ERR_CURSOR_EXPIRED).
        const maxViewerAttempts = 4;
        const maxOwnerLiveRetries = 1;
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
    { numRuns: dstRunCount(50) },
  );
});

// Audit Finding 1 (DST): If a turn completes while source.capture is awaiting,
// bindDesktopEngine must not pass the pre-capture active turnId to feed.capture,
// which would resurrect the completed turn in the thread feed and drop the next
// turn's streamed deltas.
it("counterexample: turn completion during capture does not resurrect completed turn or drop next turn deltas", async () => {
  const { owner, client, backend } = await network(false);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  let activeTurn: { turnId: string } | undefined = { turnId: "t1" };
  Object.assign(owner.desktop.registry, {
    getActiveTurnForThread: () => activeTurn,
  });

  // Establish subscription on turn t1.
  const received: { turnId: string; text: string }[] = [];
  const installed = vi.fn();
  const failed = vi.fn();
  const sub = client.subscribeThread(thread, event => {
    for (const item of event.items) {
      if (typeof item.content === "string") received.push({ turnId: event.turnId, text: item.content });
    }
  }, failed, installed);
  await sub.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(installed).toHaveBeenCalledTimes(1);
  emit({ backend: "codex", notification: { method: "turn/started", params: { threadId: "t", turn: { id: "t1" } } } });
  emit({ backend: "codex", notification: { method: "item/agentMessage/delta", params: { threadId: "t", turnId: "t1", itemId: "m1", delta: "draft" } } });
  stream.flush();
  await new Promise<void>(resolve => setImmediate(resolve));

  // Start a remote readThread while t1 is active; pause the first provider read.
  const gate = Promise.withResolvers<void>();
  owner.reads.set("t", gate.promise);
  const reading = backend.readThread({ ...thread, limit: 20 });
  await new Promise<void>(resolve => setImmediate(resolve));

  // While paused, t1 completes cleanly (same feed epoch) and provider has final text.
  owner.entries.push(makeMessage("m1", "t1", "draft", "assistant"));
  activeTurn = undefined;
  emit({ backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turnId: "t1", turn: { id: "t1", status: "completed", output: [{ type: "text", text: "draft" }] } } } });
  owner.reads.delete("t");
  gate.resolve();
  const result = await reading;
  expect(result.replay.entries.map(entry => entry.id)).toEqual(["msg", "m1"]);

  // Now a subsequent turn t2 streams text before its turn/started arrives.
  // With dead t1 resurrected, feed silently ignores t2 (no delta, no reset).
  // Without resurrection, feed synthesizes t2 and streams its pre-start delta live.
  received.length = 0;
  activeTurn = { turnId: "t2" };
  owner.entries.push(makeMessage("m2", "t2", "second-turn", "assistant"));
  emit({ backend: "codex", notification: { method: "item/agentMessage/delta", params: { threadId: "t", turnId: "t2", itemId: "m2", delta: "second-turn" } } });
  stream.flush();
  await vi.waitFor(() => expect(received).toContainEqual({ turnId: "t2", text: "second-turn" }));
  expect(installed).toHaveBeenCalledTimes(1);
  sub.suspend();
  expect(failed).not.toHaveBeenCalled();
});

// Audit Finding 2 (DST / Scaling): Multi-page remote readThread must not thrash
// with ERR_CURSOR_EXPIRED when the active trailing turn streams assistant deltas
// between Page 1 and Page 2 (earlier pages are immutable on the same epoch & history seq).
it("counterexample: multi-page readThread succeeds in one pass while active turn streams assistant deltas", async () => {
  const { owner, client, methods, legacy } = await network(false);
  const backend = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
  }));
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  const activeTurn = { turnId: "active" };
  Object.assign(owner.desktop.registry, {
    getActiveTurnForThread: () => activeTurn,
  });

  // Two large turns (~140 KB each) so HistoryProjection splits them across 2 wire pages.
  owner.entries.splice(
    0,
    owner.entries.length,
    makeMessage("older-msg", "older", "a".repeat(140000), "assistant"),
    makeMessage("active-msg", "active", "b".repeat(140000), "assistant"),
  );
  // Seed the thread feed on the active turn.
  await backend.readThread({ ...thread, limit: 1 });
  emit({ backend: "codex", notification: { method: "turn/started", params: { threadId: "t", turn: { id: "active" } } } });
  methods.length = 0;

  // Flush a burst of live assistant deltas between Page 1 and Page 2 of readNativeThread.
  const origRead = client.history.read.bind(client.history);
  let deltaIndex = 0;
  const spy = vi.spyOn(client.history, "read").mockImplementation(async (...args) => {
    if (args[0].beforeTurnId) {
      for (let i = 0; i < 10; i++) {
        emit({
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: "t", turnId: "active", itemId: "stream-item", delta: `d${deltaIndex++}` },
          },
        });
        stream.flush();
      }
    }
    return origRead(...args);
  });
  const providerSpy = vi.spyOn(owner.desktop.registry, "readThread");
  try {
    const page = await backend.readThread({ ...thread, limit: 2 });
    expect(deltaIndex).toBeGreaterThan(0);
    expect(page.replay.entries.map(entry => entry.turn?.id)).toContain("older");
    expect(page.replay.entries.map(entry => entry.turn?.id)).toContain("active");
    // Exactly 2 wire pages (Page 1 + Page 2), zero ERR_CURSOR_EXPIRED retries.
    expect(methods.filter(method => method === "thread.history")).toHaveLength(2);
    // Page 2 reuses the owner's cached generation from Page 1 -> 1 provider read.
    expect(providerSpy).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
    providerSpy.mockRestore();
  }
});

// Audit Scaling Probe: concurrent viewers coalescing on retry stay O(1) in provider reads.
it("scaling: concurrent viewers during a live conflict coalesce retries to O(1) provider reads", async () => {
  for (const viewers of [1, 4, 16]) {
    const cursor = { epoch: 1n, seq: 1n };
    const gate = Promise.withResolvers<void>();
    const entries: AppServerThreadEntry[] = [makeMessage("m1", "active", "initial")];
    let providerCalls = 0;
    const host = createDesktopHistoryAdapter({
      registry: {
        getActiveTurnForThread: () => ({ turnId: "active" }) as never,
        readThread: async () => {
          const call = providerCalls++;
          if (call === 0) {
            await gate.promise;
            entries[0] = makeMessage("m1", "active", "updated");
            cursor.seq++;
          }
          return makePage(entries.slice());
        },
      },
      cursor: () => cursor,
      visible: () => true,
    });
    const viewer = host("viewer")!;
    const reads = Array.from({ length: viewers }, () => viewer.capture(thread, signal, 20, { desktop: true }));
    await new Promise<void>(resolve => setImmediate(resolve));
    gate.resolve();
    const snapshots = await Promise.all(reads);
    expect(snapshots).toHaveLength(viewers);
    for (const snap of snapshots) {
      expect(snap?.snapshot).toEqual({ epoch: 1n, seq: 2n });
    }
    // 1 initial shared attempt + 1 shared re-capture = 2 provider calls regardless of reader fanout.
    expect(providerCalls).toBe(2);
  }
});

// Audit DST Property: arbitrary interleavings of live deltas, turn completion,
// and remote readThread under fc.scheduler never fail or drop subsequent turn deltas.
it("dst: scheduled interleavings of streaming deltas, turn completion, and remote readThread preserve consistency", async () => {
  const graph = await network(false);
  const { owner, client, backend } = graph;
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  const base = owner.entries.slice();
  const baseRead = owner.desktop.registry.readThread.bind(owner.desktop.registry);
  let activeTurn: { turnId: string } | undefined;
  Object.assign(owner.desktop.registry, {
    getActiveTurnForThread: () => activeTurn,
  });

  let run = 0;
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), async scheduler => {
      const id = ++run;
      const t1 = `t1-${id}`;
      const t2 = `t2-${id}`;
      owner.entries.splice(0, owner.entries.length, ...base);
      activeTurn = { turnId: t1 };
      const readSpy = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async req => {
        const snapshotEntries = owner.entries.slice() as AppServerThreadEntry[];
        await scheduler.schedule(Promise.resolve(), "provider.readThread");
        return {
          backend: req.backend ?? "codex",
          threadId: req.threadId,
          fetchedAt: 0,
          replay: {
            entries: snapshotEntries,
            messages: [],
            pagination: { supportsPagination: true, hasPreviousPage: false },
          },
        };
      });

      const received: { turnId: string; text: string }[] = [];
      const failed = vi.fn();
      const sub = client.subscribeThread(thread, event => {
        for (const item of event.items) {
          if (typeof item.content === "string") received.push({ turnId: event.turnId, text: item.content });
        }
      }, failed);

      let done = false;
      try {
        // Open subscription before starting the concurrent race.
        readSpy.mockImplementationOnce(baseRead);
        await sub.resume();
        await new Promise<void>(resolve => setImmediate(resolve));
        emit({ backend: "codex", notification: { method: "turn/started", params: { threadId: "t", turn: { id: t1 } } } });

        const outcome = Promise.all([
          backend.readThread({ ...thread, limit: 20 }),
          scheduler.schedule(Promise.resolve(), "stream-delta").then(async () => {
            emit({ backend: "codex", notification: { method: "item/commandExecution/outputDelta", params: { threadId: "t", turnId: t1, itemId: "cmd", delta: "out" } } });
            emit({ backend: "codex", notification: { method: "item/agentMessage/delta", params: { threadId: "t", turnId: t1, itemId: `m-${id}`, delta: "ok" } } });
            stream.flush();
            await scheduler.schedule(Promise.resolve(), "complete-turn");
            owner.entries.push(makeMessage(`m-${id}`, t1, "ok", "assistant"));
            activeTurn = undefined;
            emit({ backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turnId: t1, turn: { id: t1, status: "completed", output: [{ type: "text", text: "ok" }] } } } });
          }),
        ]).finally(() => { done = true; });

        await drainSchedulerUntil(scheduler, () => done);
        const [readResult] = await outcome;
        const entryIds = readResult.replay.entries.map(entry => entry.id);
        expect(new Set(entryIds).size).toBe(entryIds.length);
        expect(entryIds[0]).toBe("msg");

        // Verify the feed is still healthy for the next turn t2.
        received.length = 0;
        activeTurn = { turnId: t2 };
        emit({ backend: "codex", notification: { method: "turn/started", params: { threadId: "t", turn: { id: t2 } } } });
        emit({ backend: "codex", notification: { method: "item/agentMessage/delta", params: { threadId: "t", turnId: t2, itemId: `m2-${id}`, delta: "next" } } });
        stream.flush();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(failed).not.toHaveBeenCalled();
        expect(received).toEqual([{ turnId: t2, text: "next" }]);
      } finally {
        sub.suspend();
        readSpy.mockRestore();
      }
    }),
    { numRuns: dstRunCount(5) },
  );
});

it("never retries non-retryable history read errors", async () => {
  for (const code of [E.ERR_ITEM_TOO_LARGE, E.ERR_PROTOCOL_VIOLATION, E.ERR_SCOPE_DENIED, E.ERR_RESOURCE_NOT_FOUND, E.ERR_ANCHOR_NOT_FOUND]) {
    const stack = createInMemoryStack({
      entries: () => [makeMessage("m1", "t1", "hello")],
      cursor: () => ({ epoch: 1n, seq: 1n }),
      activeTurnId: () => undefined,
      interceptHistoryRead: async () => failure(code),
    });
    await expect(stack.backend.readThread({
      ...thread, limit: 10, ...(code === E.ERR_ANCHOR_NOT_FOUND && { before: "pwf3:turn:gone" }),
    })).rejects.toMatchObject({ code });
    expect(stack.historyReadCalls).toBe(1);
  }
});

it("treats a missing internal continuation anchor on page 2 as ERR_CURSOR_EXPIRED", async () => {
  let persistent = false;
  const run = async () => {
    const entries: AppServerThreadEntry[] = [
      makeMessage("m0", "t0", "a".repeat(140_000)),
      makeMessage("m1", "t1", "b".repeat(140_000)),
    ];
    const cursor = { epoch: 1n, seq: 1n };
    let rewound = false;
    const stack = createInMemoryStack({
      entries: () => entries,
      cursor: () => cursor,
      activeTurnId: () => undefined,
      interceptHistoryRead: async (_callIndex, request, next) => {
        if (request.beforeTurnId) {
          if (persistent) return failure(E.ERR_ANCHOR_NOT_FOUND);
          if (!rewound) {
            rewound = true;
            entries.pop();
            cursor.seq++;
          }
        }
        return next();
      },
    });
    return { stack, result: stack.backend.readThread({ ...thread, limit: 2 }) };
  };

  // Single rewind between page 1 and page 2: retries cleanly and returns the remaining turn.
  const recovered = await run();
  expect((await recovered.result).replay.entries.map(entry => entry.id)).toEqual(["m0"]);
  expect(recovered.stack.historyReadCalls).toBe(3);

  // Persistent continuation anchor loss exhausts retries and surfaces ERR_CURSOR_EXPIRED.
  persistent = true;
  const exhausted = await run();
  await expect(exhausted.result).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(exhausted.stack.historyReadCalls).toBe(8);
});

it("scaling: skips re-probing the same stale cached page across continuation retries", async () => {
  const makeActivity = (index: number, active: boolean): AppServerThreadEntry => ({
    type: "activity",
    id: `t${index}:a`,
    summary: "x".repeat(140_000),
    status: active ? "in_progress" : "completed",
    createdAt: 1,
    details: [],
    turn: active
      ? { id: `t${index}`, status: "in_progress", startedAt: 1 }
      : { id: `t${index}`, status: "completed", startedAt: 1, completedAt: 2 },
  });
  const entries = [makeActivity(0, false), makeActivity(1, false), makeActivity(2, false), makeActivity(3, true)];
  let activeTurnId: string | undefined = "t3";
  const cursor = { epoch: 1n, seq: 1n };
  const earlier = { epoch: 1n, seq: 0n };
  const adapter = createDesktopHistoryAdapter({
    registry: {
      getActiveTurnForThread: () => activeTurnId ? { ...thread, turnId: activeTurnId } as never : undefined,
      readThread: async () => makePage(entries.slice()),
    },
    cursor: () => cursor,
    earlierRevision: () => earlier,
    visible: () => true,
  });
  const projection = new HistoryProjection(adapter("viewer")!.capture);
  let probeCalls = 0;
  let remainingRewinds = 0;
  const client = {
    peer: "owner",
    desktopHistory: true,
    threadsVersion: PWF3_EARLIER_TURNS_VERSION,
    sessionSignal: new AbortController().signal,
    shareRead: <T>(_req: unknown, load: () => Promise<T>) => load(),
    history: {
      read: async (request: HistoryRequest, _budget: number, abortSignal: AbortSignal) => {
        if (!request.beforeTurnId && request.limit === 1) probeCalls++;
        if (request.beforeTurnId && remainingRewinds > 0) {
          remainingRewinds--;
          entries.pop();
          activeTurnId = undefined;
          cursor.seq++;
          earlier.seq++;
        }
        return projection.read(request, abortSignal);
      },
    },
    transfers: { transcriptMedia: vi.fn() },
  };
  const backend = new DesktopRemoteBackend(() => client as never, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: vi.fn(),
  }));

  // Warm the cached latest page while t3 is active.
  await backend.readThread({ ...thread, limit: 4 });
  // Edit an earlier turn so the first probe misses, then rewind during page 2 twice.
  entries[0] = { ...entries[0]!, id: "t0:edited" };
  cursor.seq++;
  earlier.seq++;
  probeCalls = 0;
  remainingRewinds = 2;

  const result = await backend.readThread({ ...thread, limit: 4 });
  expect(result.replay.entries.map(entry => entry.id)).toEqual(["t0:edited", "t1:a"]);
  // Exactly one probe attempt across all retries (pre-fix made 3 probes: 1 initial + 2 retries).
  expect(probeCalls).toBe(1);
});

it("handles live streaming deltas and concurrent user messages over the full PWF3 desktop engine", async () => {
  const { owner, backend, methods } = await network(false);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  let activeTurn: { turnId: string } | undefined = { turnId: "active" };
  Object.assign(owner.desktop.registry, {
    getActiveTurnForThread: () => activeTurn,
  });

  // 1. Streaming deltas and item/started during an active turn succeed on the
  // first RPC AND first provider read (asserting providerSpy === 1 ensures a
  // missing filter entry is not masked by owner-side live re-capture).
  const providerSpy = vi.spyOn(owner.desktop.registry, "readThread");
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
  expect(providerSpy).toHaveBeenCalledTimes(1);

  // 2. Mid-turn non-assistant item/completed rotates feed.cursor().epoch while
  // bumping history seq; owner coordinates the live re-capture so the read
  // still succeeds in 1 RPC (2 provider reads) without discarding it as ERR_CURSOR_EXPIRED.
  providerSpy.mockClear();
  methods.length = 0;
  const gateTool = Promise.withResolvers<void>();
  owner.reads.set("t", gateTool.promise);
  const toolRead = backend.readThread({ ...thread, limit: 20 });
  await new Promise<void>(resolve => setImmediate(resolve));
  owner.entries.push(makeMessage("tool-out", "active", "tool completed", "assistant"));
  emit({ backend: "codex", notification: { method: "item/completed", params: { threadId: "t", turnId: "active", item: { id: "cmd1", type: "commandExecution" } as never } } });
  owner.reads.delete("t");
  gateTool.resolve();
  const toolResult = await toolRead;
  expect(toolResult.replay.entries.map(entry => entry.id)).toEqual(["msg", "tool-out"]);
  expect(methods.filter(method => method === "thread.history")).toHaveLength(1);
  expect(providerSpy).toHaveBeenCalledTimes(2);

  // 3. Settle the active turn, then verify a brand-new message arriving on the
  // idle thread mid-capture retries cleanly in readNativeThread and returns it.
  activeTurn = undefined;
  emit({ backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turnId: "active", turn: { id: "active", status: "completed", output: [] } } } });
  methods.length = 0;
  const gate2 = Promise.withResolvers<void>();
  owner.reads.set("t", gate2.promise);
  const concurrentRead = backend.readThread({ ...thread, limit: 20 });
  await new Promise<void>(resolve => setImmediate(resolve));
  owner.entries.push(makeMessage("user-2", "turn-2", "follow-up question", "user"));
  emit({ backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } } } });
  owner.reads.delete("t");
  gate2.resolve();
  const concurrentResult = await concurrentRead;
  expect(concurrentResult.replay.entries.map(entry => entry.id)).toEqual(["msg", "tool-out", "user-2"]);
  expect(methods.filter(method => method === "thread.history")).toHaveLength(2);

  // 4. On an idle thread, thread/subAgents/updated must invalidate the cached
  // replay snapshot so reconciled review metadata updates are visible immediately.
  providerSpy.mockClear();
  owner.entries[owner.entries.length - 1] = makeMessage("user-2", "turn-2", "review metadata updated", "user");
  emit({ backend: "codex", notification: { method: "thread/subAgents/updated", params: { threadId: "t", subAgents: [] } } as never });
  const afterReviewUpdate = await backend.readThread({ ...thread, limit: 20 });
  expect(afterReviewUpdate.replay.entries.at(-1)).toMatchObject({ id: "user-2", text: "review metadata updated" });
  expect(providerSpy).toHaveBeenCalledTimes(1);
  providerSpy.mockRestore();
});

// Rule: streamed text that arrives after the owner answered never turns a
// completed read into an error. The viewer rereads once, then takes the page,
// because a busy turn can always publish before the next commit. A finished
// item reinstalls the stream's own page, so the viewer rereads until it is as
// new, within a bound.
type LateUpdate = "delta" | "item" | "none";
type Reread = "refused" | "withdrawn";
async function readDuringUpdates(routed: boolean, updates: LateUpdate[], reread?: Reread) {
  const { owner, client, backend, methods, viewer } = await network(routed);
  const emit = (notification: AgentEvent["notification"]) => {
    for (const listener of owner.listeners) void listener({ backend: "codex", notification });
  };
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => ({ turnId: "active" }) });
  const installed = vi.fn();
  const received = vi.fn();
  const sub = client.subscribeThread(thread, received, vi.fn(), installed);
  await sub.resume();
  await vi.waitFor(() => expect(installed).toHaveBeenCalledTimes(1));
  emit({ method: "turn/started", params: { threadId: "t", turn: { id: "active" } } } as never);
  let attempt = 0;
  // Origin hydration runs after the reply and before the viewer commits it.
  const seam = backend as unknown as { transformReadThreadResponse(value: AppServerReadThreadResponse): Promise<AppServerReadThreadResponse> };
  vi.spyOn(seam, "transformReadThreadResponse").mockImplementation(async value => {
    const update = updates[attempt++] ?? updates.at(-1)!;
    if (update === "none") return value;
    const batches = received.mock.calls.length;
    const installs = installed.mock.calls.length;
    if (update === "item") {
      owner.entries.push(makeMessage("tool-" + attempt, "active", "output"));
      emit({ method: "item/completed", params: { threadId: "t", turnId: "active", item: { id: "tool-" + attempt, type: "commandExecution" } } } as never);
    }
    emit({ method: "item/agentMessage/delta", params: { threadId: "t", turnId: "active", itemId: "m1", delta: "more " } } as never);
    stream.flush();
    // A finished item resets the stream, which then installs a new page.
    await vi.waitFor(() => update === "item"
      ? expect(installed.mock.calls.length).toBeGreaterThan(installs)
      : expect(received.mock.calls.length + installed.mock.calls.length).toBeGreaterThan(batches + installs));
    if (reread) {
      if (reread === "refused") {
        // Exercise the old owner's explicit refusal independently of how
        // newer owners take a snapshot during a burst of completed items.
        vi.spyOn(owner.desktop.registry, "readThread").mockRejectedValue(
          Object.assign(new Error("Busy owner"), { code: E.ERR_CONFLICT }),
        );
      } else {
        const read = owner.desktop.registry.readThread.bind(owner.desktop.registry);
        vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async request => {
          const page = await read(request);
          viewer.routes.delete("owner");
          viewer.engine.refreshNative();
          return page;
        });
      }
    }
    return value;
  });
  methods.length = 0;
  try {
    return { result: await backend.readThread({ ...thread, limit: 20 }), attempts: () => attempt };
  } finally {
    sub.suspend();
  }
}

it.each([[false, ["delta"]], [true, ["delta"]], [false, ["item", "none"]], [true, ["item", "none"]]] as const)(
  "returns a completed read while the running turn publishes (gateway %s, %j)", async (routed, updates) => {
    const { result, attempts } = await readDuringUpdates(routed, [...updates]);
    // The owner joins text it already streamed onto the page it rereads.
    expect(result.replay.entries.map(entry => entry.id)).toEqual(updates[0] === "item" ? ["msg", "tool-1", "m1"] : ["msg", "m1"]);
    expect(attempts()).toBe(2);
  });

it("never returns a page older than one the stream already installed", async () => {
  await expect(readDuringUpdates(false, ["item"])).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
});

it("returns the completed page when the owner refuses the reread", async () => {
  const { result, attempts } = await readDuringUpdates(false, ["delta"], "refused");
  expect(result.replay.entries[0]!.id).toBe("msg");
  expect(attempts()).toBe(1);
});

it("never returns the completed page once the owner's route is withdrawn during the reread", async () => {
  await expect(readDuringUpdates(true, ["delta"], "withdrawn")).rejects.toThrow();
});

it("never returns a page older than one another window already took", async () => {
  const { owner, client, backend, openBackend } = await network(false);
  const emit = (method: string, params: object) => {
    const event = { backend: "codex", notification: { method, params: { threadId: "t", turnId: "active", ...params } } } as AgentEvent;
    for (const listener of owner.listeners) void listener(event);
  };
  Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => ({ turnId: "active" }) });
  const installed = vi.fn();
  const received = vi.fn();
  const sub = client.subscribeThread(thread, received, vi.fn(), installed);
  await sub.resume();
  await vi.waitFor(() => expect(installed).toHaveBeenCalledTimes(1));
  let attempt = 0;
  let other: AppServerReadThreadResponse | undefined;
  const seam = backend as unknown as { transformReadThreadResponse(value: AppServerReadThreadResponse): Promise<AppServerReadThreadResponse> };
  vi.spyOn(seam, "transformReadThreadResponse").mockImplementation(async value => {
    attempt++;
    if (attempt === 1) {
      emit("item/completed", { item: { id: "tool", type: "commandExecution" } });
      await vi.waitFor(() => expect(installed).toHaveBeenCalledTimes(2));
    } else if (attempt === 2) {
      // This reread has no text yet. The other window takes a page that does.
      expect(value.replay.entries.map(entry => entry.id)).toEqual(["msg"]);
      emit("item/agentMessage/delta", { itemId: "m1", delta: "more" });
      ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
      await vi.waitFor(() => expect(received).toHaveBeenCalled());
      other = await openBackend().readThread({ ...thread, limit: 10 });
    }
    return value;
  });
  try {
    const result = await backend.readThread({ ...thread, limit: 20 });
    expect(other?.replay.entries.map(entry => entry.id)).toEqual(["msg", "m1"]);
    expect(result.replay.entries.map(entry => entry.id)).toEqual(["msg", "m1"]);
    expect(attempt).toBe(3);
  } finally {
    sub.suspend();
  }
});

it("model: a read completes unless every bounded reread is overtaken by an installed page", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom<LateUpdate>("delta", "item", "none"), { minLength: 4, maxLength: 4 }), async updates => {
      // The first page needs a quiet commit. Rereads only need no reinstall.
      const expected = updates.findIndex((update, i) => update === "none" || (i > 0 && update === "delta"));
      const outcome = await readDuringUpdates(false, updates).then(({ result, attempts }) => {
        const tools = updates.slice(0, expected).flatMap((update, i) => update === "item" ? ["tool-" + (i + 1)] : []);
        expect(result.replay.entries.map(entry => entry.id)).toEqual(["msg", ...tools, ...(expected ? ["m1"] : [])]);
        return attempts() - 1;
      }, (error: { code?: number }) => {
        expect(error.code).toBe(E.ERR_CURSOR_EXPIRED);
        return -1;
      });
      expect(outcome).toBe(expected);
    }), { numRuns: 3, examples: [[["item", "item", "item", "item"]], [["item", "delta", "none", "none"]]] });
});

// Rule: a busy owner is asked again while the read has time, and only then.
it("counterexample: a transient busy refusal does not fail the read", async () => {
  const stack = createInMemoryStack({
    entries: () => [makeMessage("m1", "t1", "hello")],
    cursor: () => ({ epoch: 1n, seq: 1n }),
    activeTurnId: () => undefined,
    interceptHistoryRead: (index, _request, next) => index < 2 ? Promise.resolve(failure(E.ERR_OVERLOADED_BUSY)) : next(),
  });
  const result = await stack.backend.readThread({ ...thread, limit: 10 });
  expect(result.replay.entries.map(entry => entry.id)).toEqual(["m1"]);
  expect(stack.historyReadCalls).toBe(3);
});

it("reports a busy owner after a bounded number of spaced attempts", async () => {
  const at: number[] = [];
  const stack = createInMemoryStack({
    entries: () => [],
    cursor: () => ({ epoch: 1n, seq: 1n }),
    activeTurnId: () => undefined,
    interceptHistoryRead: async () => {
      at.push(performance.now());
      return failure(E.ERR_OVERLOADED_BUSY);
    },
  });
  await expect(stack.backend.readThread({ ...thread, limit: 10 })).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  expect(at).toHaveLength(4);
  for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(240 * 2 ** (i - 1));
});
