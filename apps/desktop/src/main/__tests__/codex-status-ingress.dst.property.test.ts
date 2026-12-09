import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  codexThreadHasActiveTurn,
  idleCodexThreadActivity,
  transition,
  type CodexThreadActivity,
} from "../app-server/codex-thread-activity";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/**
 * Proactive Single-Process Deterministic Simulation (DST) harness for Codex
 * provider ingress & status sequencing (`DesktopBackendRegistry` +
 * `codex-thread-activity.ts`).
 *
 * Wraps every async boundary (RPCs, overlay reads, message-context awaits, and
 * concurrent readThread calls) in `fc.scheduler` plus a deterministic virtual
 * clock and checks universal readiness / thinking-indicator invariants.
 */

type DstAction =
  | { kind: "readThread"; staleActive: boolean }
  | { kind: "emitStatus"; status: "active" | "idle" }
  | { kind: "advanceClock"; deltaMs: number };

const dstActionArbitrary: fc.Arbitrary<DstAction> = fc.oneof(
  fc.record({ kind: fc.constant("readThread" as const), staleActive: fc.boolean() }),
  fc.record({ kind: fc.constant("emitStatus" as const), status: fc.constantFrom<"active" | "idle">("active", "idle") }),
  fc.record({ kind: fc.constant("advanceClock" as const), deltaMs: fc.integer({ min: 1, max: 500 }) }),
);

