import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canonicalDurableSteerRequest,
  canonicalDurableTurnRequest,
} from "@pwragent/shared/durable-turn-request";
import {
  DURABLE_TURN_REQUEST_RETENTION_MS,
  type DurableTurnReceipt,
  type SubmitDurableSteerRequest,
  type SubmitDurableTurnRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import {
  DurableTurnRequestError,
  DurableTurnRequestService,
} from "../durable-turn-request-service";
import type {
  DurableRequestReceipt,
  DurableTurnRequestStorage,
} from "../durable-turn-request-storage";

const OWNER_ID = "owner-dst-1";
const SCOPE = "viewer:dst";
const BACKEND = "codex" as const;
const THREAD_ID = "thread-dst-1";

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

function makeTurnSubmission(
  id: string,
  createdAt: number,
  options: { boundedBefore?: number } = {},
): SubmitDurableTurnRequest {
  const request: SubmitDurableTurnRequest["request"] = {
    backend: BACKEND,
    threadId: THREAD_ID,
    input: [{ type: "text", text: `Prompt for ${id}` }],
    ...(options.boundedBefore !== undefined
      ? {
          boundedStart: {
            before: options.boundedBefore,
            worktreePath: "/tmp/wt-dst",
            repository: "pwrdrvr/pwragent",
          },
        }
      : {}),
  };
  const draft: SubmitDurableTurnRequest = {
    clientRequest: {
      version: 1,
      id,
      createdAt,
      payloadHash: "0".repeat(64),
    },
    request,
  };
  const canonical = canonicalDurableTurnRequest(OWNER_ID, draft);
  return {
    ...draft,
    clientRequest: {
      ...draft.clientRequest,
      payloadHash: createHash("sha256").update(canonical).digest("hex"),
    },
  };
}

function makeSteerSubmission(id: string, createdAt: number): SubmitDurableSteerRequest {
  const draft: SubmitDurableSteerRequest = {
    clientRequest: {
      version: 1,
      id,
      createdAt,
      payloadHash: "0".repeat(64),
    },
    request: {
      backend: BACKEND,
      threadId: THREAD_ID,
      expectedTurnId: "turn-active-1",
      input: [{ type: "text", text: `Steer for ${id}` }],
    },
  };
  const canonical = canonicalDurableSteerRequest(OWNER_ID, draft);
  return {
    ...draft,
    clientRequest: {
      ...draft.clientRequest,
      payloadHash: createHash("sha256").update(canonical).digest("hex"),
    },
  };
}

class MemoryDurableTurnRequestStorage implements DurableTurnRequestStorage {
  private readonly rows = new Map<string, { scope: string; receipt: DurableRequestReceipt }>();
  readonly monotonicityErrors: string[] = [];

  private key(scope: string, id: string): string {
    return `${scope}\0${id}`;
  }

  transaction<T>(work: () => T): T {
    return work();
  }

  read(scope: string, id: string): DurableRequestReceipt | undefined {
    const row = this.rows.get(this.key(scope, id));
    return row ? structuredClone(row.receipt) : undefined;
  }

  write(scope: string, receipt: DurableRequestReceipt): void {
    const k = this.key(scope, receipt.id);
    const prev = this.rows.get(k)?.receipt;
    if (!prev) return;
    if (prev.state === "completed" && receipt.state !== "completed") {
      this.monotonicityErrors.push(`Receipt ${receipt.id} regressed from "completed" to "${receipt.state}"`);
    }
    if (prev.state === "dispatched" && (receipt.state === "accepted" || receipt.state === "dispatching" || receipt.state === "uncertain")) {
      this.monotonicityErrors.push(`Receipt ${receipt.id} regressed from "dispatched" to "${receipt.state}"`);
    }
    if ("operation" in prev && prev.operation === "steerTurn" && prev.state === "uncertain" && receipt.state === "dispatched") {
      this.monotonicityErrors.push(`Steer receipt ${receipt.id} regressed from "uncertain" to "dispatched"`);
    }
    this.rows.set(k, { scope, receipt: structuredClone(receipt) });
  }

  pruneExpired(now: number): void {
    for (const [k, row] of this.rows) {
      if (row.receipt.expiresAt <= now) {
        this.rows.delete(k);
      }
    }
  }

  count(scope?: string): number {
    if (scope === undefined) return this.rows.size;
    let total = 0;
    for (const row of this.rows.values()) {
      if (row.scope === scope) total += 1;
    }
    return total;
  }

  insert(scope: string, receipt: DurableRequestReceipt): void {
    const k = this.key(scope, receipt.id);
    if (this.rows.has(k)) {
      throw new Error("UNIQUE constraint failed");
    }
    this.rows.set(k, { scope, receipt: structuredClone(receipt) });
  }

  readQueueReceipt(queueEntryId: string): DurableTurnReceipt | undefined {
    const found = this.findQueueReceipt(queueEntryId);
    return found ? structuredClone(found.receipt) : undefined;
  }

  findQueueReceipt(queueEntryId: string): { scope: string; receipt: DurableTurnReceipt } | undefined {
    for (const row of this.rows.values()) {
      if (row.receipt.queueEntryId === queueEntryId && !("operation" in row.receipt)) {
        return { scope: row.scope, receipt: structuredClone(row.receipt) };
      }
    }
    return undefined;
  }
}

async function drainSchedulerUntil(
  scheduler: fc.Scheduler,
  done: () => boolean,
  maxSteps = 800,
): Promise<void> {
  let idleTicks = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    if (scheduler.count() > 0) {
      idleTicks = 0;
      await scheduler.waitOne();
    } else if (!done()) {
      idleTicks = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (done() && scheduler.count() === 0) {
        idleTicks += 1;
        if (idleTicks >= 2) return;
      } else {
        idleTicks = 0;
      }
    }
  }
  throw new Error(`DST scheduler timed out draining tasks after ${maxSteps} steps`);
}

