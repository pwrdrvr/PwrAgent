import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  researchApproachOccupiesSlot,
  researchApproachResumable,
  type ResearchActor,
  type ResearchRun,
  type ResearchThread,
  type StartResearchRequest,
} from "@pwragent/shared/research";
import {
  ResearchAdmissionRefused,
  ResearchService,
  type ResearchPorts,
} from "../research-service";
import { MemoryResearchStorage } from "./fixtures/research-memory-storage";

const COORDINATOR_THREAD: ResearchThread = { backend: "codex", threadId: "coord-1" };
const COORDINATOR_AGENT = {
  ...COORDINATOR_THREAD,
  kind: "agent" as const,
  turnId: "coord-turn-1",
  callId: "start-call-1",
};
const OPERATOR: ResearchActor = { ...COORDINATOR_THREAD, kind: "operator" };

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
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
      // Flush microtask chains from detached operations (e.g. adopt()'s performStop or deadline timers)
      // and ensure no new scheduler tasks were enqueued before declaring quiescence.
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

type ScheduledTimer = {
  id: number;
  fireAt: number;
  callback: () => void;
  cancelled: boolean;
};

class VirtualTimerWheel {
  nowMs: number;
  private nextTimerId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(initialMs = 1_700_000_000_000) {
    this.nowMs = initialMs;
  }

  now = (): number => this.nowMs;

  schedule = (callback: () => void, delay: number): (() => void) => {
    const id = this.nextTimerId++;
    const timer: ScheduledTimer = {
      id,
      fireAt: this.nowMs + Math.max(0, delay),
      callback,
      cancelled: false,
    };
    this.timers.set(id, timer);
    return () => {
      timer.cancelled = true;
      this.timers.delete(id);
    };
  };

  get activeCount(): number {
    return this.timers.size;
  }

  advance(deltaMs: number): number {
    this.nowMs += deltaMs;
    return this.fireDue();
  }

  fireDue(): number {
    let fired = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const due = [...this.timers.values()]
        .filter((t) => !t.cancelled && t.fireAt <= this.nowMs)
        .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)[0];
      if (!due) break;
      this.timers.delete(due.id);
      if (due.cancelled) continue;
      fired += 1;
      due.callback();
    }
    return fired;
  }
}

type SpawnMode = "ok" | "early_end" | "refused";
type NotifyMode =
  | "started"
  | "queued"
  | "queued_early_cancelled"
  | "queued_early_started"
  | "queued_and_turn"
  | "empty_receipt";

type SimOp =
  | { kind: "workerFinding"; approachPick: number }
  | { kind: "workerSubmit"; approachPick: number }
  | { kind: "coordinatorReview"; decision: "accepted" | "revision_requested" | "rejected"; submissionPick: number }
  | { kind: "assignItem"; itemPick: number }
  | { kind: "cancelItem"; itemPick: number }
  | { kind: "workerEnd"; approachPick: number; failed: boolean; cancelled: boolean }
  | { kind: "queueEvent"; status: "started" | "terminal" | "cancelled" | "failed" }
  | { kind: "changeBounds"; workers?: number; turnMinutes?: number | null; totalWorkerMinutes?: number | null; minutes?: number | null }
  | { kind: "stop"; outcome: "stopped" | "deadline" | "completed" }
  | { kind: "adoptAndResume"; doResume: boolean }
  | { kind: "toggleDecisionBatch"; approachPick: number; active: boolean }
  | { kind: "advanceClock"; deltaMs: number };