describe("Codex status ingress DST evaluation", () => {
  it("preserves turn readiness and mid-turn thinking invariants across arbitrary fc.scheduler interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstActionArbitrary, { minLength: 4, maxLength: 10 }),
        fc.boolean(),
        fc.boolean(),
        async (scheduler, interleavedActions, idleBeforeCompleted, startTurn2BeforeIdleSettles) => {
          const threadId = "dst-thread-1";
          const clock = createSimulatedClock();

          const overlayStore = createOverlayStoreMock({ executionMode: "default" });
          const rawGetOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
          overlayStore.getThreadOverlayState = (params) =>
            scheduler.schedule(rawGetOverlay(params), "overlay:get");

          const pendingReadStatuses: Array<"active" | "idle"> = [];
          const codexClient = new MockBackendClient({
            initializeResult: { methods: ["turn/start", "thread/read"] },
            replay: {
              entries: [],
              messages: [],
              pagination: { supportsPagination: false, hasPreviousPage: false },
              threadStatus: "idle",
            },
          });

          let turnCounter = 0;
          vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
            const turnId = `turn-${++turnCounter}`;
            await scheduler.schedule(Promise.resolve(), `rpc:startTurn:${turnId}`);
            return { threadId: params.threadId, turnId };
          });

          const rawReadThread = codexClient.readThread.bind(codexClient);
          vi.spyOn(codexClient, "readThread").mockImplementation(async (params) => {
            const reported = pendingReadStatuses.shift() ?? "idle";
            const res = await scheduler.schedule(rawReadThread(params), `rpc:readThread:${reported}`);
            return { ...res, threadStatus: reported };
          });

          const registry = createDesktopBackendRegistry({
            codexClient,
            overlayStore,
            threadTitleGenerationService: null,
          });

          const internal = registry as unknown as {
            withThreadMessageContext: (event: unknown) => Promise<unknown>;
          };
          const rawWithMsgContext = internal.withThreadMessageContext.bind(registry);
          internal.withThreadMessageContext = async (event: unknown) => {
            const typed = event as { notification?: AppServerNotification };
            return await scheduler.schedule(
              rawWithMsgContext(event),
              `msgCtx:${typed.notification?.method ?? "unknown"}`,
            );
          };

          let turn1CompletedFannedOut = false;
          let turn2StartedFannedOut = false;
          let turn2CompletedFannedOut = false;
          let staleIdleClearedTurn2 = false;

          registry.onEvent(({ backend, notification }) => {
            if (backend !== "codex") return;
            if (notification.method === "turn/started" && notification.params.threadId === threadId) {
              const turnId = (notification.params.turn as { id?: string } | undefined)?.id ?? "";
              if (turnId === "turn-2") turn2StartedFannedOut = true;
            }
            if (notification.method === "turn/completed" && notification.params.threadId === threadId) {
              const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
              if (turnId === "turn-1") turn1CompletedFannedOut = true;
              if (turnId === "turn-2") turn2CompletedFannedOut = true;
            }
            if (notification.method === "thread/status/changed" && notification.params.threadId === threadId) {
              const statusType = (notification.params.status as { type?: string } | undefined)?.type;
              if (turn2StartedFannedOut && !turn2CompletedFannedOut && statusType === "idle") {
                staleIdleClearedTurn2 = true;
              }
            }
          });

          const allPromises: Promise<unknown>[] = [];
          try {
            // Turn 1 lifecycle + interleaved stale reads / status notifications
            let t1Done = false;
            const t1Promise = registry.startTurn({
              backend: "codex",
              threadId,
              input: [{ type: "text", text: "dst turn 1" }],
            });
            void t1Promise.then(
              () => { t1Done = true; },
              () => { t1Done = true; },
            );
            allPromises.push(t1Promise);

            await drainSchedulerUntil(scheduler, () => turnCounter >= 1);

            const t1Emits: Promise<void>[] = [];
            t1Emits.push(codexClient.emit({
              method: "thread/status/changed",
              params: { threadId, status: { type: "active", activeFlags: [] } },
            }));
            t1Emits.push(codexClient.emit({
              method: "turn/started",
              params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
            }));

            const midReads: Promise<unknown>[] = [];
            for (const act of interleavedActions.slice(0, Math.floor(interleavedActions.length / 2))) {
              if (act.kind === "advanceClock") {
                clock.advance(act.deltaMs);
              } else if (act.kind === "readThread") {
                pendingReadStatuses.push(act.staleActive ? "active" : "idle");
                midReads.push(registry.readThread({ backend: "codex", threadId }));
              } else if (act.kind === "emitStatus" && act.status === "active") {
                t1Emits.push(codexClient.emit({
                  method: "thread/status/changed",
                  params: { threadId, status: { type: "active", activeFlags: [] } },
                }));
              }
            }

            const completedEv: AppServerNotification = {
              method: "turn/completed",
              params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
            };
            const idleEv: AppServerNotification = {
              method: "thread/status/changed",
              params: { threadId, status: { type: "idle" } },
            };

            if (idleBeforeCompleted) {
              t1Emits.push(codexClient.emit(idleEv));
              t1Emits.push(codexClient.emit(completedEv));
            } else {
              t1Emits.push(codexClient.emit(completedEv));
              t1Emits.push(codexClient.emit(idleEv));
            }
            allPromises.push(...t1Emits, ...midReads);

            let t1EmitsDone = false;
            const t1Batch = [...t1Emits, ...midReads];
            void Promise.allSettled(t1Batch).then(() => { t1EmitsDone = true; });

            if (!startTurn2BeforeIdleSettles) {
              await drainSchedulerUntil(scheduler, () => t1Done && t1EmitsDone && turn1CompletedFannedOut);
              await t1Promise;
              await Promise.all(t1Batch);
              // Invariant 1 (PR #5064 / #5096): after turn-1 drains, stale reads/active
              // status must not leave thread occupied.
              expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false);
            } else {
              await drainSchedulerUntil(scheduler, () => t1Done && turn1CompletedFannedOut);
              await t1Promise;
            }

            // Start turn-2 (potentially racing delayed turn-1 idle fan-out!)
            let t2Done = false;
            const t2Promise = registry.startTurn({
              backend: "codex",
              threadId,
              input: [{ type: "text", text: "dst turn 2" }],
            });
            void t2Promise.then(
              () => { t2Done = true; },
              () => { t2Done = true; },
            );
            allPromises.push(t2Promise);

            await drainSchedulerUntil(scheduler, () => turnCounter >= 2);

            const t2Emits: Promise<void>[] = [];
            t2Emits.push(codexClient.emit({
              method: "turn/started",
              params: { threadId, turnId: "turn-2", turn: { id: "turn-2", status: "inProgress" } },
            }));
            t2Emits.push(codexClient.emit({
              method: "thread/status/changed",
              params: { threadId, status: { type: "active", activeFlags: [] } },
            }));

            const turn2Reads: Promise<unknown>[] = [];
            for (const act of interleavedActions.slice(Math.floor(interleavedActions.length / 2))) {
              if (act.kind === "advanceClock") {
                clock.advance(act.deltaMs);
              } else if (act.kind === "readThread") {
                pendingReadStatuses.push(act.staleActive ? "active" : "idle");
                turn2Reads.push(registry.readThread({ backend: "codex", threadId }));
              }
            }
            allPromises.push(...t2Emits, ...turn2Reads);

            let t2ActiveSettled = false;
            const t2Batch = [...t1Emits, ...midReads, ...t2Emits, ...turn2Reads];
            void Promise.allSettled(t2Batch).then(() => {
              t2ActiveSettled = true;
            });
            await drainSchedulerUntil(scheduler, () => t2Done && t2ActiveSettled);
            await t2Promise;
            await Promise.all(t2Batch);

            // Invariant 2 (PR #5096): no stale idle cleared thinking while turn-2 was active
            expect(staleIdleClearedTurn2).toBe(false);

            // Finish turn-2 cleanly and verify return to idle
            let t2EndDone = false;
            const t2EndBatch = [
              codexClient.emit({
                method: "turn/completed",
                params: { threadId, turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } },
              }),
              codexClient.emit({
                method: "thread/status/changed",
                params: { threadId, status: { type: "idle" } },
              }),
            ];
            allPromises.push(...t2EndBatch);
            void Promise.allSettled(t2EndBatch).then(() => { t2EndDone = true; });

            await drainSchedulerUntil(scheduler, () => t2EndDone);
            await Promise.all(t2EndBatch);
            expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false);
          } finally {
            clock.restore();
            await Promise.allSettled(allPromises);
            await registry.close();
          }
        },
      ),
      { numRuns: dstRunCount(20) },
    );
  });

  it("proves DST reducer oracle catches pre-#5096 stale read-active bug immediately while fixed reducer passes", () => {
    const pre5096Observe = (
      state: CodexThreadActivity,
      status: "active" | "idle",
      sequence: number,
      source: "lifecycle" | "read",
    ): CodexThreadActivity => {
      if (source === "lifecycle") {
        return transition(state, { type: "observe", observation: { status, sequence }, order: sequence, source });
      }
      if (sequence < state.statusWatermark) return state;
      return transition(
        { ...state, lifecycleStatusWatermark: 0 },
        { type: "observe", observation: { status, sequence }, order: sequence, source: "read" },
      );
    };

    type SeqOp =
      | { kind: "lifecycle_active" }
      | { kind: "lifecycle_idle" }
      | { kind: "read_stale_active" };

    const opsArb = fc.array(
      fc.constantFrom<SeqOp>(
        { kind: "lifecycle_active" },
        { kind: "lifecycle_idle" },
        { kind: "read_stale_active" },
      ),
      { minLength: 2, maxLength: 10 },
    );

    fc.assert(
      fc.property(opsArb, (ops) => {
        let state = idleCodexThreadActivity();
        let seq = 0;
        let lastLifecycle: "none" | "active" | "idle" = "none";
        for (const op of ops) {
          seq += 1;
          if (op.kind === "lifecycle_active") {
            lastLifecycle = "active";
            state = transition(state, { type: "observe", observation: { status: "active", sequence: seq }, order: seq, source: "lifecycle" });
          } else if (op.kind === "lifecycle_idle") {
            lastLifecycle = "idle";
            state = transition(state, { type: "observe", observation: { status: "idle", sequence: seq }, order: seq, source: "lifecycle" });
          } else {
            state = transition(state, { type: "observe", observation: { status: "active", sequence: seq }, order: seq, source: "read" });
          }
        }
        if (lastLifecycle === "idle") {
          expect(codexThreadHasActiveTurn(state)).toBe(false);
        }
      }),
      { numRuns: 100 },
    );

    let failed = false;
    try {
      fc.assert(
        fc.property(opsArb, (ops) => {
          let state = idleCodexThreadActivity();
          let seq = 0;
          let lastLifecycle: "none" | "active" | "idle" = "none";
          for (const op of ops) {
            seq += 1;
            if (op.kind === "lifecycle_active") {
              lastLifecycle = "active";
              state = pre5096Observe(state, "active", seq, "lifecycle");
            } else if (op.kind === "lifecycle_idle") {
              lastLifecycle = "idle";
              state = pre5096Observe(state, "idle", seq, "lifecycle");
            } else {
              state = pre5096Observe(state, "active", seq, "read");
            }
          }
          if (lastLifecycle === "idle") {
            expect(codexThreadHasActiveTurn(state)).toBe(false);
          }
        }),
        { numRuns: 100 },
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