type DispatchMode = "queued" | "started" | "throw_unknown" | "throw_refused";
type SteerMode = "ok" | "error" | "throw";
type SimOp =
  | { kind: "submitTurn"; slot: number; bounded: boolean }
  | { kind: "submitSteer"; slot: number }
  | { kind: "getTurn"; slot: number }
  | { kind: "getSteer"; slot: number }
  | { kind: "queueEvent"; slot: number; status: "started" | "terminal" | "cancelled" | "failed"; terminalStatus?: string }
  | { kind: "toggleQueued"; slot: number; queued: boolean }
  | { kind: "advanceClock"; deltaMs: number }
  | { kind: "submitFreshPruner" };

const opArb: fc.Arbitrary<SimOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("submitTurn" as const),
      slot: fc.integer({ min: 0, max: 1 }),
      bounded: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("submitSteer" as const),
      slot: fc.integer({ min: 0, max: 1 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("getTurn" as const),
      slot: fc.integer({ min: 0, max: 1 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("getSteer" as const),
      slot: fc.integer({ min: 0, max: 1 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("queueEvent" as const),
      slot: fc.integer({ min: 0, max: 1 }),
      status: fc.constantFrom("started" as const, "terminal" as const, "cancelled" as const, "failed" as const),
      terminalStatus: fc.constantFrom("turn/completed", "turn/failed", "turn/cancelled"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("toggleQueued" as const),
      slot: fc.integer({ min: 0, max: 1 }),
      queued: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("advanceClock" as const),
      deltaMs: fc.constantFrom(
        10_000,
        6 * 60_000,
        DURABLE_TURN_REQUEST_RETENTION_MS + 1_000,
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.constant({ kind: "submitFreshPruner" as const }),
  },
);

describe("DurableTurnRequestService DST", () => {
  it("preserves at-most-once dispatch, crash-free pruning, bounded-start fencing, and monotonic receipts under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 6, maxLength: 18 }),
        fc.array(fc.constantFrom<DispatchMode>("queued", "started", "throw_unknown", "throw_refused"), { minLength: 4, maxLength: 8 }),
        fc.array(fc.constantFrom<SteerMode>("ok", "error", "throw"), { minLength: 3, maxLength: 6 }),
        async (scheduler, ops, dispatchModes, steerModes) => {
          const storage = new MemoryDurableTurnRequestStorage();
          let nowMs = 1_700_000_000_000;
          let dispatchCursor = 0;
          let steerCursor = 0;
          let prunerSeq = 100;

          const turnSubs = new Map<number, SubmitDurableTurnRequest>();
          const steerSubs = new Map<number, SubmitDurableSteerRequest>();
          const dispatchCountById = new Map<string, number>();
          const steerCountById = new Map<string, number>();
          const queuedByEntryId = new Map<string, boolean>();
          const queueEntryBySlot = new Map<number, string>();
          const unexpectedErrors: string[] = [];
          const invariantErrors: string[] = [];

          const service = new DurableTurnRequestService({
            storage,
            ownerInstanceId: OWNER_ID,
            now: () => nowMs,
            authorize: async () => {
              await scheduler.schedule(Promise.resolve(), "authorize");
            },
            admitTurn: async (req) => {
              await scheduler.schedule(Promise.resolve(), `admitTurn:${req.threadId}`);
            },
            admitSteer: async (req) => {
              await scheduler.schedule(Promise.resolve(), `admitSteer:${req.threadId}`);
            },
            dispatch: async (req) => {
              const id = req.queueEntryId;
              dispatchCountById.set(id, (dispatchCountById.get(id) ?? 0) + 1);
              if (req.boundedStart && req.boundedStart.before <= nowMs) {
                invariantErrors.push(`Dispatched boundedStart request ${id} after deadline (${req.boundedStart.before} <= ${nowMs})`);
              }
              const mode = dispatchModes[dispatchCursor++ % dispatchModes.length] ?? "queued";
              await scheduler.schedule(Promise.resolve(), `dispatch:${id}:${mode}`);
              if (mode === "throw_refused") {
                throw new DurableTurnRequestError("request_start_refused");
              }
              if (mode === "throw_unknown") {
                throw new Error("Transient network loss");
              }
              if (mode === "queued") {
                if (!queuedByEntryId.has(id)) queuedByEntryId.set(id, true);
                return {
                  backend: BACKEND,
                  threadId: THREAD_ID,
                  turnId: id,
                  queueEntryId: id,
                  queueStatus: "queued",
                };
              }
              queuedByEntryId.set(id, false);
              return {
                backend: BACKEND,
                threadId: THREAD_ID,
                turnId: `turn-${id}`,
                queueEntryId: id,
                queueStatus: "started",
              };
            },
            steer: async (req) => {
              const id = req.requestId;
              steerCountById.set(id, (steerCountById.get(id) ?? 0) + 1);
              const mode = steerModes[steerCursor++ % steerModes.length] ?? "ok";
              await scheduler.schedule(Promise.resolve(), `steer:${id}:${mode}`);
              if (mode === "throw") {
                throw new Error("Lost steer ACK");
              }
              if (mode === "error") {
                return {
                  ok: false,
                  backend: BACKEND,
                  threadId: THREAD_ID,
                  requestId: req.requestId,
                  error: { code: "stale_target", message: "private details" },
                };
              }
              return {
                ok: true,
                backend: BACKEND,
                threadId: THREAD_ID,
                requestId: req.requestId,
                turnId: req.expectedTurnId,
                disposition: "steered",
              };
            },
            isQueued: async (receipt) => {
              const initial = queuedByEntryId.get(receipt.queueEntryId) ?? false;
              await scheduler.schedule(Promise.resolve(), `isQueued:${receipt.queueEntryId}`);
              return initial;
            },
          });

          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];

          const spawnOp = (label: string, fn: () => Promise<void> | void): void => {
            pendingOps += 1;
            const promise = scheduler
              .schedule(Promise.resolve(), label)
              .then(async () => {
                try {
                  await fn();
                } catch (error) {
                  if (!(error instanceof DurableTurnRequestError)) {
                    unexpectedErrors.push(`${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
                  }
                } finally {
                  pendingOps -= 1;
                }
              });
            opPromises.push(promise);
          };

          for (const [idx, op] of ops.entries()) {
            spawnOp(`op:${idx}:${op.kind}`, async () => {
              switch (op.kind) {
                case "submitTurn": {
                  let sub = turnSubs.get(op.slot);
                  if (!sub) {
                    const id = makeUuid(op.slot + 1);
                    sub = makeTurnSubmission(id, nowMs, {
                      ...(op.bounded ? { boundedBefore: nowMs + 60_000 } : {}),
                    });
                    turnSubs.set(op.slot, sub);
                  }
                  const receipt = await service.submit(SCOPE, sub);
                  queueEntryBySlot.set(op.slot, receipt.queueEntryId);
                  break;
                }
                case "submitSteer": {
                  let sub = steerSubs.get(op.slot);
                  if (!sub) {
                    const id = makeUuid(50 + op.slot);
                    sub = makeSteerSubmission(id, nowMs);
                    steerSubs.set(op.slot, sub);
                  }
                  await service.submitSteer(SCOPE, sub);
                  break;
                }
                case "getTurn": {
                  const sub = turnSubs.get(op.slot);
                  if (!sub) return;
                  await service.get(SCOPE, {
                    id: sub.clientRequest.id,
                    backend: BACKEND,
                    threadId: THREAD_ID,
                  });
                  break;
                }
                case "getSteer": {
                  const sub = steerSubs.get(op.slot);
                  if (!sub) return;
                  await service.getSteer(SCOPE, {
                    id: sub.clientRequest.id,
                    backend: BACKEND,
                    threadId: THREAD_ID,
                  });
                  break;
                }
                case "queueEvent": {
                  const sub = turnSubs.get(op.slot);
                  if (!sub) return;
                  const entryId =
                    queueEntryBySlot.get(op.slot)
                    ?? storage.read(SCOPE, sub.clientRequest.id)?.queueEntryId;
                  if (!entryId) return;
                  if (op.status !== "started") {
                    queuedByEntryId.set(entryId, false);
                  }
                  service.observeQueueEvent({
                    backend: BACKEND,
                    threadId: THREAD_ID,
                    queueEntryId: entryId,
                    status: op.status,
                    ...(op.status === "started" ? { turnId: `turn-q-${idx}` } : {}),
                    ...(op.status === "terminal" ? { terminalStatus: op.terminalStatus } : {}),
                  });
                  break;
                }
                case "toggleQueued": {
                  const sub = turnSubs.get(op.slot);
                  if (!sub) return;
                  const entryId =
                    queueEntryBySlot.get(op.slot)
                    ?? storage.read(SCOPE, sub.clientRequest.id)?.queueEntryId;
                  if (entryId) queuedByEntryId.set(entryId, op.queued);
                  break;
                }
                case "advanceClock": {
                  nowMs += op.deltaMs;
                  break;
                }
                case "submitFreshPruner": {
                  const id = makeUuid(prunerSeq++);
                  const fresh = makeTurnSubmission(id, nowMs);
                  await service.submit(SCOPE, fresh);
                  break;
                }
              }
            });
          }

          await drainSchedulerUntil(
            scheduler,
            () => pendingOps === 0 && scheduler.count() === 0,
          );
          await Promise.all(opPromises);

          // I1: At-most-once dispatch/steer per request
          for (const [id, count] of dispatchCountById) {
            expect(count, `Duplicate dispatch for ${id}`).toBeLessThanOrEqual(1);
          }
          for (const [id, count] of steerCountById) {
            expect(count, `Duplicate steer for ${id}`).toBeLessThanOrEqual(1);
          }
          // I2: Zero unexpected crashes (e.g. null-deref after pruneExpired)
          expect(unexpectedErrors).toEqual([]);
          // I3/I4: Zero monotonicity or bounded-start deadline violations
          expect(storage.monotonicityErrors).toEqual([]);
          expect(invariantErrors).toEqual([]);
        },
      ),
      { numRuns: dstRunCount(80) },
    );
  });

  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("refuses boundedStart dispatch if deadline passes while admitTurn is in flight", async () => {
    const storage = new MemoryDurableTurnRequestStorage();
    let nowMs = 1_700_000_000_000;
    const admitGate = deferred<void>();
    let dispatchCalls = 0;

    const service = new DurableTurnRequestService({
      storage,
      ownerInstanceId: OWNER_ID,
      now: () => nowMs,
      authorize: async () => {},
      admitTurn: async () => {
        await admitGate.promise;
      },
      dispatch: async (req) => {
        dispatchCalls += 1;
        return { backend: BACKEND, threadId: THREAD_ID, turnId: "t-1", queueEntryId: req.queueEntryId, queueStatus: "started" };
      },
    });

    const sub = makeTurnSubmission(makeUuid(1), nowMs, { boundedBefore: nowMs + 30_000 });
    const pending = service.submit(SCOPE, sub);
    await new Promise<void>((r) => setImmediate(r));

    // Advance past boundedStart.before while admitTurn is suspended.
    nowMs += 60_000;
    admitGate.resolve();

    await expect(pending).rejects.toMatchObject({ code: "request_expired" });
    expect(dispatchCalls).toBe(0);
  });

  it("does not crash when pruneExpired evicts an expired receipt while dispatch or isQueued is in flight", async () => {
    const storage = new MemoryDurableTurnRequestStorage();
    let nowMs = 1_700_000_000_000;
    const dispatchGate = deferred<void>();
    let firstDispatch = true;

    const service = new DurableTurnRequestService({
      storage,
      ownerInstanceId: OWNER_ID,
      now: () => nowMs,
      authorize: async () => {},
      dispatch: async (req) => {
        if (firstDispatch) {
          firstDispatch = false;
          await dispatchGate.promise;
        }
        return { backend: BACKEND, threadId: THREAD_ID, turnId: req.queueEntryId, queueEntryId: req.queueEntryId, queueStatus: "queued" };
      },
      isQueued: async () => false,
    });

    const sub1 = makeTurnSubmission(makeUuid(1), nowMs);
    const p1 = service.submit(SCOPE, sub1);
    await new Promise<void>((r) => setImmediate(r));

    // Advance past retention and submit a fresh request to trigger pruneExpired().
    nowMs += DURABLE_TURN_REQUEST_RETENTION_MS + 1_000;
    const sub2 = makeTurnSubmission(makeUuid(2), nowMs);
    await service.submit(SCOPE, sub2);
    expect(storage.read(SCOPE, sub1.clientRequest.id)).toBeUndefined();

    // Resuming the pruned in-flight dispatch must settle cleanly without null-deref.
    dispatchGate.resolve();
    const settled = await p1;
    expect(settled.state).toBe("uncertain");
  });

  it("returns the refreshed storage receipt from reconcile() when observeQueueEvent advances state during isQueued()", async () => {
    const storage = new MemoryDurableTurnRequestStorage();
    const nowMs = 1_700_000_000_000;
    const isQueuedGate = deferred<boolean>();
    let firstIsQueued = true;

    const service = new DurableTurnRequestService({
      storage,
      ownerInstanceId: OWNER_ID,
      now: () => nowMs,
      authorize: async () => {},
      dispatch: async (req) => ({
        backend: BACKEND,
        threadId: THREAD_ID,
        turnId: req.queueEntryId,
        queueEntryId: req.queueEntryId,
        queueStatus: "queued",
      }),
      isQueued: async () => {
        if (firstIsQueued) {
          firstIsQueued = false;
          return true;
        }
        return await isQueuedGate.promise;
      },
    });

    const sub = makeTurnSubmission(makeUuid(1), nowMs);
    const initial = await service.submit(SCOPE, sub);
    expect(initial.state).toBe("accepted");

    const getPromise = service.get(SCOPE, { id: sub.clientRequest.id, backend: BACKEND, threadId: THREAD_ID });
    await new Promise<void>((r) => setImmediate(r));

    // Queue event advances storage to dispatched while isQueued() is suspended, then isQueued resolves true.
    service.observeQueueEvent({
      backend: BACKEND,
      threadId: THREAD_ID,
      queueEntryId: initial.queueEntryId,
      status: "started",
      turnId: "t-live-1",
    });
    isQueuedGate.resolve(true);

    const refreshed = await getPromise;
    expect(refreshed?.state).toBe("dispatched");
    expect(refreshed?.result?.turnId).toBe("t-live-1");
  });

  it("preserves sticky uncertain state on late steerTurn settlement after stale-dispatch reconciliation", async () => {
    const storage = new MemoryDurableTurnRequestStorage();
    let nowMs = 1_700_000_000_000;
    const steerGate = deferred<void>();

    const service = new DurableTurnRequestService({
      storage,
      ownerInstanceId: OWNER_ID,
      now: () => nowMs,
      authorize: async () => {},
      dispatch: async (req) => ({
        backend: BACKEND,
        threadId: THREAD_ID,
        turnId: "t-1",
        queueEntryId: req.queueEntryId,
        queueStatus: "started",
      }),
      steer: async (req) => {
        await steerGate.promise;
        return {
          ok: true,
          backend: BACKEND,
          threadId: THREAD_ID,
          requestId: req.requestId,
          turnId: req.expectedTurnId,
          disposition: "steered",
        };
      },
    });

    const steerSub = makeSteerSubmission(makeUuid(50), nowMs);
    const pendingSteer = service.submitSteer(SCOPE, steerSub);
    await new Promise<void>((r) => setImmediate(r));

    // Stale dispatch window expires; getSteer observes and persists "uncertain".
    nowMs += 6 * 60_000;
    const stale = await service.getSteer(SCOPE, { id: steerSub.clientRequest.id, backend: BACKEND, threadId: THREAD_ID });
    expect(stale?.state).toBe("uncertain");

    // Late steer completion must not regress "uncertain" back to "dispatched".
    steerGate.resolve();
    const settled = await pendingSteer;
    expect(settled.state).toBe("uncertain");
    expect(storage.monotonicityErrors).toEqual([]);
  });

  it("refuses to claim or dispatch an unclaimed accepted replay when boundedStart.before expires during admitTurn", async () => {
    const storage = new MemoryDurableTurnRequestStorage();
    let nowMs = 1_700_000_000_000;
    let dispatches = 0;
    const admitGate = deferred<void>();

    const service = new DurableTurnRequestService({
      storage,
      ownerInstanceId: OWNER_ID,
      now: () => nowMs,
      authorize: async () => {},
      admitTurn: async () => {
        await admitGate.promise;
      },
      dispatch: async (req) => {
        dispatches += 1;
        return {
          backend: BACKEND,
          threadId: THREAD_ID,
          turnId: "t-late",
          queueEntryId: req.queueEntryId,
          queueStatus: "started",
        };
      },
    });

    const sub = makeTurnSubmission(makeUuid(51), nowMs, { boundedBefore: nowMs + 10_000 });
    // Simulate a crash between the admit and claim transactions: an unclaimed accepted row without result.
    storage.insert(SCOPE, {
      version: 1,
      id: sub.clientRequest.id,
      payloadHash: sub.clientRequest.payloadHash,
      ownerInstanceId: OWNER_ID,
      backend: BACKEND,
      threadId: THREAD_ID,
      queueEntryId: "durable-turn:crashed-before-claim",
      state: "accepted",
      acceptedAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + 24 * 60 * 60_000,
    });

    const replayPromise = service.submit(SCOPE, sub);
    await new Promise<void>((r) => setImmediate(r));

    // Deadline passes while admitTurn is suspended.
    nowMs += 10_001;
    admitGate.resolve();

    await expect(replayPromise).rejects.toMatchObject({ code: "request_expired" });
    expect(dispatches).toBe(0);
    expect(storage.read(SCOPE, sub.clientRequest.id)?.state).toBe("accepted");
  });
});
