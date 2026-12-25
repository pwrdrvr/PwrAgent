import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationInstanceId } from "@pwragent/shared/contracts/federation";
import type { ThreadEvent, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type {
  ThreadHydrationState,
  ThreadLiveLifecycleVersion,
} from "../../renderer/src/lib/thread-session-transitions";
import {
  evaluateHydrationThinkingSettlement,
  hydrationLifecycleChanged,
  isCurrentHydration,
  transitionHydratedActiveTurn,
  transitionThreadHydration,
} from "../../renderer/src/lib/thread-session-transitions";
import { inferNativeThreadStatus } from "../federation/pwf3-desktop-engine";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import { NativeEventSubscriptionManager } from "../federation/pwf3-desktop-remote-services";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
  SimulatedEnvelopeQueue,
} from "./helpers/dst-kit";

const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

function oracleIsCompletedTurn(turn: AppServerThreadTurnMetadata | undefined): boolean {
  return Boolean(
    turn
    && (
      (turn.status !== undefined && TERMINAL_STATUSES.has(turn.status))
      || typeof turn.completedAt === "number"
      || typeof turn.durationMs === "number"
    ),
  );
}

/**
 * Independent reference oracle for `inferNativeThreadStatus`:
 * 1. Find the trailing turn ID (ignoring trailing turnless overlays).
 * 2. Inspect all entries belonging to that turn:
 *    - If any entry carries terminal metadata (`completed`/`failed`/`cancelled`/
 *      `interrupted`, `completedAt`, or `durationMs`):
 *      - Unless that trailing turn is a child turn whose `rootTurnId` is still
 *        in progress on the same page, the thread is `"idle"`.
 *      - If its `rootTurnId` is still in progress (and not terminal), the
 *        thread is `"active"`.
 *    - Else if any entry carries `status === "in_progress"`, the thread is `"active"`.
 *    - Else `undefined`.
 */
function oracleInferNativeThreadStatus(
  entries: readonly AppServerThreadEntry[],
  hasPreviousPage = false,
): "active" | "idle" | undefined {
  const trailingEntry = [...entries].reverse().find((entry) => entry.turn !== undefined);
  if (!trailingEntry?.turn) return undefined;
  const trailingTurnId = trailingEntry.turn.id;
  const trailingEntries = entries.filter((entry) => entry.turn?.id === trailingTurnId);
  const trailingCompleted = trailingEntries.some((entry) => oracleIsCompletedTurn(entry.turn));
  const rootTurnId = trailingEntries.find((entry) => typeof entry.turn?.rootTurnId === "string")?.turn?.rootTurnId;
  if (rootTurnId && rootTurnId !== trailingTurnId) {
    const rootEntries = entries.filter((entry) => entry.turn?.id === rootTurnId);
    const rootCompleted = rootEntries.some((entry) => oracleIsCompletedTurn(entry.turn));
    const rootInProgress = rootEntries.some((entry) => entry.turn?.status === "in_progress");
    if (rootInProgress && !rootCompleted) return "active";
    if (trailingCompleted && rootEntries.length === 0 && hasPreviousPage) return undefined;
  }
  if (trailingCompleted) return "idle";
  const trailingInProgress = trailingEntries.some((entry) => entry.turn?.status === "in_progress");
  return trailingInProgress ? "active" : undefined;
}

function entriesHaveTurnInProgress(
  entries: readonly AppServerThreadEntry[],
  turnId: string | undefined,
): boolean {
  if (!turnId) return false;
  const turnEntries = entries.filter((entry) => entry.turn?.id === turnId);
  if (turnEntries.some((entry) => oracleIsCompletedTurn(entry.turn))) return false;
  return turnEntries.some((entry) => entry.turn?.status === "in_progress");
}

function entriesHaveTrailingInProgressTurn(entries: readonly AppServerThreadEntry[]): boolean {
  const trailingEntry = [...entries].reverse().find((entry) => entry.turn !== undefined);
  return entriesHaveTurnInProgress(entries, trailingEntry?.turn?.id);
}

