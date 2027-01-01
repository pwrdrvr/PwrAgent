import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadReplay,
  AppServerThreadReviewEntry,
  AppServerThreadTurnStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CodexArtifactRecoveryCursor,
  CodexCompletionRecoveryRequest,
  CodexCompletionRecoveryResult,
  CodexCompletionRecoveryScannedTurn,
} from "@pwragent/owner-core/codex-app-server/client";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/**
 * Proactive Single-Process Deterministic Simulation (DST) harness for Codex
 * bounded completion recovery (`DesktopBackendRegistry` +
 * `codex_artifact_cursors` + `scheduleTranscriptRepairs` + rewind fencing).
 *
 * Wraps every async boundary (cursor load/save/clear, provider delta/full
 * reads, overlay reads, sub-agent worker repairs, and startTurn acceptances)
 * under `fc.scheduler` plus a deterministic virtual clock and verifies:
 * 1. Persisted cursor validity & monotonicity (only real provider turn IDs,
 *    never synthetic managed review IDs, never regresses between rewinds,
 *    never resurrects a pre-rewind turn).
 * 2. Native review completeness (every settled native review at/before the
 *    cursor was successfully imported despite transient import failures).
 * 3. Native worker completeness (every `codex-native` worker at/before the
 *    cursor was restored without being clobbered behind an in-flight repair).
 */

type SimTurnKind = "ordinary" | "review" | "worker" | "in_progress";

type SimTurn = {
  id: string;
  kind: SimTurnKind;
  status: AppServerThreadTurnStatus;
  text: string;
  reviewId?: string;
  workerId?: string;
  openReview?: boolean;
};

type DstOp =
  | { kind: "appendTurn"; turnKind: SimTurnKind; failReviewImportOnce: boolean }
  | { kind: "startAcceptedTurn" }
  | { kind: "foregroundRead" }
  | { kind: "rewindToPrefix" }
  | { kind: "closeOpenReviews" }
  | { kind: "advanceClock"; deltaMs: number };

const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("appendTurn" as const),
    turnKind: fc.constantFrom<SimTurnKind>("ordinary", "review", "worker", "in_progress"),
    failReviewImportOnce: fc.boolean(),
  }),
  fc.constant({ kind: "startAcceptedTurn" as const }),
  fc.constant({ kind: "foregroundRead" as const }),
  fc.constant({ kind: "rewindToPrefix" as const }),
  fc.constant({ kind: "closeOpenReviews" as const }),
  fc.record({
    kind: fc.constant("advanceClock" as const),
    deltaMs: fc.integer({ min: 1, max: 1000 }),
  }),
);

function buildEntriesForSimTurn(turn: SimTurn): AppServerThreadEntry[] {
  const entries: AppServerThreadEntry[] = [
    {
      type: "message",
      id: `${turn.id}-user`,
      role: "user",
      text: `Prompt ${turn.id}`,
      turn: { id: turn.id, status: turn.status },
    },
  ];
  if (turn.kind === "review" && turn.reviewId) {
    entries.push({
      type: "review",
      id: `${turn.reviewId}-start`,
      review: `Reviewing ${turn.id}`,
      displayText: `Reviewing ${turn.id}`,
      turn: { id: turn.id, status: turn.status },
    });
    if (!turn.openReview) {
      entries.push({
        type: "review",
        id: turn.reviewId,
        review: `Findings for ${turn.id}`,
        createdAt: 1_700_000_000_000,
        turn: { id: turn.id, status: turn.status },
      });
    }
  } else if (turn.kind === "worker" && turn.workerId) {
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: `${turn.id}-worker-act`,
      summary: `Worker ${turn.workerId}`,
      turn: { id: turn.id, status: turn.status },
      details: [{
        id: `${turn.id}-worker-call`,
        kind: "command",
        label: `Worker ${turn.workerId}`,
        command: {
          displayCommand: `Worker ${turn.workerId}`,
          subAgent: {
            backend: "codex",
            origin: "codex-native",
            operation: "complete",
            agents: [{ threadId: turn.workerId, status: "completed" }],
          },
        },
      }],
    };
    entries.push(activity);
  }
  if (turn.status !== "in_progress") {
    entries.push({
      type: "message",
      id: `${turn.id}-assistant`,
      role: "assistant",
      text: turn.text,
      turn: { id: turn.id, status: turn.status },
    });
  }
  return entries;
}

