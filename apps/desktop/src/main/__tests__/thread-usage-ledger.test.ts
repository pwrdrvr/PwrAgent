import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  ThreadToolInvocationRecord,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { registryModules } from "../app-server/backend-registry-wiring";
import type { PendingLiveThreadUsageLine } from "../app-server/backend-registry-types";
import type { RegistryContext } from "../app-server/registry-context";
import { buildActiveTurnKey } from "../app-server/thread-turn-keys";
import { RegistryTurnState } from "../app-server/registry-turn-state";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";
import {
  ThreadUsageLedger,
  type ThreadUsageLedgerDependencies,
  type ThreadUsageLedgerHost,
} from "../app-server/thread-usage-ledger";
import type { TokenMiserObjectMetadata } from "../token-miser/token-miser-types";
import type { StateDb } from "../state/state-db";
import { registryWithInMemoryStore } from "./helpers/registry-in-memory-fixture";

/** The ledger's own state and steps, which only its tests reach. */
type LedgerInternals = {
  activeTokenMiserReplayEntries: Map<string, Map<string, TokenMiserObjectMetadata>>;
  liveThreadReplayInputCursor: Map<string, { cumulativeInputTokens: number }>;
  liveTokenMiserSubAgents: Map<string, Map<string, ThreadSubAgentSummary>>;
  pendingTokenMiserInterceptions: Map<string, TokenMiserObjectMetadata>;
  bufferLiveThreadUsageLine(pending: PendingLiveThreadUsageLine): void;
  bufferStreamedToolInvocationDelta(invocation: ThreadToolInvocationRecord): {
    current: ThreadToolInvocationRecord;
    previousOutputChars: number;
  };
  persistTokenMiserLedgerEntries(
    entries: readonly TokenMiserObjectMetadata[],
  ): Promise<Array<{ backend: AppServerBackendKind; threadId: string }>>;
  publishLiveTokenMiserLedgerEntry(entry: TokenMiserObjectMetadata): Promise<void>;
  stopTokenMiserReplayTrackingAtCompaction(event: AgentEvent, observedAt: number): Promise<void>;
};

/** A ledger over a fixture context and host; nothing here touches SQLite. */
function createLedger(options: {
  stores?: Record<string, unknown>;
  host?: Partial<ThreadUsageLedgerHost>;
  closed?: boolean;
  turnState?: RegistryTurnState;
} = {}) {
  const lifecycle = { closed: options.closed ?? false };
  const context = registryContextStandIn({ lifecycle, turnState: options.turnState });
  Object.assign(context.stores, options.stores);
  const dependencies = {
    managedReviewService: { activeReviewSubAgentRecords: new Map(), historicalReviewForTurn: () => undefined },
    subAgentMonitorService: { liveCodexNativeSubAgentUsageRecords: new Map() },
  } as unknown as ThreadUsageLedgerDependencies;
  const host = {
    captureUsageAccount: async () => undefined,
    tokenMiserStore: undefined,
    ...options.host,
  } as unknown as ThreadUsageLedgerHost;
  const ledger = new ThreadUsageLedger(context, dependencies, () => host);
  return { ledger, internals: ledger as unknown as LedgerInternals, lifecycle, context };
}

function usageLine(id: string, version: number): ThreadUsageLineRecord {
  return {
    backend: "codex",
    threadId: "thread-usage",
    turnId: "turn-usage",
    usageLineId: id,
    // Tells two writes of the same line apart.
    totalTokens: version,
  } as ThreadUsageLineRecord;
}

function outputDelta(invocationId: string, outputChars: number, outputLines: number): ThreadToolInvocationRecord {
  return {
    backend: "codex",
    threadId: "thread-tools",
    itemId: invocationId,
    invocationId,
    toolName: "exec_command",
    category: "build-test",
    status: "in_progress",
    observedAt: 1,
    updatedAt: 1,
    outputChars,
    outputLines,
    estimatedOutputTokens: 0,
    warningLines: 0,
    errorLines: 0,
    infoLines: 0,
    debugLines: 0,
    outputTruncated: false,
    noisy: false,
  };
}

function gate(params: {
  objectId: string;
  threadId: string;
  createdAt: number;
  replayTrackingVersion?: number;
  replayTrackingStoppedAt?: number;
}): TokenMiserObjectMetadata {
  return {
    objectId: params.objectId,
    threadId: params.threadId,
    createdAt: params.createdAt,
    ...(params.replayTrackingVersion === undefined ? {} : { replayTrackingVersion: params.replayTrackingVersion }),
    ...(params.replayTrackingStoppedAt === undefined ? {} : { replayTrackingStoppedAt: params.replayTrackingStoppedAt }),
  } as TokenMiserObjectMetadata;
}