describe("inferNativeThreadStatus oracle MBT and scaling", () => {
  it("treats completedAt or durationMs without explicit status as idle", () => {
    const withCompletedAt: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "m1",
        role: "assistant",
        text: "Done",
        turn: { id: "turn-1", completedAt: 5_000 },
      },
    ];
    const withDurationMs: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "m2",
        role: "assistant",
        text: "Done",
        turn: { id: "turn-2", durationMs: 1_200 },
      },
    ];
    expect(inferNativeThreadStatus(withCompletedAt)).toBe("idle");
    expect(inferNativeThreadStatus(withDurationMs)).toBe("idle");
  });

  it("stays active when a child turn completed while its rootTurnId parent is still in_progress", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "u-outer",
        role: "user",
        text: "Run review",
        turn: { id: "turn-outer", status: "in_progress", startedAt: 1_000 },
      },
      {
        type: "message",
        id: "a-child",
        role: "assistant",
        text: "Sub-step done",
        turn: { id: "turn-child", rootTurnId: "turn-outer", status: "completed", completedAt: 2_000 },
      },
    ];
    expect(inferNativeThreadStatus(entries)).toBe("active");
  });

  it("returns undefined instead of false idle when a completed child turn's rootTurnId is paged off", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "a-child",
        role: "assistant",
        text: "Sub-step done",
        turn: { id: "turn-child", rootTurnId: "turn-outer", status: "completed", completedAt: 2_000 },
      },
    ];
    expect(inferNativeThreadStatus(entries, true)).toBeUndefined();
    expect(inferNativeThreadStatus(entries, false)).toBe("idle");
  });

  it("stays active when a statusless trailing child turn references an in_progress rootTurnId on the page", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "u-outer",
        role: "user",
        text: "Run review",
        turn: { id: "turn-outer", status: "in_progress", startedAt: 1_000 },
      },
      {
        type: "message",
        id: "a-child",
        role: "assistant",
        text: "Sub-step note",
        turn: { id: "turn-child", rootTurnId: "turn-outer" },
      },
    ];
    expect(inferNativeThreadStatus(entries, true)).toBe("active");
  });

  it("matches the reference oracle across arbitrary turn, rootTurnId, pagination, metadata, and overlay combinations", () => {
    const statusArb = fc.constantFrom(
      undefined,
      "in_progress" as const,
      "completed" as const,
      "failed" as const,
      "cancelled" as const,
      "interrupted" as const,
    );
    const entrySpecArb = fc.record({
      turnId: fc.constantFrom(undefined, "turn-0", "turn-1", "turn-2"),
      rootTurnId: fc.constantFrom(undefined, "turn-0", "turn-1"),
      status: statusArb,
      hasCompletedAt: fc.boolean(),
      hasDurationMs: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(entrySpecArb, { minLength: 0, maxLength: 16, size: "max" }),
        fc.boolean(),
        (specs, hasPreviousPage) => {
          const entries: AppServerThreadEntry[] = specs.map((spec, index) => ({
            type: "message",
            id: `entry-${index}`,
            role: index % 2 === 0 ? "user" : "assistant",
            text: `text-${index}`,
            ...(spec.turnId
              ? {
                  turn: {
                    id: spec.turnId,
                    ...(spec.rootTurnId && spec.rootTurnId !== spec.turnId ? { rootTurnId: spec.rootTurnId } : {}),
                    ...(spec.status ? { status: spec.status } : {}),
                    ...(spec.hasCompletedAt ? { completedAt: 10_000 + index } : {}),
                    ...(spec.hasDurationMs ? { durationMs: 500 + index } : {}),
                  },
                }
              : {}),
          }));
          expect(inferNativeThreadStatus(entries, hasPreviousPage)).toBe(
            oracleInferNativeThreadStatus(entries, hasPreviousPage),
          );
        },
      ),
      { numRuns: dstRunCount(80) },
    );
  });

  it("scans each entry at most once across n, 2n, and 4n history sizes", () => {
    const visitsBySize: number[] = [];
    for (const size of [500, 1_000, 2_000]) {
      let visits = 0;
      const entries: AppServerThreadEntry[] = Array.from({ length: size }, (_, index) => {
        const raw: AppServerThreadEntry = {
          type: "message",
          id: `e-${index}`,
          role: index % 2 === 0 ? "user" : "assistant",
          text: `msg-${index}`,
          // Place an earlier entry of the trailing turn at index 0 so the scan
          // must inspect the page, while remaining strictly single-pass.
          turn: index === 0 || index === size - 1
            ? { id: "turn-trailing", status: "in_progress" }
            : { id: `turn-${index}`, status: "completed", completedAt: index + 1 },
        };
        return new Proxy(raw, {
          get(target, property, receiver) {
            if (property === "turn") visits += 1;
            return Reflect.get(target, property, receiver);
          },
        });
      });
      expect(inferNativeThreadStatus(entries)).toBe("active");
      expect(visits).toBeLessThanOrEqual(size);
      visitsBySize.push(visits);
    }
    // Linear growth: 2n <= 2.1 * n and 4n <= 4.1 * n.
    expect(visitsBySize[1]!).toBeLessThanOrEqual(visitsBySize[0]! * 2.1);
    expect(visitsBySize[2]!).toBeLessThanOrEqual(visitsBySize[0]! * 4.1);
  });
});