function buildReplayForTurns(turns: readonly SimTurn[], hasPreviousPage: boolean): AppServerThreadReplay {
  const entries = turns.flatMap(buildEntriesForSimTurn);
  const messages = entries.filter((entry) => entry.type === "message");
  const hasRunning = turns.some((turn) => turn.status === "in_progress");
  return {
    entries,
    messages,
    pagination: {
      supportsPagination: true,
      hasPreviousPage,
    },
    threadStatus: hasRunning ? "active" : "idle",
  };
}

describe("Codex bounded completion recovery DST", () => {
  it("preserves cursor monotonicity, review/worker completeness, and rewind fencing under arbitrary fc.scheduler interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArb, { minLength: 5, maxLength: 14, size: "max" }),
        async (scheduler, ops) => {
          const threadId = "dst-codex-recovery-1";
          const clock = createSimulatedClock();

          let turnSeq = 0;
          const providerTurns: SimTurn[] = [];
          const validProviderTurnIds = new Set<string>();
          const rewoundTurnIds = new Set<string>();
          const failOnceReviewIds = new Set<string>();
          const importedReviewIds = new Set<string>();
          const restoredWorkerIds = new Set<string>();

          let storedCursor: CodexArtifactRecoveryCursor | undefined;
          const cursorHistory: Array<{
            rewindGeneration: number;
            coveredTurnId: string;
            indexAtCommit: number;
            rewoundBeforeCommit: boolean;
          }> = [];
          let rewindGeneration = 0;

          const managedReviewEntry: AppServerThreadReviewEntry = {
            type: "review",
            id: "managed-review-overlay-only",
            review: "Managed review stored only in overlay",
            createdAt: clock.now(),
            turn: { id: "managed-synthetic-turn-id", status: "completed" },
          };

          const overlayStore = createOverlayStoreMock({
            executionMode: "default",
            overlays: {
              [`codex:${threadId}`]: {
                backend: "codex",
                threadId,
                executionMode: "default",
                extraLinkedDirectories: [],
                managedReviewEntries: [managedReviewEntry],
              },
            },
          });

          const rawGetOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
          overlayStore.getThreadOverlayState = (params) =>
            scheduler.schedule(rawGetOverlay(params), "overlay:get");
          const rawListSubAgents = overlayStore.listThreadSubAgents.bind(overlayStore);
          overlayStore.listThreadSubAgents = (params) =>
            scheduler.schedule(rawListSubAgents(params), "overlay:listSubAgents");

          overlayStore.readCodexArtifactCursor = (id) =>
            scheduler.schedule(
              Promise.resolve(id === threadId ? storedCursor : undefined),
              "cursor:read",
            );
          overlayStore.setCodexArtifactCursor = (id, cursor) =>
            scheduler.schedule(
              Promise.resolve().then(() => {
                if (id !== threadId) return false;
                const changed = storedCursor?.coveredTurnId !== cursor.coveredTurnId;
                storedCursor = cursor;
                const idx = providerTurns.findIndex((turn) => turn.id === cursor.coveredTurnId);
                cursorHistory.push({
                  rewindGeneration,
                  coveredTurnId: cursor.coveredTurnId,
                  indexAtCommit: idx,
                  rewoundBeforeCommit: rewoundTurnIds.has(cursor.coveredTurnId),
                });
                return changed;
              }),
              `cursor:set:${cursor.coveredTurnId}`,
            );
          overlayStore.clearCodexArtifactCursor = (id) =>
            scheduler.schedule(
              Promise.resolve().then(() => {
                if (id !== threadId || storedCursor === undefined) return false;
                storedCursor = undefined;
                return true;
              }),
              "cursor:clear",
            );

          const codexClient = new MockBackendClient({
            initializeResult: { methods: ["turn/start", "thread/read", "thread/turns/list", "thread/revert"] },
          });

          vi.spyOn(codexClient, "readThread").mockImplementation(async () => {
            const snapshot = providerTurns.map((turn) => ({ ...turn }));
            return await scheduler.schedule(
              Promise.resolve(buildReplayForTurns(snapshot, false)),
              `rpc:readThread:${snapshot.length}`,
            );
          });

          const readThreadCompletionDelta = async (
            req: CodexCompletionRecoveryRequest,
          ): Promise<CodexCompletionRecoveryResult> => {
            const snapshot = providerTurns.map((turn) => ({ ...turn }));
            return await scheduler.schedule(
              Promise.resolve().then(() => {
                const cursorIndex = req.coveredTurnId !== undefined
                  ? snapshot.findIndex((turn) => turn.id === req.coveredTurnId)
                  : -1;
                const matchedCursor = cursorIndex >= 0;
                const uncovered = matchedCursor ? snapshot.slice(cursorIndex + 1) : snapshot;
                const alreadyCoveredTurnIds: string[] = [];
                const extra: SimTurn[] = [];
                if (
                  matchedCursor
                  && req.recoverTurnId === req.coveredTurnId
                  && snapshot[cursorIndex]
                ) {
                  extra.push(snapshot[cursorIndex]!);
                  alreadyCoveredTurnIds.push(req.recoverTurnId);
                }
                const selected = [...extra, ...uncovered];
                const replay = buildReplayForTurns(selected, matchedCursor);
                const scannedTurns: CodexCompletionRecoveryScannedTurn[] = uncovered.map((turn) => ({
                  id: turn.id,
                  status: turn.status,
                  hasEnteredReview: turn.kind === "review",
                  hasExitedReview: turn.kind === "review" && !turn.openReview,
                }));
                return {
                  replay,
                  coverage: {
                    complete: true,
                    matchedCursor,
                    scannedTurns,
                    alreadyCoveredTurnIds,
                  },
                  metrics: {
                    headerTurnsRead: matchedCursor ? uncovered.length + 1 : snapshot.length,
                    hydratedTurns: selected.length,
                    projectedTurns: selected.length,
                    usedInlineFallback: false,
                    usedDeferredCommandOutput: true,
                  },
                };
              }),
              `rpc:readDelta:${req.recoverTurnId}`,
            );
          };
          (codexClient as unknown as {
            readThreadCompletionDelta: typeof readThreadCompletionDelta;
          }).readThreadCompletionDelta = readThreadCompletionDelta;

          let lastStartedTurnId = "";
          vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
            const turnId = lastStartedTurnId || `turn-fallback-${++turnSeq}`;
            await scheduler.schedule(Promise.resolve(), `rpc:startTurn:${turnId}`);
            return { threadId: params.threadId, turnId };
          });

          const registry = createDesktopBackendRegistry({
            codexClient,
            overlayStore,
            threadTitleGenerationService: null,
          });
          const modules = registryModules(registry);
          vi.spyOn(modules.threadDirectoryService, "repairCodexThreadDirectoryRelationship")
            .mockResolvedValue(undefined);
          vi.spyOn(modules.subAgentMonitorService, "restoreCodexNativeSubAgentsFromReplay")
            .mockImplementation(async (_tid, replay) => {
              await scheduler.schedule(
                Promise.resolve().then(() => {
                  for (const entry of replay.entries) {
                    if (entry.type !== "activity") continue;
                    for (const detail of entry.details) {
                      if (detail.command?.subAgent?.origin !== "codex-native") continue;
                      for (const agent of detail.command.subAgent.agents) {
                        restoredWorkerIds.add(agent.threadId);
                      }
                    }
                  }
                }),
                "repair:workers",
              );
            });

          registry.setPwrAgentThreadTodoHandler({
            add: vi.fn(),
            update: vi.fn(),
            list: vi.fn(),
            resolve: vi.fn(),
            importReviews: (_target, entries) => {
              const failed: string[] = [];
              for (const entry of entries) {
                if (entry.displayText !== undefined && !entry.output) continue;
                if (failOnceReviewIds.delete(entry.id)) {
                  failed.push(entry.id);
                  continue;
                }
                importedReviewIds.add(entry.id);
              }
              return failed;
            },
          });

          const inFlight: Promise<unknown>[] = [];
          const track = (promise: Promise<unknown>) => {
            const wrapped = promise.catch(() => undefined);
            inFlight.push(wrapped);
          };

          const appendSimTurn = (kind: SimTurnKind, failReviewImportOnce: boolean): SimTurn => {
            const id = `t-${++turnSeq}`;
            validProviderTurnIds.add(id);
            const turn: SimTurn = {
              id,
              kind,
              status: kind === "in_progress" ? "in_progress" : "completed",
              text: `Reply ${id}`,
              ...(kind === "review" ? { reviewId: `rev-${id}`, openReview: true } : {}),
              ...(kind === "worker" ? { workerId: `worker-${id}` } : {}),
            };
            if (turn.kind === "review") {
              // Alternate open vs closed reviews cleanly; fail-once exercises retry.
              turn.openReview = failReviewImportOnce && turnSeq % 2 === 1;
              if (!turn.openReview && failReviewImportOnce && turn.reviewId) {
                failOnceReviewIds.add(turn.reviewId);
              }
            }
            providerTurns.push(turn);
            return turn;
          };

          try {
            // Seed an initial settled turn so every sequence can exercise recovery.
            appendSimTurn("ordinary", false);

            for (const op of ops) {
              if (op.kind === "advanceClock") {
                clock.advance(op.deltaMs);
              } else if (op.kind === "appendTurn") {
                appendSimTurn(op.turnKind, op.failReviewImportOnce);
              } else if (op.kind === "closeOpenReviews") {
                let closedInProgress = false;
                for (const turn of providerTurns) {
                  if (turn.openReview) turn.openReview = false;
                  if (turn.status === "in_progress") {
                    turn.status = "completed";
                    closedInProgress = true;
                  }
                }
                if (closedInProgress) {
                  track(codexClient.emit({
                    method: "thread/status/changed",
                    params: { threadId, status: { type: "idle" } },
                  }));
                }
              } else if (op.kind === "foregroundRead") {
                track(registry.readThread({ backend: "codex", threadId }));
              } else if (op.kind === "startAcceptedTurn") {
                const target = appendSimTurn("ordinary", false);
                lastStartedTurnId = target.id;
                track(registry.startTurn({
                  backend: "codex",
                  threadId,
                  input: [{ type: "text", text: `Drive ${target.id}` }],
                }));
              } else if (op.kind === "rewindToPrefix" && providerTurns.length > 1) {
                const keepCount = Math.max(1, Math.floor(providerTurns.length / 2));
                const removed = providerTurns.splice(keepCount);
                for (const turn of removed) rewoundTurnIds.add(turn.id);
                rewindGeneration += 1;
                track(codexClient.emit({
                  method: "thread/rewound",
                  params: { threadId, updatedAt: clock.now() },
                }));
              }
              if (scheduler.count() > 0) {
                await scheduler.waitOne();
              }
            }

            // Drain all scheduled async work + macrotask completion callbacks
            // without awaiting inFlight directly before stepping scheduler.
            let settledCount = 0;
            for (const promise of inFlight) {
              void promise.finally(() => {
                settledCount += 1;
              });
            }

            await drainSchedulerUntil(
              scheduler,
              () => settledCount === inFlight.length && scheduler.count() === 0,
              600,
            );
            // Allow any setTimeout(..., 0) completion-recovery callback scheduled
            // by startTurn to enqueue and drain completely.
            for (let pass = 0; pass < 4; pass += 1) {
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
              await drainSchedulerUntil(scheduler, () => scheduler.count() === 0, 400);
            }

            // Before running finalTurn, verify that rewinds and serialized
            // cursor mutations never left a rewound turn resurrected in
            // storedCursor.
            if (storedCursor !== undefined) {
              expect(rewoundTurnIds.has(storedCursor.coveredTurnId)).toBe(false);
              expect(providerTurns.some((turn) => turn.id === storedCursor!.coveredTurnId)).toBe(true);
            }

            // Close any remaining open/in-progress turns, reconcile thread
            // status to idle, and run one final settled accepted turn so we
            // verify complete catch-up after arbitrary races and rewinds.
            for (const turn of providerTurns) {
              turn.openReview = false;
              turn.status = "completed";
            }
            const idleNotify = codexClient.emit({
              method: "thread/status/changed",
              params: { threadId, status: { type: "idle" } },
            });
            let idleDone = false;
            void idleNotify.finally(() => {
              idleDone = true;
            });
            await drainSchedulerUntil(scheduler, () => idleDone && scheduler.count() === 0, 400);

            const finalTurn = appendSimTurn("ordinary", false);
            lastStartedTurnId = finalTurn.id;
            let finalDone = false;
            let finalError: unknown;
            const finalStart = registry.startTurn({
              backend: "codex",
              threadId,
              input: [{ type: "text", text: `Final ${finalTurn.id}` }],
            }).catch((err: unknown) => {
              finalError = err;
            }).finally(() => {
              finalDone = true;
            });
            void finalStart;
            await drainSchedulerUntil(scheduler, () => finalDone && scheduler.count() === 0, 600);
            expect(finalError).toBeUndefined();
            for (let pass = 0; pass < 4; pass += 1) {
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
              await drainSchedulerUntil(scheduler, () => scheduler.count() === 0, 400);
            }

            // Invariant 1: Every persisted cursor was a real provider turn ID
            // (never synthetic managed-review-overlay-only / managed-synthetic-turn-id),
            // never committed a rewound turn, and never regressed within the
            // same rewind generation.
            for (let i = 0; i < cursorHistory.length; i += 1) {
              const entry = cursorHistory[i]!;
              expect(validProviderTurnIds.has(entry.coveredTurnId)).toBe(true);
              expect(entry.coveredTurnId).not.toBe("managed-synthetic-turn-id");
              expect(entry.rewoundBeforeCommit).toBe(false);
              expect(entry.indexAtCommit).toBeGreaterThanOrEqual(0);
              if (i > 0 && cursorHistory[i - 1]!.rewindGeneration === entry.rewindGeneration) {
                const prevIdx = cursorHistory[i - 1]!.indexAtCommit;
                expect(entry.indexAtCommit).toBeGreaterThanOrEqual(prevIdx);
              }
            }

            // Invariant 2: Final persisted cursor is valid, not a rewound turn,
            // and every surviving review/worker at or before it was recovered.
            expect(storedCursor).toBeDefined();
            const finalCursorId = storedCursor!.coveredTurnId;
            expect(rewoundTurnIds.has(finalCursorId)).toBe(false);
            const finalCursorIndex = providerTurns.findIndex((turn) => turn.id === finalCursorId);
            expect(finalCursorIndex).toBeGreaterThanOrEqual(0);
            for (let idx = 0; idx <= finalCursorIndex; idx += 1) {
              const turn = providerTurns[idx]!;
              if (turn.kind === "review" && turn.reviewId) {
                expect(importedReviewIds.has(turn.reviewId)).toBe(true);
              }
              if (turn.kind === "worker" && turn.workerId) {
                expect(restoredWorkerIds.has(turn.workerId)).toBe(true);
              }
            }
          } finally {
            await registry.close();
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(4) },
    );
  });

  it("never persists a managed-review overlay synthetic turn ID or regresses a durable cursor on foreground readThread", async () => {
    const threadId = "dst-managed-review-isolation";
    let storedCursor: CodexArtifactRecoveryCursor | undefined = {
      v: 1,
      coveredTurnId: "t-2",
      coveredAt: 1_700_000_000_000,
    };
    const setCalls: string[] = [];

    const overlayStore = createOverlayStoreMock({
      executionMode: "default",
      overlays: {
        [`codex:${threadId}`]: {
          backend: "codex",
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
          managedReviewEntries: [{
            type: "review",
            id: "managed-rev-1",
            review: "Overlay managed review",
            createdAt: 1_700_000_000_100,
            turn: { id: "managed-turn-synthetic", status: "completed" },
          }],
        },
      },
    });
    overlayStore.readCodexArtifactCursor = async () => storedCursor;
    overlayStore.setCodexArtifactCursor = async (_id, cursor) => {
      setCalls.push(cursor.coveredTurnId);
      storedCursor = cursor;
      return true;
    };

    const turns: SimTurn[] = [
      { id: "t-1", kind: "ordinary", status: "completed", text: "One" },
      { id: "t-2", kind: "review", status: "completed", text: "Two", reviewId: "rev-2", openReview: false },
    ];
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/read"] },
      replay: buildReplayForTurns(turns, false),
    });

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      threadTitleGenerationService: null,
    });
    // Simulate transient review import failure on t-2 (already covered in SQLite).
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(),
      update: vi.fn(),
      list: vi.fn(),
      resolve: vi.fn(),
      importReviews: () => ["rev-2"],
    });

    try {
      await registry.readThread({ backend: "codex", threadId });
      // Must NOT regress t-2 -> t-1, and must NEVER write managed-turn-synthetic.
      expect(storedCursor?.coveredTurnId).toBe("t-2");
      expect(setCalls).toEqual([]);

      // Now add settled t-3 with passing import: cursor advances to t-3, still ignoring managed-turn-synthetic.
      turns.push({ id: "t-3", kind: "ordinary", status: "completed", text: "Three" });
      vi.spyOn(codexClient, "readThread").mockResolvedValue(buildReplayForTurns(turns, false));
      registry.setPwrAgentThreadTodoHandler({
        add: vi.fn(),
        update: vi.fn(),
        list: vi.fn(),
        resolve: vi.fn(),
        importReviews: () => [],
      });
      await registry.readThread({ backend: "codex", threadId });
      expect(storedCursor?.coveredTurnId).toBe("t-3");
      expect(setCalls).toEqual(["t-3"]);
    } finally {
      await registry.close();
    }
  });

  it("evicts cursor cache on transient write failure, serializes set/clear across rewind, and avoids stale load or active/entryless readThreadData regressions", async () => {
    const threadId = "dst-cursor-edge-guards";
    let storedCursor: CodexArtifactRecoveryCursor | undefined = {
      v: 1,
      coveredTurnId: "t-entryless",
      coveredAt: 1_700_000_000_000,
    };
    const storeLog: string[] = [];
    let failNextSet = false;
    let holdFirstRead = true;
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();

    const overlayStore = createOverlayStoreMock({ executionMode: "default" });
    overlayStore.readCodexArtifactCursor = async () => {
      if (holdFirstRead) {
        holdFirstRead = false;
        readStarted.resolve();
        await releaseRead.promise;
      }
      return storedCursor;
    };
    overlayStore.setCodexArtifactCursor = async (_id, cursor) => {
      if (failNextSet) {
        failNextSet = false;
        storeLog.push(`set-fail:${cursor.coveredTurnId}`);
        throw new Error("SQLITE_BUSY");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      storedCursor = cursor;
      storeLog.push(`set:${cursor.coveredTurnId}`);
      return true;
    };
    overlayStore.clearCodexArtifactCursor = async () => {
      storedCursor = undefined;
      storeLog.push("clear");
      return true;
    };

    const turns: SimTurn[] = [
      { id: "t-1", kind: "ordinary", status: "completed", text: "One" },
      { id: "t-2", kind: "ordinary", status: "completed", text: "Two" },
    ];
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read", "thread/turns/list"] },
      replay: buildReplayForTurns(turns, false),
    });

    const deltaSeenCoveredTurnIds: Array<string | undefined> = [];
    (codexClient as unknown as {
      readThreadCompletionDelta: (req: CodexCompletionRecoveryRequest) => Promise<CodexCompletionRecoveryResult>;
    }).readThreadCompletionDelta = async (req) => {
      deltaSeenCoveredTurnIds.push(req.coveredTurnId);
      const cursorIndex = req.coveredTurnId !== undefined
        ? turns.findIndex((turn) => turn.id === req.coveredTurnId)
        : -1;
      const matchedCursor = cursorIndex >= 0;
      const uncovered = matchedCursor ? turns.slice(cursorIndex + 1) : turns;
      return {
        replay: buildReplayForTurns(uncovered, matchedCursor),
        coverage: {
          complete: true,
          matchedCursor,
          scannedTurns: uncovered.map((turn) => ({
            id: turn.id,
            status: turn.status,
            hasEnteredReview: false,
            hasExitedReview: false,
          })),
          alreadyCoveredTurnIds: [],
        },
        metrics: {
          headerTurnsRead: uncovered.length,
          hydratedTurns: uncovered.length,
          projectedTurns: uncovered.length,
          usedInlineFallback: false,
          usedDeferredCommandOutput: true,
        },
      };
    };

    let nextStartTurnId = "t-2";
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => ({
      threadId: params.threadId,
      turnId: nextStartTurnId,
    }));

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      threadTitleGenerationService: null,
    });

    try {
      // 1. Concurrent rewind invalidation during loadCodexArtifactCursor must
      //    NOT hand the stale pre-rewind cursor ("t-entryless") to delta read.
      nextStartTurnId = "t-2";
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "Stale load race" }] });
      await readStarted.promise;
      await codexClient.emit({
        method: "thread/rewound",
        params: { threadId, updatedAt: Date.now() },
      });
      releaseRead.resolve();
      await vi.waitFor(() => expect(deltaSeenCoveredTurnIds.length).toBe(1));
      expect(deltaSeenCoveredTurnIds[0]).toBeUndefined();
      await vi.waitFor(() => expect(storedCursor?.coveredTurnId).toBe("t-2"));

      // 2. Entryless previousCoveredTurnId must NOT be regressed by readThreadData.
      storedCursor = { v: 1, coveredTurnId: "t-entryless", coveredAt: 1_700_000_000_000 };
      const entrylessThreadId = "dst-entryless-thread";
      await registry.readThread({ backend: "codex", threadId: entrylessThreadId });
      expect(storedCursor.coveredTurnId).toBe("t-entryless");

      // 3. Active thread readThreadData must NOT advance cursor (could hide an
      //    entryless in_progress turn).
      const activeThreadId = "dst-active-thread";
      const activeTurns: SimTurn[] = [
        { id: "a-1", kind: "ordinary", status: "completed", text: "Done" },
      ];
      const activeReplay = { ...buildReplayForTurns(activeTurns, false), threadStatus: "active" as const };
      storedCursor = undefined;
      vi.spyOn(codexClient, "readThread").mockResolvedValueOnce(activeReplay);
      await registry.readThread({ backend: "codex", threadId: activeThreadId });
      expect(storedCursor).toBeUndefined();

      // 4. Transient setCodexArtifactCursor failure must evict cache so a
      //    subsequent recovery retries and persists cleanly.
      const retryThreadId = "dst-write-retry-thread";
      storedCursor = undefined;
      failNextSet = true;
      nextStartTurnId = "t-2";
      await registry.startTurn({ backend: "codex", threadId: retryThreadId, input: [{ type: "text", text: "Attempt 1" }] });
      await vi.waitFor(() => expect(storeLog).toContain("set-fail:t-2"));
      expect(storedCursor).toBeUndefined();

      await registry.startTurn({ backend: "codex", threadId: retryThreadId, input: [{ type: "text", text: "Attempt 2" }] });
      await vi.waitFor(() => expect(storedCursor?.coveredTurnId).toBe("t-2"));

      // 5. Serialized set -> clear: start a slow set for t-3, immediately
      //    deliver thread/rewound -> clear MUST finish after set and win!
      turns.push({ id: "t-3", kind: "ordinary", status: "completed", text: "Three" });
      nextStartTurnId = "t-3";
      await registry.startTurn({ backend: "codex", threadId: retryThreadId, input: [{ type: "text", text: "Attempt 3" }] });
      await vi.waitFor(() => expect(deltaSeenCoveredTurnIds.at(-1)).toBe("t-2"));
      await codexClient.emit({
        method: "thread/rewound",
        params: { threadId: retryThreadId, updatedAt: Date.now() },
      });
      await vi.waitFor(() => expect(storeLog.at(-1)).toBe("clear"));
      expect(storedCursor).toBeUndefined();
    } finally {
      await registry.close();
    }
  });
});