function turnEvent(
  method: "turn/started" | "turn/completed" | "turn/failed" | "turn/cancelled",
  threadId: string,
  turnId: string,
): AgentEvent {
  return {
    backend: "codex",
    notification: { method, params: { threadId, turnId, turn: { id: turnId, status: "completed" } } },
  } as AgentEvent;
}

function createRegistry() {
  const databases: StateDb[] = [];
  const registry = registryWithInMemoryStore(databases);
  return { registry, db: databases[0]! };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ThreadUsageLedger", () => {
  it("reads neither its host nor its stores until it is used", async () => {
    let bound = false;
    const completed: unknown[] = [];
    const turnState = new RegistryTurnState();
    turnState.registerTurn(buildActiveTurnKey("codex", "thread-a", "turn-a"));
    const context = {
      get turnState() {
        if (!bound) throw new Error("activity read while constructing");
        return turnState;
      },
      get stores() {
        if (!bound) throw new Error("store read while constructing");
        return { usage: { completeThreadUsageTurns: async (params: unknown) => { completed.push(params); } } };
      },
      lifecycle: { closed: false },
    } as unknown as RegistryContext;
    const host = () => {
      if (!bound) throw new Error("host read while constructing");
      return {} as ThreadUsageLedgerHost;
    };
    const ledger = new ThreadUsageLedger(context, {} as ThreadUsageLedgerDependencies, host);
    bound = true;
    await ledger.completeRunningThreadUsageTurnsAtShutdown();
    expect(completed).toEqual([expect.objectContaining({
      turns: [{ backend: "codex", threadId: "thread-a", turnId: "turn-a" }],
    })]);
  });

  /**
   * The live usage flush window keeps the highest observation of each line,
   * keeping the earlier one on a tie; a flush takes the whole window and
   * writes it as one batch while new observations open the next window; a
   * failed batch goes back into that window, each line only if the window
   * holds no higher observation of it.
   */
  it("holds each usage line's highest observation and writes the window as one batch", async () => {
    vi.useFakeTimers();
    const observation = fc.record({ id: fc.integer({ min: 0, max: 3 }), sequence: fc.integer({ min: 0, max: 4 }) });
    const command = fc.oneof(
      fc.record({ kind: fc.constant("buffer" as const), observation }),
      fc.record({ kind: fc.constant("flush" as const), fail: fc.boolean(), duringWrite: fc.array(observation, { maxLength: 3 }) }),
    );
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 40 }), async (commands) => {
      type Held = { sequence: number; version: number };
      const batches: ThreadUsageLineRecord[][] = [];
      let window = new Map<string, Held>();
      let version = 0;
      let writing: { fail: boolean; duringWrite: Array<{ id: number; sequence: number }> } | undefined;
      const observe = (step: { id: number; sequence: number }) => {
        version += 1;
        const id = `line-${step.id}`;
        internals.bufferLiveThreadUsageLine({ backend: "codex", line: usageLine(id, version), observationSequence: step.sequence });
        const held = window.get(id);
        if (!held || step.sequence > held.sequence) window.set(id, { sequence: step.sequence, version });
      };
      const { ledger, internals } = createLedger({ stores: { usage: {
        upsertThreadUsageLines: async ({ lines }: { lines: ThreadUsageLineRecord[] }) => {
          // Usage keeps streaming while the batch is in flight.
          for (const step of writing!.duringWrite) observe(step);
          if (writing!.fail) throw new Error("fixture write failure");
          batches.push(lines);
        },
      } } });
      vi.spyOn(ledger, "emitThreadPricingUpdated").mockResolvedValue();
      for (const step of commands) {
        if (step.kind === "buffer") {
          observe(step.observation);
        } else {
          writing = step;
          const taken = window;
          window = new Map();
          const before = batches.length;
          await ledger.flushLiveThreadUsageLines();
          if (taken.size === 0) {
            window = taken;
            expect(batches).toHaveLength(before);
          } else if (step.fail) {
            expect(batches).toHaveLength(before);
            for (const [id, failed] of taken) {
              const newer = window.get(id);
              if (!newer || failed.sequence > newer.sequence) window.set(id, failed);
            }
          } else {
            expect(batches).toHaveLength(before + 1);
            const written = new Map(batches.at(-1)!.map((line) => [line.usageLineId, line.totalTokens]));
            expect(written).toEqual(new Map([...taken].map(([id, held]) => [id, held.version])));
          }
        }
        const pending = new Map([...ledger.pendingLiveThreadUsageLineRecords].map(([id, entry]) =>
          [id, { sequence: entry.observationSequence, version: entry.line.totalTokens }]));
        expect(pending).toEqual(window);
      }
    }), { numRuns: 300 });
  });

  /**
   * Streamed command output coalesces per invocation: a flush writes each
   * invocation once, and across flushes, some failing, the written output
   * adds up to exactly what streamed. A failed write goes back into the
   * window ahead of anything that streamed since.
   */
  it("writes every streamed output delta exactly once, one write per invocation per flush", async () => {
    vi.useFakeTimers();
    const command = fc.oneof(
      fc.record({ kind: fc.constant("stream" as const), id: fc.integer({ min: 0, max: 2 }), chars: fc.integer({ min: 1, max: 50 }), lines: fc.integer({ min: 0, max: 3 }) }),
      fc.record({
        kind: fc.constant("flush" as const),
        failing: fc.subarray(["call-0", "call-1", "call-2"]),
        duringWrite: fc.array(fc.record({ id: fc.integer({ min: 0, max: 2 }), chars: fc.integer({ min: 1, max: 50 }), lines: fc.integer({ min: 0, max: 3 }) }), { maxLength: 3 }),
      }),
    );
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 40 }), async (commands) => {
      const written = new Map<string, { chars: number; lines: number }>();
      const streamed = new Map<string, { chars: number; lines: number }>();
      let failing = new Set<string>();
      let duringWrite: Array<{ id: number; chars: number; lines: number }> = [];
      let flushWrites: string[] = [];
      const stream = (step: { id: number; chars: number; lines: number }) => {
        const id = `call-${step.id}`;
        const total = streamed.get(id) ?? { chars: 0, lines: 0 };
        const { current, previousOutputChars } = internals.bufferStreamedToolInvocationDelta(outputDelta(id, step.chars, step.lines));
        expect(previousOutputChars).toBe(total.chars);
        streamed.set(id, { chars: total.chars + step.chars, lines: total.lines + step.lines });
        expect(current.outputChars).toBe(total.chars + step.chars);
      };
      const { ledger, internals } = createLedger({ stores: { toolAccounting: {
        upsertThreadToolInvocation: async ({ invocation }: { invocation: ThreadToolInvocationRecord }) => {
          flushWrites.push(invocation.invocationId);
          // Output keeps streaming while the window is being written.
          for (const step of duringWrite.splice(0)) stream(step);
          if (failing.has(invocation.invocationId)) throw new Error("fixture write failure");
          const total = written.get(invocation.invocationId) ?? { chars: 0, lines: 0 };
          written.set(invocation.invocationId, {
            chars: total.chars + invocation.outputChars,
            lines: total.lines + invocation.outputLines,
          });
        },
      } } });
      for (const step of commands) {
        if (step.kind === "stream") {
          stream(step);
        } else {
          failing = new Set(step.failing);
          duringWrite = [...step.duringWrite];
          flushWrites = [];
          await ledger.flushStreamedToolInvocationDeltas();
          expect(new Set(flushWrites).size).toBe(flushWrites.length);
        }
      }
      failing = new Set();
      duringWrite = [];
      await ledger.flushStreamedToolInvocationDeltas();
      expect(written).toEqual(streamed);
    }), { numRuns: 300 });
  });

  /** Closing ends every running turn the registry knows, in one store write. */
  it("completes exactly the parseable running turns at shutdown, in one write", async () => {
    vi.useFakeTimers({ now: 42_000 });
    const name = fc.stringMatching(/^[a-z0-9]{1,6}$/);
    const turn = fc.record({ backend: fc.constantFrom<AppServerBackendKind>("codex", "claude"), threadId: name, turnId: name });
    const malformed = fc.constantFrom("garbage", "codex:no-turn-separator", "grok:thread:turn", ":thread:turn");
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(turn, { selector: (entry) => buildActiveTurnKey(entry.backend, entry.threadId, entry.turnId), maxLength: 6 }),
      fc.uniqueArray(malformed, { maxLength: 3 }),
      fc.boolean(),
      async (turns, garbage, failing) => {
        const turnState = new RegistryTurnState();
        for (const entry of turns) turnState.registerTurn(buildActiveTurnKey(entry.backend, entry.threadId, entry.turnId));
        const validKeys = turnState.registeredTurnKeys();
        vi.spyOn(turnState, "registeredTurnKeys").mockReturnValue([...validKeys, ...garbage]);
        const writes: Array<{ completedAt: number; turns: unknown[] }> = [];
        const { ledger } = createLedger({
          turnState,
          stores: { usage: { completeThreadUsageTurns: async (params: { completedAt: number; turns: unknown[] }) => {
            writes.push(params);
            if (failing) throw new Error("fixture write failure");
          } } },
        });
        await expect(ledger.completeRunningThreadUsageTurnsAtShutdown()).resolves.toBeUndefined();
        if (turns.length === 0) {
          expect(writes).toEqual([]);
        } else {
          expect(writes).toHaveLength(1);
          expect(writes[0]!.completedAt).toBe(42_000);
          expect(writes[0]!.turns).toEqual(expect.arrayContaining(turns));
          expect(writes[0]!.turns).toHaveLength(turns.length);
        }
      },
    ), { numRuns: 300 });
  });

  it("restores only demanded threads and stops their gates compacted while closed", async () => {
    const threads = ["thread-0", "thread-1", "thread-2"];
    const gateInput = fc.record({
      threadId: fc.constantFrom(...threads),
      createdAt: fc.integer({ min: 0, max: 20 }),
      replayTrackingVersion: fc.constantFrom(1, 2),
      stoppedAt: fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }),
      refusesStop: fc.boolean(),
    });
    const compactionTimes = fc.array(fc.integer({ min: 0, max: 20 }), { maxLength: 3 })
      .map((times) => [...times].sort((left, right) => left - right));
    await fc.assert(fc.asyncProperty(
      fc.array(gateInput, { maxLength: 8 }),
      fc.tuple(compactionTimes, compactionTimes, compactionTimes),
      async (inputs, compactions) => {
        const entries = inputs.map((input, index) => gate({
          objectId: `gate-${index}`,
          threadId: input.threadId,
          createdAt: input.createdAt,
          replayTrackingVersion: input.replayTrackingVersion,
          replayTrackingStoppedAt: input.stoppedAt,
        }));
        const refuses = new Set(inputs.flatMap((input, index) => input.refusesStop ? [`gate-${index}`] : []));
        const stops: Array<{ objectId: string; stoppedAt: number }> = [];
        const tokenMiserStore = {
          prune: async () => {},
          *listOpenReplayPages(_limit: number, threadId: string) {
            const scoped = entries.filter((entry) => entry.threadId === threadId && entry.replayTrackingVersion === 2 && entry.replayTrackingStoppedAt === undefined);
            for (let offset = 0; offset < scoped.length; offset += 3) {
              yield scoped.slice(offset, offset + 3).map((entry) => ({ ...entry }));
            }
          },
          restoreReplayTracking: async ({ objectIds, stoppedAt }: { objectIds: string[]; stoppedAt: number }) =>
            objectIds.map((objectId) => {
              stops.push({ objectId, stoppedAt });
              const entry = entries.find((candidate) => candidate.objectId === objectId)!;
              if (!refuses.has(objectId)) entry.replayTrackingStoppedAt = stoppedAt;
              return { ...entry };
            }),
        };
        const { ledger, internals } = createLedger({
          host: { tokenMiserStore: tokenMiserStore as never },
          stores: { usage: {
            listThreadCompactions: async ({ threadId }: { threadId: string }) =>
              compactions[threads.indexOf(threadId)]!.map((observedAt) => ({ observedAt })),
          } },
        });
        const persist = vi.spyOn(internals, "persistTokenMiserLedgerEntries");

        // The oracle, from the inputs alone.
        const latest = (threadId: string) => compactions[threads.indexOf(threadId)]!.at(-1);
        const expectedStops = inputs.flatMap((input, index) => {
          const compactedAt = latest(input.threadId);
          return input.replayTrackingVersion === 2 && input.stoppedAt === undefined
            && compactedAt !== undefined && compactedAt > input.createdAt
            ? [{ objectId: `gate-${index}`, stoppedAt: compactedAt }]
            : [];
        });
        const stopped = new Set(expectedStops.flatMap((stop) => refuses.has(stop.objectId) ? [] : [stop.objectId]));
        const expectedOpen = new Map<string, Set<string>>();
        inputs.forEach((input, index) => {
          const objectId = `gate-${index}`;
          if (input.replayTrackingVersion !== 2 || input.stoppedAt !== undefined || stopped.has(objectId)) return;
          expectedOpen.set(input.threadId, (expectedOpen.get(input.threadId) ?? new Set()).add(objectId));
        });

        for (const threadId of threads) {
          await ledger.restoreTokenMiserReplayForThread(threadId);
          const open = new Set(internals.activeTokenMiserReplayEntries.get(threadId)?.keys());
          expect(open).toEqual(expectedOpen.get(threadId) ?? new Set());
          expect(stops.splice(0)).toEqual(expectedStops.filter(({ objectId }) =>
            entries.find((entry) => entry.objectId === objectId)?.threadId === threadId));
          expect(internals.activeTokenMiserReplayEntries.size).toBe(threads.slice(0, threads.indexOf(threadId) + 1)
            .filter((id) => expectedOpen.has(id)).length);
        }
        expect(persist).not.toHaveBeenCalled();
      },
    ), { numRuns: 300 });
  });

  it.each(["between pages", "during the initial read", "after a marker write failure"] as const)(
    "restores active gates against compaction %s",
    async (timing) => {
      const entries = [
        gate({ objectId: "first", threadId: "thread", createdAt: 1, replayTrackingVersion: 2 }),
        gate({ objectId: "later-page", threadId: "thread", createdAt: 2, replayTrackingVersion: 2 }),
        gate({ objectId: "after-compaction", threadId: "thread", createdAt: 11, replayTrackingVersion: 2 }),
      ];
      const event: AgentEvent = {
        backend: "codex",
        notification: { method: "thread/compacted", params: { itemId: "boundary", threadId: "thread" } },
      };
      const observedAt = 10;
      vi.spyOn(Date, "now").mockReturnValue(observedAt);
      let persistedBoundary: number | undefined;
      let delivered = false;
      const deliverCompaction = async () => {
        if (delivered) return;
        delivered = true;
        await ledger.handleThreadCompactionReplayBoundary(event);
      };
      const tokenMiserStore = {
        prune: async () => {},
        *listOpenReplayPages() {
          yield [{ ...entries[0]! }];
          yield entries.slice(1).map((entry) => ({ ...entry }));
        },
        stopReplayTracking: async ({ objectId, stoppedAt = observedAt }: { objectId: string; stoppedAt?: number }) => {
          const entry = entries.find((candidate) => candidate.objectId === objectId)!;
          entry.replayTrackingStoppedAt = stoppedAt;
          ledger.rememberActiveTokenMiserReplayEntry(entry);
          return { ...entry };
        },
        restoreReplayTracking: async ({ objectIds, stoppedAt }: { objectIds: string[]; stoppedAt: number }) =>
          await Promise.all(objectIds.map((objectId) => tokenMiserStore.stopReplayTracking({ objectId, stoppedAt }))),
      };
      const { ledger, internals } = createLedger({
        host: { tokenMiserStore: tokenMiserStore as never },
        stores: { usage: {
          listThreadCompactions: async () => {
            const snapshot = persistedBoundary;
            if (timing === "during the initial read") await deliverCompaction();
            return snapshot === undefined ? [] : [{ observedAt: snapshot }];
          },
          recordThreadCompaction: async ({ compaction }: { compaction: { observedAt: number } }) => {
            if (timing === "after a marker write failure") throw new Error("fixture marker write failure");
            persistedBoundary = compaction.observedAt;
            return true;
          },
        } },
      });
      let firstSeen!: () => void;
      const firstPage = new Promise<void>((resolve) => { firstSeen = resolve; });
      const remember = ledger.rememberActiveTokenMiserReplayEntry.bind(ledger);
      vi.spyOn(ledger, "rememberActiveTokenMiserReplayEntry").mockImplementation((entry) => {
        remember(entry);
        if (entry.objectId === "first") firstSeen();
      });

      const restore = ledger.restoreTokenMiserReplayForThread("thread");
      if (timing !== "during the initial read") {
        await firstPage;
        await deliverCompaction();
      }
      await restore;

      expect(entries.map((entry) => entry.replayTrackingStoppedAt)).toEqual([observedAt, observedAt, undefined]);
      expect([...internals.activeTokenMiserReplayEntries.get("thread")!.keys()]).toEqual(["after-compaction"]);
    },
  );

  it("applies a live compaction to gates imported after its marker write failed", async () => {
    const entry = gate({ objectId: "legacy-gate", threadId: "thread", createdAt: 1, replayTrackingVersion: 2 });
    let ready = false;
    let imported = false;
    const restoreReplayTracking = vi.fn(async ({ stoppedAt }: { stoppedAt: number }) => [
      { ...entry, replayTrackingStoppedAt: stoppedAt },
    ]);
    const tokenMiserStore = {
      async prune() {
        if (!ready) throw new Error("fixture malformed legacy history");
        imported = true;
      },
      hasCompletedLegacyImport: () => imported,
      *listOpenReplayPages() { if (imported) yield [entry]; },
      restoreReplayTracking,
    };
    const { ledger, internals } = createLedger({
      host: { tokenMiserStore: tokenMiserStore as never },
      stores: { usage: { recordThreadCompaction: async () => { throw new Error("fixture marker write failed"); } } },
    });
    vi.spyOn(Date, "now").mockReturnValue(10);
    await ledger.restoreTokenMiserReplayForThread("thread");
    await ledger.handleThreadCompactionReplayBoundary({
      backend: "codex",
      notification: { method: "thread/compacted", params: { itemId: "boundary", threadId: "thread" } },
    });

    ready = true;
    await ledger.prepareTokenMiserStorage();
    await ledger.restoreTokenMiserReplayForThread("thread");
    expect(restoreReplayTracking).toHaveBeenCalledWith({ objectIds: ["legacy-gate"], threadId: "thread", stoppedAt: 10 });
    expect(internals.activeTokenMiserReplayEntries.has("thread")).toBe(false);
  });

  it("repairs later history pages and publishes their usage after a page write fails", async () => {
    const entries = ["first", "second", "third"].map((threadId) =>
      gate({ objectId: threadId, threadId, createdAt: 1, replayTrackingVersion: 2 }));
    const tokenMiserStore = {
      prune: async () => {},
      *listMetadataPages() { for (const entry of entries) yield [entry]; },
    };
    const { ledger, internals } = createLedger({ host: { tokenMiserStore: tokenMiserStore as never } });
    const persist = vi.spyOn(internals, "persistTokenMiserLedgerEntries")
      .mockRejectedValueOnce(new Error("fixture ledger write failure"))
      .mockImplementation(async ([entry]) => [{
        backend: entry!.backend ?? "codex",
        threadId: entry!.threadId,
      }]);
    const publish = vi.spyOn(ledger, "emitThreadPricingUpdated").mockResolvedValue();

    await ledger.repairTokenMiserHistory();

    expect(internals.activeTokenMiserReplayEntries.size).toBe(0);
    expect(persist.mock.calls.map(([page]) => page[0]?.threadId)).toEqual(["first", "second", "third"]);
    expect(publish.mock.calls.map(([params]) => params.threadId)).toEqual(["second", "third"]);
  });

  it("does not stop newer Token Miser replay gates for a duplicate compaction", async () => {
    const recordThreadCompaction = vi.fn().mockResolvedValueOnce(true);
    const { ledger, internals } = createLedger({ stores: { usage: { recordThreadCompaction } } });
    const stopReplayTracking = vi.spyOn(internals, "stopTokenMiserReplayTrackingAtCompaction")
      .mockResolvedValue(undefined);
    const event: AgentEvent = {
      backend: "codex",
      notification: {
        method: "thread/compacted",
        params: { itemId: "compaction-1", threadId: "thread-1" },
      },
    };

    await ledger.handleThreadCompactionReplayBoundary(event);
    await ledger.handleThreadCompactionReplayBoundary(event);

    expect(recordThreadCompaction).toHaveBeenCalledOnce();
    expect(stopReplayTracking).toHaveBeenCalledOnce();
  });

  /**
   * A thread's last ended turn is remembered until its next turn starts.
   */
  it("remembers each thread's last ended turn until its next turn starts", async () => {
    const step = fc.record({
      method: fc.constantFrom("turn/started", "turn/completed", "turn/failed", "turn/cancelled") as fc.Arbitrary<
        "turn/started" | "turn/completed" | "turn/failed" | "turn/cancelled"
      >,
      thread: fc.constantFrom("thread-a", "thread-b"),
      turn: fc.constantFrom("turn-1", "turn-2", "turn-3"),
    });
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
      const { ledger } = createLedger();
      const model = new Map<string, string>();
      for (const entry of steps) {
        ledger.trackRecentThreadUsageTurn(turnEvent(entry.method, entry.thread, entry.turn));
        const key = `codex:${entry.thread}`;
        if (entry.method === "turn/started") model.delete(key);
        else model.set(key, entry.turn);
        expect(new Map([...ledger.recentlyCompletedThreadUsageTurnRecords].map(([thread, turn]) => [thread, turn.turnId])))
          .toEqual(model);
      }
    }), { numRuns: 300 });
  });

  it("replaces a pending live usage line for the hub, and the next flush writes the replacement", async () => {
    vi.useFakeTimers();
    const batches: ThreadUsageLineRecord[][] = [];
    const { ledger, internals } = createLedger({ stores: { usage: {
      upsertThreadUsageLines: async ({ lines }: { lines: ThreadUsageLineRecord[] }) => { batches.push(lines); },
    } } });
    vi.spyOn(ledger, "emitThreadPricingUpdated").mockResolvedValue();
    internals.bufferLiveThreadUsageLine({ backend: "codex", line: usageLine("line-terminal", 1), observationSequence: 3 });
    const pending = ledger.pendingLiveThreadUsageLineRecords.get("line-terminal")!;
    ledger.setPendingLiveThreadUsageLine("line-terminal", { ...pending, line: { ...pending.line, completedAt: 9_000 } });
    expect(ledger.pendingLiveThreadUsageLineRecords.get("line-terminal")?.line.completedAt).toBe(9_000);
    await ledger.flushLiveThreadUsageLines();
    expect(batches).toEqual([[expect.objectContaining({ usageLineId: "line-terminal", completedAt: 9_000 })]]);
  });

  it("holds a reported gate's metadata by object id until its usage is recorded", () => {
    const { ledger, internals } = createLedger();
    const first = gate({ objectId: "gate-1", threadId: "thread-a", createdAt: 1 });
    ledger.rememberPendingTokenMiserInterception(first);
    ledger.rememberPendingTokenMiserInterception({ ...first, createdAt: 2 });
    ledger.rememberPendingTokenMiserInterception(gate({ objectId: "gate-2", threadId: "thread-a", createdAt: 3 }));
    expect([...internals.pendingTokenMiserInterceptions.entries()]).toEqual([
      ["gate-1", expect.objectContaining({ createdAt: 2 })],
      ["gate-2", expect.objectContaining({ createdAt: 3 })],
    ]);
  });

  it("shows its live replay cursor and live gate cards as they change", () => {
    const { ledger, internals } = createLedger();
    expect(ledger.liveThreadReplayInputCursorRecords.size).toBe(0);
    internals.liveThreadReplayInputCursor.set("codex:thread-a", { cumulativeInputTokens: 1_234 });
    expect(ledger.liveThreadReplayInputCursorRecords.get("codex:thread-a")?.cumulativeInputTokens).toBe(1_234);
    const card = { monitorId: "system:token-miser:gate", task: "Gate", status: "success", createdAt: 1, updatedAt: 1 } as ThreadSubAgentSummary;
    internals.liveTokenMiserSubAgents.set("thread-a", new Map([[card.monitorId, card]]));
    expect(ledger.liveTokenMiserSubAgentRecords.get("thread-a")?.get(card.monitorId)).toBe(card);
    expect(ledger.listLiveTokenMiserSubAgents("thread-a")).toEqual([card]);
  });

  it("coalesces same-thread repair demand and joins it before shutdown", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const tokenMiserStore = {
      prune: async () => {},
      *listMetadataPages() { yield [gate({ objectId: "gate", threadId: "thread", createdAt: 1 })]; },
      stopReplayTracking: async () => false,
    };
    const { ledger, internals } = createLedger({ host: { tokenMiserStore: tokenMiserStore as never } });
    vi.spyOn(internals, "persistTokenMiserLedgerEntries").mockImplementation(async () => {
      await released;
      return [];
    });
    await expect(ledger.drainTokenMiserLedgerWork()).resolves.toBeUndefined();
    const reconciliation = ledger.repairTokenMiserHistory("thread");
    expect(ledger.repairTokenMiserHistory("thread")).toBe(reconciliation);
    let settled = false;
    const drain = ledger.drainTokenMiserLedgerWork().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    release();
    await reconciliation;
    await drain;
    expect(settled).toBe(true);
  });

  it("runs live gate publishes one at a time, in submission order, past failures", async () => {
    // Model: a queue. Only its head may be in flight; the head starts once
    // everything submitted before it has settled, failed or not.
    const command = fc.oneof(
      fc.record({ kind: fc.constant("submit" as const), fail: fc.boolean() }),
      fc.record({ kind: fc.constant("settle" as const), pick: fc.nat({ max: 3 }) }),
    );
    const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 30 }), async (commands) => {
      const { ledger, internals } = createLedger();
      const failing = new Set<string>();
      const inFlight: { objectId: string; settle: () => void }[] = [];
      const started: string[] = [];
      const settled: string[] = [];
      let maxInFlight = 0;
      vi.spyOn(internals, "publishLiveTokenMiserLedgerEntry").mockImplementation((entry) => {
        started.push(entry.objectId);
        return new Promise<void>((resolve, reject) => {
          inFlight.push({
            objectId: entry.objectId,
            settle: () => failing.has(entry.objectId) ? reject(new Error(entry.objectId)) : resolve(),
          });
          maxInFlight = Math.max(maxInFlight, inFlight.length);
        });
      });
      const submitted: string[] = [];
      const outcomes = new Map<string, "resolved" | "rejected">();
      const settleOne = (pick: number) => {
        const [publish] = inFlight.splice(pick % inFlight.length, 1);
        publish.settle();
      };
      for (const step of commands) {
        if (step.kind === "submit") {
          const objectId = `gate-${submitted.length}`;
          submitted.push(objectId);
          if (step.fail) failing.add(objectId);
          void ledger
            .publishLiveTokenMiserLedgerEntryInOrder(gate({ objectId, threadId: "thread-live", createdAt: 1 }))
            .then(
              () => outcomes.set(objectId, "resolved"),
              () => outcomes.set(objectId, "rejected"),
            )
            .finally(() => settled.push(objectId));
        } else if (inFlight.length > 0) {
          settleOne(step.pick);
        }
        await drain();
      }
      while (inFlight.length > 0) {
        settleOne(0);
        await drain();
      }

      expect(maxInFlight).toBeLessThanOrEqual(1);
      expect(started).toEqual(submitted);
      expect(settled).toEqual(submitted);
      for (const objectId of submitted) {
        expect(outcomes.get(objectId)).toBe(failing.has(objectId) ? "rejected" : "resolved");
      }
    }));
  });

  it("is the ledger the registry's facades and hub read", async () => {
    const { registry, db } = createRegistry();
    try {
      const ledger = registryModules(registry).threadUsageLedger;
      const card = { monitorId: "system:token-miser:gate", task: "Gate", status: "success", createdAt: 1, updatedAt: 1 } as ThreadSubAgentSummary;
      (ledger as unknown as LedgerInternals).liveTokenMiserSubAgents.set("thread-a", new Map([[card.monitorId, card]]));
      expect(registry.listLiveTokenMiserSubAgents("thread-a")).toEqual([card]);
      expect(registry.mergeLiveTokenMiserSubAgents("thread-a", [])).toEqual([card]);
      expect(registry.readLiveSubAgentRevisionSource("thread-a")).toEqual([[card], []]);
      const flush = vi.spyOn(ledger, "flushLiveThreadUsageLines");
      await registry.publishLocalEvent(turnEvent("turn/completed", "thread-a", "turn-1"));
      expect(flush).toHaveBeenCalled();
      expect(ledger.recentlyCompletedThreadUsageTurnRecords.get("codex:thread-a")?.turnId).toBe("turn-1");
    } finally {
      await registry.close();
      db.close();
    }
  });

  it("publishes the owner pricing timestamp and keeps it on a request redelivered after midnight", async () => {
    const { registry, db } = createRegistry();
    const cutover = Date.parse("2027-03-01T00:00:00-08:00");
    const now = vi.spyOn(Date, "now").mockReturnValue(cutover - 1);
    const published: Array<number | undefined> = [];
    const unsubscribe = registry.onEvent((event) => {
      if (event.notification.method === "thread/tokenUsage/updated") {
        published.push(event.usagePricingAt);
      }
    });
    const publishUsage = (inputTokens: number) => {
      const last = { inputTokens: 1, outputTokens: 100_000 };
      return registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: { threadId: "thread", turnId: "turn", model: "gpt-6.2-sol", tokenUsage: {
            serviceTier: "ultrafast", last, total: { inputTokens, outputTokens: inputTokens * last.outputTokens },
          } },
        },
      });
    };
    try {
      await publishUsage(1);
      now.mockReturnValue(cutover);
      await publishUsage(1);
      await publishUsage(2);
      expect(published).toEqual([cutover - 1, cutover - 1, cutover]);
    } finally {
      unsubscribe();
      await registry.close();
      db.close();
    }
  });
});