const opArb: fc.Arbitrary<SimOp> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("workerFinding" as const),
      approachPick: fc.integer({ min: 0, max: 3 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("workerSubmit" as const),
      approachPick: fc.integer({ min: 0, max: 3 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("coordinatorReview" as const),
      decision: fc.constantFrom(
        "accepted" as const,
        "revision_requested" as const,
        "revision_requested" as const,
        "rejected" as const,
      ),
      submissionPick: fc.integer({ min: 0, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("assignItem" as const),
      itemPick: fc.integer({ min: 0, max: 5 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("cancelItem" as const),
      itemPick: fc.integer({ min: 0, max: 5 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("workerEnd" as const),
      approachPick: fc.integer({ min: 0, max: 3 }),
      failed: fc.boolean(),
      cancelled: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("queueEvent" as const),
      status: fc.constantFrom("started" as const, "terminal" as const, "cancelled" as const, "failed" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("changeBounds" as const),
      workers: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
      turnMinutes: fc.option(fc.constantFrom(1, 3, null), { nil: undefined }),
      totalWorkerMinutes: fc.option(fc.constantFrom(2, 6, null), { nil: undefined }),
      minutes: fc.option(fc.constantFrom(5, 15, null), { nil: undefined }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("stop" as const),
      outcome: fc.constantFrom("stopped" as const, "deadline" as const, "completed" as const),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("adoptAndResume" as const),
      doResume: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("toggleDecisionBatch" as const),
      approachPick: fc.integer({ min: 0, max: 3 }),
      active: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("advanceClock" as const),
      deltaMs: fc.constantFrom(-10_000, 30_000, 65_000, 180_000),
    }),
  },
);

const spawnModeArb = fc.constantFrom<SpawnMode>("ok", "ok", "early_end", "refused");
const notifyModeArb = fc.constantFrom<NotifyMode>(
  "started",
  "queued",
  "queued_early_cancelled",
  "queued_early_started",
  "queued_and_turn",
  "empty_receipt",
);

describe("ResearchService DST", () => {
  it("preserves stopping/exhaustion convergence, outcome fidelity, timer hygiene, and journal consistency under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.integer({ min: 1, max: 2 }),
        fc.option(fc.constantFrom(2, 5), { nil: undefined }),
        fc.option(fc.constantFrom(3, 8), { nil: undefined }),
        fc.array(opArb, { minLength: 5, maxLength: 16 }),
        fc.array(spawnModeArb, { minLength: 4, maxLength: 12 }),
        fc.array(notifyModeArb, { minLength: 6, maxLength: 16 }),
        async (scheduler, workerCount, initialTurnMinutes, initialTotalWorkerMinutes, ops, spawnModes, notifyModes) => {
          const storage = new MemoryResearchStorage();
          const wheel = new VirtualTimerWheel(1_700_000_000_000);
          let ownerSeq = 1;
          let workerSeq = 1;
          let turnSeq = 1;
          let queueSeq = 1;
          let reqSeq = 1;
          let spawnCursor = 0;
          let notifyCursor = 0;

          const activeDecisionThreads = new Set<string>();
          const liveQueuedEntries = new Map<string, { thread: ResearchThread; turnId?: string; settled: boolean }>();
          const awaitingStartThreads = new Set<string>();
          const ownerAlive = new Set<string>(["owner-1"]);
          const invariantErrors: string[] = [];
          const bgPromises: Promise<void>[] = [];
          let pendingBg = 0;

          const trackBg = (promise: Promise<void>): void => {
            pendingBg += 1;
            bgPromises.push(
              promise
                .catch(() => {})
                .finally(() => {
                  pendingBg -= 1;
                }),
            );
          };

          const closedOwners = new Set<string>();
          const makeService = (ownerId: string): ResearchService => {
            const serviceRef: { current?: ResearchService } = {};
            const checkNotClosedPort = (portName: string): void => {
              if (closedOwners.has(ownerId)) {
                invariantErrors.push(`Closed owner "${ownerId}" invoked port.${portName}() after close()`);
              }
            };
            const ports: ResearchPorts = {
              ownerId,
              ownerPid: 1000 + ownerSeq,
              ownerStartedAt: 100,
              isOwnerAlive: (owner) => ownerAlive.has(owner.ownerId),
              now: wheel.now,
              schedule: wheel.schedule,
              changed: () => {},
              onError: () => {},
              readyDecisionProviders: () =>
                scheduler.schedule(Promise.resolve(), `readyDecisions:${ownerId}`).then(() => []),
              hasActiveBackgroundDecisionBatch: (thread) =>
                activeDecisionThreads.has(`${thread.backend}:${thread.threadId}`),
              cancelDecisionBatches: async (thread) => {
                checkNotClosedPort("cancelDecisionBatches");
                await scheduler.schedule(Promise.resolve(), `cancelDecisions:${thread.threadId}`);
                activeDecisionThreads.delete(`${thread.backend}:${thread.threadId}`);
              },
              spawn: async (_ctx, _task, _title, _mode, onCreated) => {
                checkNotClosedPort("spawn");
                const mode = spawnModes[spawnCursor++ % spawnModes.length] ?? "ok";
                await scheduler.schedule(Promise.resolve(), `spawn:pre:${workerSeq}`);
                const worker: ResearchThread = { backend: "codex", threadId: `w-${workerSeq++}` };
                onCreated(worker);
                if (mode === "refused") {
                  throw new ResearchAdmissionRefused("Provider refused spawn");
                }
                const turnId = `t-${turnSeq++}`;
                if (mode === "early_end") {
                  serviceRef.current?.observeStart(worker, turnId);
                  serviceRef.current?.observeEnd(worker, turnId, {});
                }
                await scheduler.schedule(Promise.resolve(), `spawn:post:${worker.threadId}`);
                return { ...worker, turnId };
              },
              stop: async (worker) => {
                checkNotClosedPort("stop");
                await scheduler.schedule(Promise.resolve(), `stop:${worker.threadId}:${worker.turnId ?? "none"}`);
              },
              notify: async (_actor, target) => {
                checkNotClosedPort("notify");
                const mode = notifyModes[notifyCursor++ % notifyModes.length] ?? "started";
                await scheduler.schedule(Promise.resolve(), `notify:pre:${target.threadId}:${mode}`);
                if (mode === "empty_receipt") {
                  awaitingStartThreads.add(`${target.backend}:${target.threadId}`);
                  return {};
                }
                if (mode === "started") {
                  const turnId = `t-${turnSeq++}`;
                  return { turnId };
                }
                const queueEntryId = `q-${queueSeq++}`;
                if (mode === "queued_and_turn") {
                  const turnId = `t-${turnSeq++}`;
                  liveQueuedEntries.set(queueEntryId, { thread: target, turnId, settled: false });
                  return { queueEntryId, turnId };
                }
                liveQueuedEntries.set(queueEntryId, { thread: target, settled: false });
                if (mode === "queued_early_cancelled") {
                  liveQueuedEntries.get(queueEntryId)!.settled = true;
                  if (serviceRef.current) {
                    trackBg(serviceRef.current.observeQueue(target, queueEntryId, "cancelled"));
                  }
                } else if (mode === "queued_early_started") {
                  const turnId = `t-${turnSeq++}`;
                  liveQueuedEntries.get(queueEntryId)!.turnId = turnId;
                  if (serviceRef.current) {
                    trackBg(serviceRef.current.observeQueue(target, queueEntryId, "started", turnId));
                  }
                }
                await scheduler.schedule(Promise.resolve(), `notify:post:${queueEntryId}`);
                return { queueEntryId };
              },
              cancelQueued: async (queueEntryId) => {
                const rec = liveQueuedEntries.get(queueEntryId);
                // Advisory coordinator review notices queued before close() may be withdrawn after close().
                if (rec?.thread.threadId !== COORDINATOR_THREAD.threadId) {
                  checkNotClosedPort("cancelQueued");
                }
                await scheduler.schedule(Promise.resolve(), `cancelQueued:${queueEntryId}`);
                if (rec && !rec.settled) {
                  rec.settled = true;
                  if (rec.turnId) return { turnId: rec.turnId };
                }
                return {};
              },
            };
            const svc = new ResearchService(storage, ports);
            serviceRef.current = svc;
            return svc;
          };

          let currentOwnerId = "owner-1";
          let service = makeService(currentOwnerId);
          const allServices: ResearchService[] = [service];

          const startReq: StartResearchRequest = {
            objective: "Audit ResearchService async state machine",
            minutes: 10,
            ...(initialTurnMinutes !== undefined ? { turnMinutes: initialTurnMinutes } : {}),
            ...(initialTotalWorkerMinutes !== undefined ? { totalWorkerMinutes: initialTotalWorkerMinutes } : {}),
            workspaceMode: "none",
            approaches: Array.from({ length: workerCount }, (_, idx) => ({
              title: `Approach ${idx + 1}`,
              task: `Investigate seam ${idx + 1}`,
            })),
          };

          let runId: string | undefined;
          let firstStopOutcome: "stopped" | "deadline" | "completed" | undefined;
          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];

          const spawnOp = (label: string, fn: () => Promise<void> | void): void => {
            pendingOps += 1;
            const promise = scheduler
              .schedule(Promise.resolve(), label)
              .then(async () => {
                try {
                  await fn();
                } catch {
                  // Expected domain validation rejections (e.g. run stopped / worker limit)
                } finally {
                  pendingOps -= 1;
                }
              });
            opPromises.push(promise);
          };

          // Launch initial start under scheduler
          spawnOp("start", async () => {
            const header = await service.start(startReq, COORDINATOR_AGENT);
            runId = header.id;
          });

          const getRun = (): ResearchRun | undefined => {
            const id = runId ?? storage.all()[0]?.id;
            return id ? storage.get(id) : undefined;
          };

          for (const [idx, op] of ops.entries()) {
            spawnOp(`op:${idx}:${op.kind}`, async () => {
              const run = getRun();
              if (!run) return;
              const id = run.id;

              switch (op.kind) {
                case "workerFinding": {
                  const approach = run.approaches[op.approachPick % run.approaches.length];
                  if (!approach?.worker) return;
                  await service.update(
                    id,
                    `req-${reqSeq++}`,
                    {
                      action: "finding",
                      approachId: approach.id,
                      kind: "experiment",
                      text: `Finding ${reqSeq}`,
                      paths: ["src/example.ts"],
                    },
                    { ...approach.worker, kind: "agent" },
                  );
                  break;
                }
                case "workerSubmit": {
                  const approach = run.approaches[op.approachPick % run.approaches.length];
                  if (!approach?.worker) return;
                  await service.update(
                    id,
                    `req-${reqSeq++}`,
                    {
                      action: "submit",
                      approachId: approach.id,
                      text: `Candidate ${reqSeq}`,
                      paths: ["src/example.ts"],
                    },
                    { ...approach.worker, kind: "agent", turnId: approach.worker.turnId ?? "t0", callId: `c-${reqSeq}` },
                  );
                  break;
                }
                case "coordinatorReview": {
                  if (run.submissions.length === 0) return;
                  const sub = run.submissions[op.submissionPick % run.submissions.length]!;
                  await service.update(
                    id,
                    `req-${reqSeq++}`,
                    {
                      action: "review",
                      submissionId: sub.id,
                      decision: op.decision,
                      reason: `Review ${op.decision}`,
                    },
                    OPERATOR,
                  );
                  break;
                }
                case "assignItem": {
                  if (run.items.length === 0) return;
                  const item = run.items[op.itemPick % run.items.length]!;
                  await service.assign(
                    {
                      runId: id,
                      itemId: item.id,
                      expectedVersion: item.version,
                      task: `Follow up ${reqSeq}`,
                    },
                    { ...COORDINATOR_AGENT, callId: `assign-${reqSeq++}` },
                  );
                  break;
                }
                case "cancelItem": {
                  if (run.items.length === 0) return;
                  const item = run.items[op.itemPick % run.items.length]!;
                  await service.work(
                    id,
                    `req-${reqSeq++}`,
                    {
                      action: "work",
                      itemId: item.id,
                      expectedVersion: item.version,
                      state: "cancelled",
                      reason: "No longer needed",
                    },
                    OPERATOR,
                  );
                  break;
                }
                case "workerEnd": {
                  const approach = run.approaches[op.approachPick % run.approaches.length];
                  if (!approach?.worker?.turnId) return;
                  service.observeEnd(approach.worker, approach.worker.turnId, {
                    failed: op.failed,
                    cancelled: op.cancelled,
                  });
                  break;
                }
                case "queueEvent": {
                  const openEntry = [...liveQueuedEntries.entries()].find(([, rec]) => !rec.settled);
                  if (!openEntry) return;
                  const [entryId, rec] = openEntry;
                  let turnId = rec.turnId;
                  if (op.status === "started" && !turnId) {
                    turnId = `t-${turnSeq++}`;
                    rec.turnId = turnId;
                  }
                  if (op.status === "terminal" && !turnId) {
                    turnId = `t-${turnSeq++}`;
                    rec.turnId = turnId;
                  }
                  if (op.status === "terminal" || op.status === "cancelled" || op.status === "failed") {
                    rec.settled = true;
                  }
                  await service.observeQueue(rec.thread, entryId, op.status, turnId);
                  break;
                }
                case "changeBounds": {
                  if (
                    op.workers === undefined
                    && op.turnMinutes === undefined
                    && op.totalWorkerMinutes === undefined
                    && op.minutes === undefined
                  ) {
                    return;
                  }
                  await service.update(
                    id,
                    `req-${reqSeq++}`,
                    {
                      action: "bounds",
                      ...(op.workers !== undefined ? { workers: op.workers } : {}),
                      ...(op.turnMinutes !== undefined ? { turnMinutes: op.turnMinutes } : {}),
                      ...(op.totalWorkerMinutes !== undefined ? { totalWorkerMinutes: op.totalWorkerMinutes } : {}),
                      ...(op.minutes !== undefined ? { minutes: op.minutes } : {}),
                    },
                    OPERATOR,
                  );
                  break;
                }
                case "stop": {
                  const before = storage.header(id);
                  const willEnterStopping =
                    before?.status === "running"
                    && (op.outcome !== "completed" || storage.hasSubmission(id, "accepted"));
                  if (willEnterStopping && firstStopOutcome === undefined) {
                    firstStopOutcome = op.outcome;
                  }
                  await service.stop(id, OPERATOR, op.outcome, `Stop (${op.outcome})`, `stop-${reqSeq++}`);
                  break;
                }
                case "adoptAndResume": {
                  const currentHeader = storage.header(id);
                  if (!currentHeader || !["running", "stopping"].includes(currentHeader.status)) return;
                  // Simulate crash of previous owner and takeover by new owner.
                  ownerAlive.delete(currentHeader.ownerId);
                  closedOwners.add(currentOwnerId);
                  service.close();
                  ownerSeq += 1;
                  currentOwnerId = `owner-${ownerSeq}`;
                  ownerAlive.add(currentOwnerId);
                  service = makeService(currentOwnerId);
                  allServices.push(service);
                  service.initialize();
                  if (op.doResume) {
                    await service.update(
                      id,
                      `resume-${reqSeq++}`,
                      { action: "resume" },
                      OPERATOR,
                    );
                  }
                  break;
                }
                case "toggleDecisionBatch": {
                  const approach = run.approaches[op.approachPick % run.approaches.length];
                  if (!approach?.worker) return;
                  const key = `${approach.worker.backend}:${approach.worker.threadId}`;
                  if (op.active) {
                    activeDecisionThreads.add(key);
                  } else {
                    activeDecisionThreads.delete(key);
                    service.observeDecisionBatchFinished(approach.worker);
                  }
                  break;
                }
                case "advanceClock": {
                  wheel.advance(op.deltaMs);
                  break;
                }
              }
            });
          }

          try {
            // Phase 1: drain all scheduled ops and background queue observations
            await drainSchedulerUntil(
              scheduler,
              () => pendingOps === 0 && pendingBg === 0 && scheduler.count() === 0,
            );
            await Promise.all(opPromises);
            await Promise.all(bgPromises);

            // Phase 2: settle remaining background decision batches and live queued entries
            // if the run is stopping (so we verify stopping convergence without external hangs)
            const midRun = getRun();
            if (midRun) {
              if (midRun.status === "stopping") {
                for (const [entryId, rec] of liveQueuedEntries) {
                  if (!rec.settled) {
                    rec.settled = true;
                    trackBg(service.observeQueue(rec.thread, entryId, "cancelled"));
                  }
                }
                for (const approach of midRun.approaches) {
                  if (approach.worker?.turnId && !["ended", "stopped", "failed"].includes(approach.state)) {
                    service.observeEnd(approach.worker, approach.worker.turnId, { cancelled: true });
                  }
                }
                await drainSchedulerUntil(
                  scheduler,
                  () => pendingBg === 0 && scheduler.count() === 0,
                );
                await Promise.all(bgPromises);
              }
            }

            const finalRun = getRun();
            if (!finalRun) return;

            // Invariant I0: zero mid-run invariant violations
            expect(invariantErrors).toEqual([]);

            // Invariant I6: Journal integrity (strictly consecutive seqs, activeWorkers matches occupying slots)
            expect(finalRun.events.map((e) => e.seq)).toEqual(
              Array.from({ length: finalRun.events.length }, (_, i) => i + 1),
            );
            const expectedActive = finalRun.approaches.filter(researchApproachOccupiesSlot).length;
            expect(finalRun.activeWorkers).toBe(expectedActive);

            // Invariant I1: Stopping convergence & outcome fidelity
            const hasUnknownState =
              finalRun.approaches.some((a) => a.state === "unknown")
              || finalRun.deliveries.some((d) => d.state === "unknown");
            if (!hasUnknownState) {
              expect(
                finalRun.status,
                `Run wedged in status="${finalRun.status}" (approaches=${JSON.stringify(finalRun.approaches.map((a) => ({ id: a.id, state: a.state, turnId: a.worker?.turnId })))}, deliveries=${JSON.stringify(finalRun.deliveries.map((d) => ({ id: d.id, state: d.state, turnId: d.turnId })))})`,
              ).not.toBe("stopping");
            }
            if (firstStopOutcome !== undefined && ["stopped", "deadline", "completed"].includes(finalRun.status)) {
              expect(
                finalRun.status,
                `Initial stop outcome "${firstStopOutcome}" was hijacked to "${finalRun.status}" (reason="${finalRun.reason}")`,
              ).toBe(firstStopOutcome);
            }
            if (["stopped", "deadline", "completed"].includes(finalRun.status)) {
              expect(finalRun.activeWorkers).toBe(0);
              expect(storage.deliveries(finalRun.id, { open: true })).toEqual([]);
              // No item left stuck in cancel_requested once terminal
              const stuckCancelItems = finalRun.items.filter((item) => item.work.state === "cancel_requested");
              expect(
                stuckCancelItems.map((i) => i.id),
                `Items stuck in cancel_requested after run reached "${finalRun.status}"`,
              ).toEqual([]);
            }

            // Invariant I2: Exhaustion convergence when running with 0 active workers, no submissions,
            // no resumable interrupted workers, no active background decision batches, and no explicit
            // coordinator item cancellation (work("cancelled") intentionally leaves the run running so
            // the coordinator can reassign or pivot).
            if (finalRun.status === "running" && finalRun.activeWorkers === 0) {
              const hasSub = storage.hasSubmission(finalRun.id);
              const hasResumable = finalRun.approaches.some(
                (a) => a.interrupted && researchApproachResumable(a, (itemId) => storage.readItem(finalRun.id, itemId)),
              );
              const hasBgDecisions = finalRun.approaches.some(
                (a) => a.state === "ended" && a.worker && activeDecisionThreads.has(`${a.worker.backend}:${a.worker.threadId}`),
              );
              const hasExplicitItemCancel = finalRun.items.some((item) => item.work.state === "cancelled");
              if (!hasSub && !hasResumable && !hasBgDecisions && !hasExplicitItemCancel) {
                expect(
                  finalRun.status,
                  `Run stayed in "running" with 0 activeWorkers, no submissions, no resumable workers, and no background decision batches`,
                ).toBe("exhausted");
              }
            }

            // Invariant I3: No ghost "starting" or "pending" approaches after quiescence
            // (every "starting" approach must have an unsettled live queued entry waiting for admission)
            if (finalRun.status === "running") {
              for (const approach of finalRun.approaches) {
                expect(
                  approach.state,
                  `Approach ${approach.id} stranded in "pending" after start/assign settled`,
                ).not.toBe("pending");
                if (approach.state === "starting") {
                  const workerKey = approach.worker ? `${approach.worker.backend}:${approach.worker.threadId}` : undefined;
                  const hasLiveQueue = approach.worker !== undefined
                    && [...liveQueuedEntries.values()].some(
                      (rec) => !rec.settled
                        && rec.thread.backend === approach.worker!.backend
                        && rec.thread.threadId === approach.worker!.threadId,
                    );
                  const awaitingObserveStart = workerKey !== undefined && awaitingStartThreads.has(workerKey);
                  expect(
                    hasLiveQueue || awaitingObserveStart,
                    `Approach ${approach.id} stranded in "starting" with no unsettled queued entry (worker=${JSON.stringify(approach.worker)})`,
                  ).toBe(true);
                }
              }
            }

            // Invariant I4: No revision delivery stays "queued" if it already received a turnId and is not queued
            for (const delivery of finalRun.deliveries) {
              if (delivery.state === "queued" && delivery.turnId !== undefined) {
                expect(
                  delivery.state,
                  `Delivery ${delivery.id} has turnId=${delivery.turnId} but state is still "queued"`,
                ).toBe("started");
              }
            }

            // Invariant I5: Timer hygiene on terminal status and after close()
            if (["stopped", "deadline", "completed", "exhausted"].includes(finalRun.status)) {
              expect(
                wheel.activeCount,
                `Leaked ${wheel.activeCount} timer(s) after run settled into "${finalRun.status}"`,
              ).toBe(0);
            }
          } finally {
            for (const svc of allServices) svc.close();
          }
          expect(wheel.activeCount).toBe(0);
        },
      ),
      { numRuns: dstRunCount(60) },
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

  function basePorts(
    ownerId: string,
    wheel: VirtualTimerWheel,
    alive: Set<string>,
    overrides: Partial<ResearchPorts> = {},
  ): ResearchPorts {
    return {
      ownerId,
      ownerPid: 1000,
      ownerStartedAt: 100,
      isOwnerAlive: (owner) => alive.has(owner.ownerId),
      now: wheel.now,
      schedule: wheel.schedule,
      changed: () => {},
      onError: () => {},
      spawn: async (_ctx, _task, _title, _mode, onCreated) => {
        const worker: ResearchThread = { backend: "codex", threadId: `w-${ownerId}` };
        onCreated(worker);
        return { ...worker, turnId: `t-${ownerId}` };
      },
      stop: async () => {},
      notify: async () => ({ turnId: `tn-${ownerId}` }),
      cancelQueued: async () => ({}),
      ...overrides,
    };
  }

  it("fences closed/superseded owner continuations from mutating an adopted run or invoking ports after close()", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const spawnGate = deferred<void>();
    const cancelGate = deferred<void>();
    const closedPortCalls: string[] = [];
    let owner1Closed = false;

    const owner1 = new ResearchService(
      storage,
      basePorts("owner-1", wheel, alive, {
        spawn: async (_ctx, _task, _title, _mode, onCreated) => {
          const worker: ResearchThread = { backend: "codex", threadId: "w-1" };
          onCreated(worker);
          await spawnGate.promise;
          return { ...worker, turnId: "t-1" };
        },
        cancelDecisionBatches: async () => {
          if (owner1Closed) closedPortCalls.push("cancelDecisionBatches");
          await cancelGate.promise;
        },
        stop: async () => {
          if (owner1Closed) closedPortCalls.push("stop");
        },
      }),
    );

    const startPromise = owner1.start(
      {
        objective: "Ownership fence regression",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    await new Promise<void>((r) => setImmediate(r));
    const runId = storage.all()[0]!.id;

    // Begin stopping on owner-1 (suspends on cancelDecisionBatches), then simulate crash + owner-2 adoption.
    const stopPromise = owner1.stop(runId, OPERATOR, "stopped", "Owner 1 stopping");
    await new Promise<void>((r) => setImmediate(r));
    alive.delete("owner-1");
    owner1Closed = true;
    owner1.close();

    alive.add("owner-2");
    const owner2 = new ResearchService(storage, basePorts("owner-2", wheel, alive));
    try {
      owner2.initialize();
      await new Promise<void>((r) => setImmediate(r));
      const revAfterAdopt = storage.header(runId)!.revision;
      expect(storage.get(runId)!.status).toBe("stopped");

      // Resume owner-1's suspended spawn and cancelDecisionBatches continuations.
      spawnGate.resolve();
      cancelGate.resolve();
      await Promise.all([startPromise, stopPromise]);

      expect(closedPortCalls).toEqual([]);
      expect(storage.header(runId)!.ownerId).toBe("owner-2");
      expect(storage.header(runId)!.revision).toBe(revAfterAdopt);
      expect(storage.get(runId)!.status).toBe("stopped");
      expect(wheel.activeCount).toBe(0);
    } finally {
      owner2.close();
    }
  });

  it("exhausts a running run when adopt() cuts off only unspawned non-resumable workers", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const readyGate = deferred<readonly []>();

    const owner1 = new ResearchService(
      storage,
      basePorts("owner-1", wheel, alive, {
        readyDecisionProviders: () => readyGate.promise,
      }),
    );

    const startPromise = owner1.start(
      {
        objective: "Unspawned adoption exhaustion regression",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    await new Promise<void>((r) => setImmediate(r));
    const runId = storage.all()[0]!.id;

    // Crash owner-1 before worker thread is even created.
    alive.delete("owner-1");
    owner1.close();
    alive.add("owner-2");
    const owner2 = new ResearchService(storage, basePorts("owner-2", wheel, alive));
    try {
      owner2.initialize();
      readyGate.resolve([]);
      await startPromise;

      const finalRun = storage.get(runId)!;
      expect(finalRun.status).toBe("exhausted");
      expect(finalRun.activeWorkers).toBe(0);
      expect(wheel.activeCount).toBe(0);
    } finally {
      owner2.close();
    }
  });

  it("settles cancel_requested items when performStop() stops pending or already-ended approaches", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const spawnGate = deferred<void>();
    let spawnCount = 0;

    const service = new ResearchService(
      storage,
      basePorts("owner-1", wheel, alive, {
        spawn: async (_ctx, _task, _title, _mode, onCreated) => {
          spawnCount += 1;
          const worker: ResearchThread = { backend: "codex", threadId: `w-${spawnCount}` };
          onCreated(worker);
          if (spawnCount === 2) {
            throw new ResearchAdmissionRefused("Refused second worker");
          }
          if (spawnCount === 1) {
            await spawnGate.promise;
          }
          return { ...worker, turnId: `t-${spawnCount}` };
        },
      }),
    );
    try {
      const startPromise = service.start(
        {
          objective: "Item cancel settlement regression",
          minutes: 10,
          workspaceMode: "none",
          approaches: [{ title: "A1", task: "Task 1" }],
        },
        COORDINATOR_AGENT,
      );
      await new Promise<void>((r) => setImmediate(r));
      const runId = storage.all()[0]!.id;
      spawnGate.resolve();
      await startPromise;

      // Post a finding from w-1, raise worker limit, and assign that finding item to a new worker
      // whose spawn is refused (state="failed"). Then stop the run: performStop marks the underway
      // finding item cancel_requested even though its assignment is already failed, and must settle
      // it to cancelled.
      const worker = storage.get(runId)!.approaches[0]!.worker!;
      await service.update(
        runId,
        "finding-1",
        { action: "finding", approachId: "a1", kind: "experiment", text: "Clue", paths: ["src/a.ts"] },
        { ...worker, kind: "agent" },
      );
      const findingId = storage.get(runId)!.findings[0]!.id;
      await service.update(runId, "bounds-1", { action: "bounds", workers: 2 }, OPERATOR);
      const findingItem = storage.readItem(runId, findingId)!;
      await service.assign(
        { runId, itemId: findingId, expectedVersion: findingItem.version, task: "Follow up" },
        { ...COORDINATOR_AGENT, callId: "assign-1" },
      );

      await service.stop(runId, OPERATOR, "stopped", "User stop");

      const finalRun = storage.get(runId)!;
      expect(finalRun.status).toBe("stopped");
      expect(finalRun.items.filter((item) => item.work.state === "cancel_requested")).toEqual([]);
      expect(storage.readItem(runId, findingId)!.work.state).toBe("cancelled");
    } finally {
      service.close();
    }
  });

  it("preserves the initial stop outcome when a second stop() arrives while status is still stopping", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const readyGate = deferred<readonly []>();

    const service = new ResearchService(
      storage,
      basePorts("owner-1", wheel, alive, {
        readyDecisionProviders: () => readyGate.promise,
      }),
    );
    try {
      const startPromise = service.start(
        {
          objective: "Stop outcome fidelity regression",
          minutes: 10,
          workspaceMode: "none",
          approaches: [{ title: "A1", task: "Task 1" }],
        },
        COORDINATOR_AGENT,
      );
      await new Promise<void>((r) => setImmediate(r));
      const runId = storage.all()[0]!.id;

      // First stop finishes performStop while a1 is still in pendingStarts, leaving status="stopping".
      await service.stop(runId, OPERATOR, "stopped", "Operator stop");
      expect(storage.header(runId)!.status).toBe("stopping");

      // Second stop with a different outcome arrives after first stop exited this.stops.
      await service.stop(runId, OPERATOR, "deadline", "Deadline fired later");
      readyGate.resolve([]);
      await startPromise;

      const finalRun = storage.get(runId)!;
      expect(finalRun.status).toBe("stopped");
      expect(finalRun.reason).toContain("stopped:");
    } finally {
      service.close();
    }
  });

  it("completes an exhausted run even if revision advances while awaiting cancelDecisionBatches", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const cancelGate = deferred<void>();

    const service = new ResearchService(
      storage,
      basePorts("owner-1", wheel, alive, {
        cancelDecisionBatches: async () => {
          await cancelGate.promise;
        },
      }),
    );
    try {
      const header = await service.start(
        {
          objective: "Stale revision complete regression",
          minutes: 10,
          workspaceMode: "none",
          approaches: [{ title: "A1", task: "Task 1" }],
        },
        COORDINATOR_AGENT,
      );
      const runId = header.id;
      const worker = storage.get(runId)!.approaches[0]!.worker!;

      // Submit candidate, end worker, accept submission -> mark run interrupted via harness-style or exhaust first?
      // Exhaust with 0 submissions, then submit? Better: accept a submission after exhausting via adopt?
      // Actually: submit -> review(accepted) -> simulate crash -> adopt leaves status="running", so instead:
      // Exhaust a run (end worker with 0 submissions), then reopen? No: for exhausted + accepted submission,
      // simulate a worker ending with a submission accepted while interrupted:
      await service.update(
        runId,
        "sub-1",
        { action: "submit", approachId: "a1", text: "Candidate", paths: ["src/a.ts"] },
        { ...worker, kind: "agent", turnId: worker.turnId!, callId: "c-sub" },
      );
      const subId = storage.get(runId)!.submissions[0]!.id;
      await service.update(
        runId,
        "rev-1",
        { action: "review", submissionId: subId, decision: "accepted", reason: "Good" },
        OPERATOR,
      );
      // Force interrupted status in journal (simulating a previously interrupted run ready to complete)
      const current = storage.header(runId)!;
      storage.append(runId, current.revision, {
        seq: current.revision + 1,
        commandId: "force-interrupted",
        signature: "interrupted",
        at: wheel.now(),
        actor: OPERATOR,
        data: { type: "status", status: "interrupted", reason: "Interrupted prior process" },
      });

      const completePromise = service.stop(runId, OPERATOR, "completed", "Done", "finish-1");
      await new Promise<void>((r) => setImmediate(r));

      // Advance revision concurrently while stop(..., "completed") is awaiting cancelDecisionBatches.
      await service.update(
        runId,
        "rev-2",
        { action: "review", submissionId: subId, decision: "accepted", reason: "Double-checked" },
        OPERATOR,
      );

      cancelGate.resolve();
      const finished = await completePromise;
      expect(finished.status).toBe("completed");
    } finally {
      service.close();
    }
  });

  it("records revision delivery state as started when notify returns both queueEntryId and turnId", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);

    const service = new ResearchService(
      storage,
      basePorts("owner-1", wheel, alive, {
        notify: async () => ({ queueEntryId: "q-immediate", turnId: "t-immediate" }),
      }),
    );
    try {
      const header = await service.start(
        {
          objective: "Delivery receipt precedence regression",
          minutes: 10,
          workspaceMode: "none",
          approaches: [{ title: "A1", task: "Task 1" }],
        },
        COORDINATOR_AGENT,
      );
      const runId = header.id;
      const worker = storage.get(runId)!.approaches[0]!.worker!;
      await service.update(
        runId,
        "sub-1",
        { action: "submit", approachId: "a1", text: "Candidate", paths: ["src/a.ts"] },
        { ...worker, kind: "agent", turnId: worker.turnId!, callId: "c-sub" },
      );
      const subId = storage.get(runId)!.submissions[0]!.id;
      await service.update(
        runId,
        "rev-1",
        { action: "review", submissionId: subId, decision: "revision_requested", reason: "Fix edge case" },
        OPERATOR,
      );

      const delivery = storage.get(runId)!.deliveries[0]!;
      expect(delivery.turnId).toBe("t-immediate");
      expect(delivery.queueEntryId).toBe("q-immediate");
      expect(delivery.state).toBe("started");
    } finally {
      service.close();
    }
  });

  it("fences resume() after readyDecisionProviders when run stops before notify()", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);

    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive));
    const header = await owner1.start(
      {
        objective: "Resume post-readyRaw fencing regression",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    const runId = header.id;
    alive.delete("owner-1");
    owner1.close();

    alive.add("owner-2");
    const readyGate = deferred<readonly []>();
    let notifyCalls = 0;
    const owner2 = new ResearchService(
      storage,
      basePorts("owner-2", wheel, alive, {
        readyDecisionProviders: () => readyGate.promise,
        notify: async () => {
          notifyCalls += 1;
          return { turnId: "t-should-not-run" };
        },
      }),
    );
    try {
      owner2.initialize();
      const resumePromise = owner2.update(runId, "resume-1", { action: "resume" }, OPERATOR);
      await new Promise<void>((r) => setImmediate(r));

      // Stop the run while resume() is suspended awaiting readyDecisionProviders.
      const stopPromise = owner2.stop(runId, OPERATOR, "stopped", "Stopped during resume");
      readyGate.resolve([]);
      await Promise.all([resumePromise, stopPromise]);

      expect(notifyCalls).toBe(0);
      expect(storage.get(runId)!.status).toBe("stopped");
      expect(storage.get(runId)!.approaches[0]!.state).toBe("stopped");
    } finally {
      owner2.close();
    }
  });

  it("buffers early observeQueue cancellation arriving before resume() notify() resolves", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);

    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive));
    const header = await owner1.start(
      {
        objective: "Early observeQueue resume regression",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    const runId = header.id;
    alive.delete("owner-1");
    owner1.close();

    alive.add("owner-2");
    const owner2Ref: { current?: ResearchService } = {};
    const owner2 = new ResearchService(
      storage,
      basePorts("owner-2", wheel, alive, {
        notify: async (_actor, target) => {
          // Queue cancels entry before notify() returns its queueEntryId receipt.
          await owner2Ref.current!.observeQueue(target, "q-early-cancel", "cancelled");
          return { queueEntryId: "q-early-cancel" };
        },
      }),
    );
    owner2Ref.current = owner2;
    try {
      owner2.initialize();
      await owner2.update(runId, "resume-1", { action: "resume" }, OPERATOR);

      const approach = storage.get(runId)!.approaches[0]!;
      expect(approach.state).toBe("stopped");
      expect(approach.interrupted).toBe(true);
      expect(storage.get(runId)!.activeWorkers).toBe(0);
    } finally {
      owner2.close();
    }
  });

  it("keeps a resumed approach in starting until observeStart arrives when notify() returns an empty receipt", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);

    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive));
    const header = await owner1.start(
      {
        objective: "Empty resume receipt waits for observeStart",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    const runId = header.id;
    const worker = storage.get(runId)!.approaches[0]!.worker!;
    alive.delete("owner-1");
    owner1.close();

    alive.add("owner-2");
    const owner2 = new ResearchService(
      storage,
      basePorts("owner-2", wheel, alive, {
        notify: async () => ({}),
      }),
    );
    try {
      owner2.initialize();
      await owner2.update(runId, "resume-1", { action: "resume" }, OPERATOR);

      expect(storage.get(runId)!.approaches[0]!.state).toBe("starting");
      await owner2.observeStart({ backend: worker.backend, threadId: worker.threadId }, "t-resumed-later");
      expect(storage.get(runId)!.approaches[0]!.state).toBe("running");
      expect(storage.get(runId)!.approaches[0]!.worker?.turnId).toBe("t-resumed-later");
    } finally {
      owner2.close();
    }
  });

  it("settles a stop after an empty resume receipt is followed by late worker admission", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const worker: ResearchThread = { backend: "codex", threadId: "w-1" };
    const spawnReply = deferred();
    const notifySent = deferred();
    const notifyReply = deferred();
    const interruptedTurns: Array<string | undefined> = [];
    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive, {
      spawn: async (_context, _task, _title, _mode, onCreated) => {
        onCreated(worker);
        await spawnReply.promise;
        return { ...worker, turnId: "t-old" };
      },
    }));
    const start = owner1.start({
      objective: "Stop while resuming an adopted worker",
      minutes: 10,
      workspaceMode: "none",
      approaches: [{ title: "A1", task: "Task 1" }],
    }, COORDINATOR_AGENT);
    const runId = storage.all()[0]!.id;
    alive.delete("owner-1");
    owner1.close();

    alive.add("owner-2");
    const owner2 = new ResearchService(storage, basePorts("owner-2", wheel, alive, {
      notify: async () => {
        notifySent.resolve();
        await notifyReply.promise;
        return {};
      },
      stop: async (admitted) => { interruptedTurns.push(admitted.turnId); },
    }));
    try {
      owner2.initialize();
      spawnReply.resolve();
      await start;
      const resume = owner2.update(runId, "resume-1", { action: "resume" }, OPERATOR);
      await notifySent.promise;
      await owner2.stop(runId, OPERATOR, "stopped", "Stop during resume");
      notifyReply.resolve();
      await resume;

      expect(storage.get(runId)).toMatchObject({
        status: "stopping",
        activeWorkers: 1,
        approaches: [{ state: "unknown", worker }],
        deliveries: [],
      });
      expect(interruptedTurns).toEqual([]);

      await owner2.observeStart(worker, "t-resumed");
      expect(interruptedTurns).toEqual(["t-resumed"]);
      expect(storage.get(runId)).toMatchObject({
        status: "stopped",
        reason: "stopped: Stop during resume",
        activeWorkers: 0,
        approaches: [{ state: "stopped", note: "The worker was stopped." }],
      });
      expect(wheel.activeCount).toBe(0);
    } finally {
      owner2.close();
    }
  });

  it("retries a late admitted turn whose interrupt failed while stopping another worker", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);
    const workers: ResearchThread[] = [
      { backend: "codex", threadId: "w-1" },
      { backend: "codex", threadId: "w-2" },
    ];
    let spawned = 0;
    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive, {
      spawn: async (_context, _task, _title, _mode, onCreated) => {
        const worker = workers[spawned++]!;
        onCreated(worker);
        return { ...worker, turnId: `t-old-${spawned}` };
      },
    }));
    const { id } = await owner1.start({
      objective: "Retry a worker admitted during stop",
      workspaceMode: "none",
      approaches: [{ title: "A1", task: "Task 1" }, { title: "A2", task: "Task 2" }],
    }, COORDINATOR_AGENT);
    alive.delete("owner-1");
    owner1.close();

    const firstInterrupt = deferred();
    const releaseFirstInterrupt = deferred();
    const interruptedTurns: Array<string | undefined> = [];
    alive.add("owner-2");
    const owner2 = new ResearchService(storage, basePorts("owner-2", wheel, alive, {
      notify: async () => ({}),
      stop: async ({ turnId }) => {
        const firstAttempt = !interruptedTurns.includes(turnId);
        interruptedTurns.push(turnId);
        if (turnId === "t-resumed-1") {
          firstInterrupt.resolve();
          await releaseFirstInterrupt.promise;
        } else if (firstAttempt) {
          throw new Error("Transient interrupt failure");
        }
      },
    }));
    try {
      owner2.initialize();
      await owner2.update(id, "resume-1", { action: "resume" }, OPERATOR);
      await owner2.observeStart(workers[0]!, "t-resumed-1");
      const stopping = owner2.stop(id, OPERATOR, "stopped", "Stop both workers");
      await firstInterrupt.promise;
      try {
        await owner2.observeStart(workers[1]!, "t-resumed-2");
        expect(storage.get(id)?.approaches[1]).toMatchObject({
          state: "unknown",
          worker: { turnId: "t-resumed-2" },
        });
      } finally {
        releaseFirstInterrupt.resolve();
        await stopping;
      }

      expect(interruptedTurns).toEqual(["t-resumed-1", "t-resumed-2", "t-resumed-2"]);
      expect(storage.header(id)).toMatchObject({ status: "stopped", activeWorkers: 0 });
    } finally {
      owner2.close();
    }
  });

  it("allows dead-owner Harness crash recovery and post-restart review/completion of retained runs", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set<string>();
    const cancelledDecisionThreads: string[] = [];

    // Seed a live Harness run and a retired native run owned by a dead process.
    const harnessRunId = "run-harness-dead";
    storage.create(harnessRunId, "start:harness", {
      seq: 1,
      commandId: "start",
      signature: "seed",
      at: wheel.now(),
      actor: OPERATOR,
      data: {
        type: "created",
        objective: "Dead-owner Harness run",
        coordinator: COORDINATOR_THREAD,
        ownerId: "dead-owner",
        ownerPid: 111,
        ownerStartedAt: 10,
        workspaceMode: "none",
        approaches: [{ id: "a1", title: "A1", task: "T1", state: "running" }],
        harness: {
          version: 1,
          mode: "execute",
          project: "p",
          session: "s",
          swarm: "w",
          workspace: "/w",
          upstreamRevision: "rev-1",
          cursor: 1,
          members: ["m1"],
          cancelSupported: true,
          note: "",
          state: "running",
        },
      },
    });

    const retainedRunId = "run-retained-dead";
    storage.create(retainedRunId, "start:retained", {
      seq: 1,
      commandId: "start",
      signature: "seed",
      at: wheel.now(),
      actor: OPERATOR,
      data: {
        type: "created",
        objective: "Dead-owner retained native run",
        coordinator: COORDINATOR_THREAD,
        ownerId: "dead-owner",
        ownerPid: 111,
        ownerStartedAt: 10,
        workspaceMode: "none",
        approaches: [{ id: "a1", title: "A1", task: "T1", state: "ended" }],
      },
    });
    storage.append(retainedRunId, 1, {
      seq: 2,
      commandId: "sub-1",
      signature: "sub-1",
      at: wheel.now(),
      actor: OPERATOR,
      data: {
        type: "submission",
        submission: { id: "s1", approachId: "a1", text: "Candidate", paths: [] },
      },
    });
    storage.append(retainedRunId, 2, {
      seq: 3,
      commandId: "retire-1",
      signature: "retire-1",
      at: wheel.now(),
      actor: OPERATOR,
      data: { type: "status", status: "interrupted", reason: "Prior owner exited" },
    });

    alive.add("new-owner");
    const service = new ResearchService(
      storage,
      basePorts("new-owner", wheel, alive, {
        cancelDecisionBatches: async (thread) => {
          cancelledDecisionThreads.push(thread.threadId);
        },
      }),
    );
    try {
      service.initialize();
      // Dead-owner live Harness run must be retired to interrupted on initialize().
      expect(storage.header(harnessRunId)!.status).toBe("interrupted");

      // Dead-owner retained run can be reviewed and completed after restart, cancelling decisions.
      await service.update(
        retainedRunId,
        "rev-1",
        { action: "review", submissionId: "s1", decision: "accepted", reason: "Accepted after restart" },
        OPERATOR,
      );
      const sub = storage.readItem(retainedRunId, "s1");
      expect(sub?.type === "submission" && sub.record.review?.decision).toBe("accepted");

      const finished = await service.update(
        retainedRunId,
        "fin-1",
        { action: "finish", reason: "Completed after restart" },
        OPERATOR,
      );
      expect(finished.status).toBe("completed");
      expect(cancelledDecisionThreads).toContain(COORDINATOR_THREAD.threadId);
    } finally {
      service.close();
    }
  });

  it("exhausts a running run after resume() settles when the resumed worker ends while pendingStarts is held", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);

    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive));
    const header = await owner1.start(
      {
        objective: "Resume exhaustion convergence regression",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    const runId = header.id;
    alive.delete("owner-1");
    owner1.close();

    alive.add("owner-2");
    const owner2Ref: { current?: ResearchService } = {};
    const owner2 = new ResearchService(
      storage,
      basePorts("owner-2", wheel, alive, {
        notify: async (_actor, target) => {
          // Worker starts and finishes before notify() resolves, while pendingStarts still holds a1.
          await owner2Ref.current!.observeStart(target, "t-resumed-fast");
          owner2Ref.current!.observeEnd(target, "t-resumed-fast", {});
          return { turnId: "t-resumed-fast" };
        },
      }),
    );
    owner2Ref.current = owner2;
    try {
      owner2.initialize();
      await owner2.update(runId, "resume-1", { action: "resume" }, OPERATOR);

      const finalRun = storage.get(runId)!;
      expect(finalRun.status).toBe("exhausted");
      expect(finalRun.activeWorkers).toBe(0);
      expect(wheel.activeCount).toBe(0);
    } finally {
      owner2.close();
    }
  });

  it("applies buffered queue terminal events when resume() notify returns both queueEntryId and turnId", async () => {
    const storage = new MemoryResearchStorage();
    const wheel = new VirtualTimerWheel();
    const alive = new Set(["owner-1"]);

    const owner1 = new ResearchService(storage, basePorts("owner-1", wheel, alive));
    const header = await owner1.start(
      {
        objective: "Combined resume receipt terminal replay regression",
        minutes: 10,
        workspaceMode: "none",
        approaches: [{ title: "A1", task: "Task 1" }],
      },
      COORDINATOR_AGENT,
    );
    const runId = header.id;
    alive.delete("owner-1");
    owner1.close();

    alive.add("owner-2");
    const owner2Ref: { current?: ResearchService } = {};
    const owner2 = new ResearchService(
      storage,
      basePorts("owner-2", wheel, alive, {
        notify: async (_actor, target) => {
          // Queue publishes terminal before notify() resolves with both queueEntryId and turnId.
          await owner2Ref.current!.observeQueue(target, "q-combo", "terminal", "t-combo", { failed: true, note: "Turn failed fast" });
          return { queueEntryId: "q-combo", turnId: "t-combo" };
        },
      }),
    );
    owner2Ref.current = owner2;
    try {
      owner2.initialize();
      await owner2.update(runId, "resume-1", { action: "resume" }, OPERATOR);

      const finalRun = storage.get(runId)!;
      expect(finalRun.approaches[0]!.state).toBe("failed");
      expect(finalRun.approaches[0]!.worker?.turnId).toBe("t-combo");
      expect(finalRun.status).toBe("exhausted");
      expect(finalRun.activeWorkers).toBe(0);
    } finally {
      owner2.close();
    }
  });
});