describe("PWF3 publisher -> NativeEventSubscriptionManager -> hydration DST", () => {
  type DstOp =
    | { kind: "ownerStartTurn"; lagHistory: boolean }
    | { kind: "ownerDelta"; text: string }
    | { kind: "ownerToolCompleted" }
    | { kind: "ownerFinishTurn"; outcome: "completed" | "failed" | "cancelled" }
    | { kind: "catchUpHistory" }
    | { kind: "deliverOne"; pick: number }
    | { kind: "duplicateOne"; pick: number }
    | { kind: "dropOne"; pick: number }
    | { kind: "startRead" }
    | { kind: "clockAdvance"; deltaMs: number }
    | { kind: "clockJumpBack"; deltaMs: number };

  const opArb: fc.Arbitrary<DstOp> = fc.oneof(
    fc.record({ kind: fc.constant("ownerStartTurn" as const), lagHistory: fc.boolean() }),
    fc.record({ kind: fc.constant("ownerDelta" as const), text: fc.constantFrom("Hi ", "there.", " Done.") }),
    fc.constant({ kind: "ownerToolCompleted" as const }),
    fc.record({
      kind: fc.constant("ownerFinishTurn" as const),
      outcome: fc.constantFrom("completed" as const, "failed" as const, "cancelled" as const),
    }),
    fc.constant({ kind: "catchUpHistory" as const }),
    fc.record({ kind: fc.constant("deliverOne" as const), pick: fc.integer({ min: 0, max: 7 }) }),
    fc.record({ kind: fc.constant("duplicateOne" as const), pick: fc.integer({ min: 0, max: 7 }) }),
    fc.record({ kind: fc.constant("dropOne" as const), pick: fc.integer({ min: 0, max: 7 }) }),
    fc.constant({ kind: "startRead" as const }),
    fc.record({ kind: fc.constant("clockAdvance" as const), deltaMs: fc.integer({ min: 100, max: 2_500 }) }),
    fc.record({ kind: fc.constant("clockJumpBack" as const), deltaMs: fc.integer({ min: 500, max: 60_000 }) }),
  );

  async function runPwf3LifecycleDst(scheduler: fc.Scheduler, ops: readonly DstOp[]): Promise<void> {
    const clock = createSimulatedClock(1_700_000_000_000);
    const peerId = "owner-m4" as FederationInstanceId;
    const threadKey: ThreadKey = { backend: "claude", threadId: "t-pwf3-dst" };
    type WireMsg =
      | { kind: "turn"; epoch: bigint; event: ThreadEvent }
      | { kind: "reset"; epoch: bigint };
    const wire = new SimulatedEnvelopeQueue<WireMsg>();
    let viewerEpoch = 0n;
    let registeredSource: import("@pwragent/federation/pwf3-transport/replay-log").ReplayLog<ThreadEvent, null> | undefined;
    let ownerListener: ((event: AgentEvent) => void) | undefined;

    const publisher = createDesktopEventPublisher({
      owner: peerId,
      authorized: () => true,
      registry: {
        onEvent(listener) {
          ownerListener = listener;
          return () => {
            if (ownerListener === listener) ownerListener = undefined;
          };
        },
      },
      server: {
        register(_viewer, _target, source) {
          registeredSource = source as unknown as typeof registeredSource;
          return () => {
            registeredSource = undefined;
          };
        },
      },
    });

    // Owner truth & possibly lagging persisted history.
    let turnSeq = 0;
    let ownerActiveTurnId: string | undefined;
    const ownerTruthEntries: AppServerThreadEntry[] = [];
    let ownerPersistedEntries: AppServerThreadEntry[] = [];
    let ownerHistoryLags = false;
    const ownerTurnTexts = new Map<string, string>();

    const syncHistory = () => {
      if (!ownerHistoryLags) {
        ownerPersistedEntries = ownerTruthEntries.map((entry) => ({
          ...entry,
          ...(entry.turn ? { turn: { ...entry.turn } } : {}),
        }));
      }
    };

    // Viewer state modeled using the real transition functions + NativeEventSubscriptionManager.
    let hydration: ThreadHydrationState = { phase: "idle", requestVersion: 0 };
    let lifecycle: ThreadLiveLifecycleVersion = { revision: 0, turnRevision: 0 };
    let activeTurnId: string | undefined;
    let activeTurnStartedAt: number | undefined;
    let confirmedActiveTurnId: string | undefined;
    let backendReportedActive: boolean | undefined;
    let expectOwnUpdate = false;
    let lastTouchedAt = clock.now();
    let streamRecoveryVersion = 0;
    let hydratedStreamRecoveryVersion = 0;
    let viewerEntries: AppServerThreadEntry[] = [];
    const consumedTurnIds = new Set<string>();
    let droppedAny = false;
    let inFlightReads = 0;
    let unsubPublisher: (() => void) | undefined;
    let onTurnCb: ((turn: ThreadEvent) => void) | undefined;
    let onInstallCb: (() => void) | undefined;

    const triggerRead = () => {
      const next = transitionThreadHydration(hydration, { type: "begin", lifecycle: { ...lifecycle } });
      hydration = next;
      if (next.phase !== "loading") return;
      const attempt = next.attempt;
      const capturedRecoveryVersion = streamRecoveryVersion;
      const snapshot = ownerPersistedEntries.map((entry) => ({
        ...entry,
        ...(entry.turn ? { turn: { ...entry.turn } } : {}),
      }));
      inFlightReads += 1;
      void scheduler.schedule(Promise.resolve()).then(() => {
        inFlightReads -= 1;
        if (!isCurrentHydration(hydration, attempt)) return;
        const threadStatus = inferNativeThreadStatus(snapshot);
        const lifecycleChangedDuringRead = hydrationLifecycleChanged(
          attempt,
          lifecycle,
          threadStatus === "active",
          backendReportedActive,
        );
        const recoveringStream = hydratedStreamRecoveryVersion !== capturedRecoveryVersion;
        const effectiveStatus = lifecycleChangedDuringRead ? undefined : threadStatus;
        const responseHasActiveTurnCompleted = Boolean(
          activeTurnId
          && snapshot.some((entry) => entry.turn?.id === activeTurnId && oracleIsCompletedTurn(entry.turn)),
        );
        const settlement = evaluateHydrationThinkingSettlement({
          lifecycleChangedDuringRead,
          recoveringStream,
          isRemoteThread: true,
          responseThreadStatus: effectiveStatus,
          activeTurnId,
          confirmedActiveTurnId,
          backendReportedActive,
          expectOwnUpdate,
          hasOptimisticActiveTurn: false,
          lastTouchedAt,
          now: clock.now(),
          ownUpdateIdleGraceMs: 1_500,
          hasThinkingReasons: Boolean(activeTurnId || backendReportedActive),
          pendingReviewSubmissions: false,
          hydratedPendingInteraction: false,
          workflowApproval: false,
          responseHasActiveTurnCompleted,
          responseHasActiveTurnInProgress: entriesHaveTurnInProgress(snapshot, activeTurnId),
          retainedResponseHasActiveTurnInProgress: entriesHaveTurnInProgress(
            viewerEntries.length > 0 ? viewerEntries : snapshot,
            activeTurnId,
          ),
          hasTrailingInProgressTurn: entriesHaveTrailingInProgressTurn(snapshot),
          hasInProgressReviewTurn: false,
          rawResponseHasActiveTurnCompleted: responseHasActiveTurnCompleted,
        });
        const adoptTurn = !settlement.shouldClearStaleThinking && effectiveStatus === "active"
          ? [...snapshot].reverse().find((entry) => entry.turn?.status === "in_progress")?.turn
          : undefined;
        const nextState = transitionHydratedActiveTurn(
          { activeTurnId, activeTurnStartedAt, backendReportedActive, confirmedActiveTurnId },
          {
            clear: settlement.shouldClearStaleThinking,
            adoptTurn,
            backendReportedActive: settlement.backendReportedActive,
          },
        );
        activeTurnId = nextState.activeTurnId;
        activeTurnStartedAt = nextState.activeTurnStartedAt;
        backendReportedActive = nextState.backendReportedActive;
        confirmedActiveTurnId = nextState.confirmedActiveTurnId;
        expectOwnUpdate = false;
        hydratedStreamRecoveryVersion = capturedRecoveryVersion;
        viewerEntries = snapshot;
        hydration = transitionThreadHydration(hydration, { type: "settle", attempt });
      });
    };

    const manager = new NativeEventSubscriptionManager({
      onStreamReady: () => undefined,
      onStreamCleared: () => undefined,
      onEvent: (event) => {
        const method = event.notification.method;
        if (method === "turn/started") {
          const turnId = (event.notification.params as { turnId?: string }).turnId;
          if (turnId && consumedTurnIds.has(turnId)) return;
          lifecycle = { revision: lifecycle.revision + 1, turnRevision: lifecycle.turnRevision + 1 };
          activeTurnId = turnId;
          activeTurnStartedAt = clock.now();
          confirmedActiveTurnId = turnId;
          backendReportedActive = true;
          expectOwnUpdate = true;
          lastTouchedAt = clock.now();
        } else if (method === "turn/completed") {
          const turnId = (event.notification.params as { turnId?: string }).turnId;
          if (turnId) consumedTurnIds.add(turnId);
          lifecycle = { revision: lifecycle.revision + 1, turnRevision: lifecycle.turnRevision + 1 };
          activeTurnId = undefined;
          activeTurnStartedAt = undefined;
          confirmedActiveTurnId = undefined;
          backendReportedActive = false;
          expectOwnUpdate = false;
          lastTouchedAt = clock.now();
        } else if (method === "federation/eventStream/changed") {
          streamRecoveryVersion += 1;
          triggerRead();
        }
      },
    });

    const controller = new AbortController();
    const reg = publisher.thread("viewer-m5", threadKey, controller.signal);
    const followFromCurrent = () => {
      if (!registeredSource) return;
      const followAbort = new AbortController();
      unsubPublisher = () => followAbort.abort();
      registeredSource.follow(
        registeredSource.current,
        followAbort.signal,
        () => undefined,
        (update) => {
          wire.enqueue({ kind: "turn", epoch: update.epoch, event: update.event });
        },
        (current) => {
          wire.enqueue({ kind: "reset", epoch: current.epoch });
          followAbort.abort();
          if (!controller.signal.aborted) followFromCurrent();
        },
      );
    };
    followFromCurrent();

    manager.sync(
      peerId,
      {
        subscribeThread(_thread, changed, _failed, install, acknowledged) {
          onTurnCb = changed;
          onInstallCb = install;
          return {
            suspend: () => undefined,
            resume: async () => {
              acknowledged?.();
            },
          };
        },
      },
      {
        eventClasses: new Set(["transcript"]),
        threadSelection: { kind: "threads", threads: [{ backend: "claude", threadId: threadKey.threadId }] },
      },
    );

    const deliver = (msg: WireMsg | undefined) => {
      if (!msg) return;
      // Match PWF3 subscription epoch fencing: stale frames from an older epoch
      // are discarded once a newer epoch's SUB_RESET has been installed.
      if (msg.epoch < viewerEpoch) return;
      if (msg.kind === "reset") {
        viewerEpoch = msg.epoch;
        onInstallCb?.();
      } else {
        onTurnCb?.(msg.event);
      }
    };

    try {
      for (const op of ops) {
        switch (op.kind) {
          case "ownerStartTurn": {
            if (ownerActiveTurnId) continue;
            turnSeq += 1;
            const turnId = `turn-${turnSeq}`;
            ownerActiveTurnId = turnId;
            ownerHistoryLags = op.lagHistory;
            ownerTurnTexts.set(turnId, "");
            ownerTruthEntries.push({
              type: "message",
              id: `user:${turnId}`,
              role: "user",
              text: `prompt-${turnSeq}`,
              createdAt: clock.now(),
              turn: { id: turnId, status: "in_progress", startedAt: clock.now() },
            });
            syncHistory();
            ownerListener?.({
              backend: "claude",
              notification: {
                method: "turn/started",
                params: { threadId: threadKey.threadId, turn: { id: turnId, status: "inProgress" } },
              } as AgentEvent["notification"],
            });
            break;
          }
          case "ownerDelta": {
            if (!ownerActiveTurnId) continue;
            const turnId = ownerActiveTurnId;
            const text = (ownerTurnTexts.get(turnId) ?? "") + op.text;
            ownerTurnTexts.set(turnId, text);
            const itemId = `msg:${turnId}`;
            const existingIdx = ownerTruthEntries.findIndex((e) => e.id === itemId);
            const entry: AppServerThreadEntry = {
              type: "message",
              id: itemId,
              role: "assistant",
              text,
              createdAt: clock.now(),
              turn: { id: turnId, status: "in_progress" },
            };
            if (existingIdx >= 0) ownerTruthEntries[existingIdx] = entry;
            else ownerTruthEntries.push(entry);
            syncHistory();
            ownerListener?.({
              backend: "claude",
              notification: {
                method: "item/agentMessage/delta",
                params: { threadId: threadKey.threadId, turnId, itemId, delta: op.text },
              } as AgentEvent["notification"],
            });
            break;
          }
          case "ownerToolCompleted": {
            if (!ownerActiveTurnId) continue;
            const turnId = ownerActiveTurnId;
            ownerListener?.({
              backend: "claude",
              notification: {
                method: "item/completed",
                params: {
                  threadId: threadKey.threadId,
                  turnId,
                  item: { id: `tool:${turnId}:${clock.now()}`, type: "commandExecution", command: "ls", status: "completed" },
                },
              } as AgentEvent["notification"],
            });
            break;
          }
          case "ownerFinishTurn": {
            if (!ownerActiveTurnId) continue;
            const turnId = ownerActiveTurnId;
            ownerActiveTurnId = undefined;
            ownerHistoryLags = false;
            const completedAt = clock.now();
            for (let i = 0; i < ownerTruthEntries.length; i += 1) {
              const entry = ownerTruthEntries[i]!;
              if (entry.turn?.id === turnId) {
                ownerTruthEntries[i] = {
                  ...entry,
                  turn: { ...entry.turn, status: op.outcome, completedAt },
                };
              }
            }
            syncHistory();
            if (op.outcome === "completed") {
              const text = ownerTurnTexts.get(turnId) ?? "";
              ownerListener?.({
                backend: "claude",
                notification: {
                  method: "turn/completed",
                  params: {
                    threadId: threadKey.threadId,
                    turnId,
                    turn: { id: turnId, status: "completed", output: text ? [{ type: "text", text }] : [] },
                  },
                } as AgentEvent["notification"],
              });
            } else {
              ownerListener?.({
                backend: "claude",
                notification: {
                  method: op.outcome === "failed" ? "turn/failed" : "turn/cancelled",
                  params: { threadId: threadKey.threadId, turnId, turn: { id: turnId, status: op.outcome } },
                } as AgentEvent["notification"],
              });
            }
            break;
          }
          case "catchUpHistory": {
            ownerHistoryLags = false;
            syncHistory();
            break;
          }
          case "deliverOne": {
            deliver(wire.take(op.pick));
            break;
          }
          case "duplicateOne": {
            deliver(wire.peek(op.pick));
            break;
          }
          case "dropOne": {
            if (wire.drop(op.pick)) droppedAny = true;
            break;
          }
          case "startRead": {
            triggerRead();
            break;
          }
          case "clockAdvance": {
            clock.advance(op.deltaMs);
            break;
          }
          case "clockJumpBack": {
            clock.jump(-op.deltaMs);
            break;
          }
        }
      }

      // Final convergence phase: owner catches up history, remaining wire
      // frames and in-flight reads drain, and any transport loss triggers
      // reconnect SUB_RESET recovery (just like PWF3 reconnect).
      ownerHistoryLags = false;
      syncHistory();
      while (wire.size > 0) deliver(wire.take(0));
      await drainSchedulerUntil(scheduler, () => inFlightReads === 0 && scheduler.count() === 0);
      if (droppedAny) {
        onInstallCb?.();
        await drainSchedulerUntil(scheduler, () => inFlightReads === 0 && scheduler.count() === 0);
      }

      // Universal invariant 1: When the owner has no running turn and recovery
      // has drained, the viewer must NEVER remain stuck active/Thinking.
      if (!ownerActiveTurnId) {
        expect(activeTurnId).toBeUndefined();
        expect(backendReportedActive).not.toBe(true);
      }
      // Universal invariant 2: When the owner has a running turn and history
      // caught up + read settled, viewer entries and live active state agree.
      if (ownerActiveTurnId && viewerEntries.length > 0 && viewerEntries.length === ownerPersistedEntries.length) {
        expect(inferNativeThreadStatus(viewerEntries)).toBe("active");
        expect(activeTurnId).toBe(ownerActiveTurnId);
        expect(backendReportedActive).toBe(true);
      }
    } finally {
      unsubPublisher?.();
      controller.abort();
      reg.close();
      manager.clearAll();
      publisher.dispose();
      clock.restore();
    }
  }

  it("preserves backendReportedActive and activeTurnId on remote lagging idle reads while clearing authoritative local idle reads", () => {
    const base = {
      lifecycleChangedDuringRead: false,
      recoveringStream: false,
      responseThreadStatus: "idle" as const,
      activeTurnId: "turn-2",
      confirmedActiveTurnId: "turn-2",
      backendReportedActive: true,
      expectOwnUpdate: true,
      hasOptimisticActiveTurn: false,
      lastTouchedAt: 10_000,
      now: 10_200,
      ownUpdateIdleGraceMs: 1_500,
      hasThinkingReasons: true,
      pendingReviewSubmissions: false,
      hydratedPendingInteraction: false,
      workflowApproval: false,
      responseHasActiveTurnCompleted: false,
      responseHasActiveTurnInProgress: false,
      retainedResponseHasActiveTurnInProgress: false,
      hasTrailingInProgressTurn: false,
      hasInProgressReviewTurn: false,
      rawResponseHasActiveTurnCompleted: false,
    };
    const remoteSettlement = evaluateHydrationThinkingSettlement({
      ...base,
      isRemoteThread: true,
    });
    expect(remoteSettlement.ownUpdateStillSettling).toBe(true);
    expect(remoteSettlement.shouldClearStaleThinking).toBe(false);
    expect(remoteSettlement.backendReportedActive).toBe(true);

    const localSettlement = evaluateHydrationThinkingSettlement({
      ...base,
      isRemoteThread: false,
    });
    expect(localSettlement.ownUpdateStillSettling).toBe(false);
    expect(localSettlement.shouldClearStaleThinking).toBe(true);
    expect(localSettlement.backendReportedActive).toBe(false);
  });

  it("never leaves a finished turn stuck active across reordered, dropped, duplicated, and SUB_RESET PWF3 streams", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 4, maxLength: 28, size: "max" }),
        runPwf3LifecycleDst,
      ),
      { numRuns: dstRunCount(40) },
    );
  });
});
