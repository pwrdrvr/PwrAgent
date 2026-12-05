import { randomUUID } from "node:crypto";
import type {
  FactoryAutopilotEngine,
  FactoryAutopilotGuardState,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  evaluateConditionalMergeGate,
  type ConditionalMergeObservation,
  type ConditionalMergeViolationKind,
} from "@pwragent/owner-core/factory-conditional-merge";
import type { FactoryMergeMethod } from "@pwragent/shared/contracts/factory-tools";
import type {
  FactoryConditionalMergeGate,
  FactoryPolicy,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";

export interface ConditionalMergeCoordinatorPorts {
  readPolicy(projectKey: string): Promise<FactoryPolicy>;
  readGuards(run: FactoryRun): Promise<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>
    | Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;
  readLiveObservation(
    gate: FactoryConditionalMergeGate,
    run: FactoryRun,
    turnOutcomeOverride?: ConditionalMergeObservation["turnOutcome"],
  ): Promise<ConditionalMergeObservation>;
  /**
   * Starts an independent review for the gate's target head. Return `false` if
   * skipped because another live review is already in progress so the gate can
   * retry once that review finishes without covering the head.
   */
  triggerIndependentReview?: (gate: FactoryConditionalMergeGate, headOid: string) => Promise<boolean | void>;
  mergePullRequest(params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    prUrl: string;
    headOid: string;
    method: FactoryMergeMethod;
  }): Promise<{ merged: boolean; queued?: boolean; summary: string }>;
  raiseDecisionTodo(params: {
    gate: FactoryConditionalMergeGate;
    violationKind: ConditionalMergeViolationKind;
    reason: string;
    targetHeadOid?: string;
  }): Promise<{ todoId?: string }>;
  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;
  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface ArmConditionalMergeInput {
  projectKey: string;
  repository: string;
  repositoryId?: string;
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  method: FactoryMergeMethod;
  requestedSkills: string[];
  instructions: string;
  initialHeadOid?: string;
  baseOid?: string;
  threadRef: string;
  threadBackend: string;
  threadId: string;
  threadInstanceId?: string;
  turnId?: string;
  queueEntryId?: string;
  /** Optional pre-loaded policy so armGate avoids an async readPolicy window after dispatch. */
  policy?: FactoryPolicy;
}

export interface ConditionalMergeTurnEvent {
  instanceId?: string;
  backend: string;
  threadId: string;
  turnId?: string;
  queueEntryId?: string;
  status: "started" | "completed" | "failed" | "interrupted" | "cancelled" | "archived";
}

export interface ConditionalMergeCoordinator {
  armGate(input: ArmConditionalMergeInput): Promise<{ run: FactoryRun; gate: FactoryConditionalMergeGate }>;
  observeTurnEvent(event: ConditionalMergeTurnEvent): Promise<void>;
  observePrEvent(params: {
    prNumber: number;
    repository?: string;
  }): Promise<void>;
  observeReviewSettled(params: {
    projectKey?: string;
    prNumber: number;
  }): Promise<void>;
  observeThreadReviewSettled?: (params: {
    instanceId?: string;
    backend: string;
    threadId: string;
  }) => Promise<void>;
  evaluateGate(
    projectKey: string,
    runId: string,
    turnOutcomeOverride?: ConditionalMergeObservation["turnOutcome"],
  ): Promise<FactoryConditionalMergeGate | undefined>;
}

const ACTIVE_STATUSES = new Set(["waiting_turn", "waiting_review_and_ci"]);

export function createFactoryConditionalMergeCoordinator(
  engine: FactoryAutopilotEngine,
  ports: ConditionalMergeCoordinatorPorts,
): ConditionalMergeCoordinator {
  const now = ports.now ?? Date.now;
  const inFlight = new Set<string>();
  const pendingReeval = new Map<string, {
    projectKey: string;
    runId: string;
    turnOutcomeOverride?: ConditionalMergeObservation["turnOutcome"];
  }>();
  const triggeredReviews = new Set<string>();
  const trackedRunsByThread = new Map<string, Array<{ projectKey: string; runId: string }>>();
  const recentTurnEvents: Array<{ receivedAt: number; event: ConditionalMergeTurnEvent }> = [];
  const MAX_BUFFERED_TURN_EVENTS = 64;
  const BUFFERED_TURN_EVENT_TTL_MS = 60_000;
  let hydrated = false;

  function threadKey(backend: string, threadId: string, instanceId?: string): string {
    return `${instanceId ?? "local"}:${backend}:${threadId}`;
  }

  function bufferRecentTurnEvent(event: ConditionalMergeTurnEvent): void {
    const at = now();
    while (
      recentTurnEvents.length > 0
      && (recentTurnEvents.length >= MAX_BUFFERED_TURN_EVENTS
        || at - recentTurnEvents[0]!.receivedAt > BUFFERED_TURN_EVENT_TTL_MS)
    ) {
      recentTurnEvents.shift();
    }
    recentTurnEvents.push({ receivedAt: at, event });
  }

  function ensureHydrated(): void {
    if (hydrated) return;
    hydrated = true;
    for (const run of engine.listActiveConditionalMergeRuns(100)) {
      const gate = run.conditionalMergeGate;
      if (!gate || !ACTIVE_STATUSES.has(gate.status)) continue;
      trackRun(gate, run.id);
    }
  }

  function trackRun(gate: FactoryConditionalMergeGate, runId: string): void {
    const key = threadKey(gate.threadBackend, gate.threadId, gate.threadInstanceId);
    const list = trackedRunsByThread.get(key) ?? [];
    if (!list.some((entry) => entry.projectKey === gate.projectKey && entry.runId === runId)) {
      list.push({ projectKey: gate.projectKey, runId });
      trackedRunsByThread.set(key, list);
    }
  }

  function untrackRun(gate: FactoryConditionalMergeGate, runId: string): void {
    const key = threadKey(gate.threadBackend, gate.threadId, gate.threadInstanceId);
    const list = trackedRunsByThread.get(key);
    if (list) {
      const next = list.filter((entry) => !(entry.projectKey === gate.projectKey && entry.runId === runId));
      if (next.length === 0) trackedRunsByThread.delete(key);
      else trackedRunsByThread.set(key, next);
    }
    const reviewPrefix = `${gate.id}:`;
    for (const reviewKey of triggeredReviews) {
      if (reviewKey.startsWith(reviewPrefix)) triggeredReviews.delete(reviewKey);
    }
  }

  async function saveGate(
    projectKey: string,
    runId: string,
    gate: FactoryConditionalMergeGate,
    at: number,
  ): Promise<FactoryRun | undefined> {
    const transition = engine.applyEvent(projectKey, runId, {
      kind: "conditional_merge_updated",
      gate,
      at,
    });
    if (transition.changed && ports.onTransition) {
      await ports.onTransition(transition);
    }
    if (!ACTIVE_STATUSES.has(gate.status)) {
      untrackRun(gate, runId);
    }
    return transition.run;
  }

  async function armGate(input: ArmConditionalMergeInput): Promise<{ run: FactoryRun; gate: FactoryConditionalMergeGate }> {
    const at = now();
    const policy = input.policy ?? await ports.readPolicy(input.projectKey);
    const attached = engine.attachOrUpdateManualPr({
      projectKey: input.projectKey,
      repository: input.repository,
      repositoryId: input.repositoryId || input.repository,
      prNumber: input.prNumber,
      title: input.prTitle || `Pull request #${input.prNumber}`,
      url: input.prUrl,
      headOid: input.initialHeadOid,
      baseOid: input.baseOid,
      policy,
    });
    const gate: FactoryConditionalMergeGate = {
      id: randomUUID(),
      projectKey: input.projectKey,
      repository: input.repository,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      method: input.method,
      requestedSkills: [...input.requestedSkills],
      instructions: input.instructions,
      ...(input.initialHeadOid ? { initialHeadOid: input.initialHeadOid.toLowerCase() } : {}),
      threadRef: input.threadRef,
      threadBackend: input.threadBackend,
      threadId: input.threadId,
      ...(input.threadInstanceId ? { threadInstanceId: input.threadInstanceId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.queueEntryId ? { queueEntryId: input.queueEntryId } : {}),
      status: "waiting_turn",
      armedAt: at,
      updatedAt: at,
      reason: "Waiting for dispatched follow-up turn to finish before verifying review, CI, and policy.",
    };
    const run = (await saveGate(input.projectKey, attached.run.id, gate, at)) ?? attached.run;
    trackRun(gate, run.id);

    // Replay any fast queue-start or terminal turn events buffered while dispatchFollowUp was running.
    const key = threadKey(gate.threadBackend, gate.threadId, gate.threadInstanceId);
    const cutoff = now() - BUFFERED_TURN_EVENT_TTL_MS;
    const matching = recentTurnEvents.filter((entry) =>
      entry.receivedAt >= cutoff
      && threadKey(entry.event.backend, entry.event.threadId, entry.event.instanceId) === key,
    );
    for (const entry of matching) {
      await observeTurnEvent(entry.event);
    }
    const latestRun = engine.readRun(input.projectKey, run.id) ?? run;
    return { run: latestRun, gate: latestRun.conditionalMergeGate ?? gate };
  }

  async function evaluateGate(
    projectKey: string,
    runId: string,
    turnOutcomeOverride?: ConditionalMergeObservation["turnOutcome"],
  ): Promise<FactoryConditionalMergeGate | undefined> {
    const run = engine.readRun(projectKey, runId);
    const gate = run?.conditionalMergeGate;
    if (!run || !gate || !ACTIVE_STATUSES.has(gate.status)) return gate;

    if (inFlight.has(gate.id)) {
      const existing = pendingReeval.get(gate.id);
      pendingReeval.set(gate.id, {
        projectKey,
        runId,
        turnOutcomeOverride: turnOutcomeOverride ?? existing?.turnOutcomeOverride,
      });
      return gate;
    }
    inFlight.add(gate.id);
    let activeOverride = turnOutcomeOverride;
    let lastResult: FactoryConditionalMergeGate | undefined = gate;
    try {
      for (let pass = 0; pass < 4; pass += 1) {
        const latestRun = engine.readRun(projectKey, runId);
        const latestGate = latestRun?.conditionalMergeGate;
        if (!latestRun || !latestGate || !ACTIVE_STATUSES.has(latestGate.status)) {
          lastResult = latestGate;
          break;
        }

        const [policy, guards, liveObservation] = await Promise.all([
          ports.readPolicy(projectKey),
          ports.readGuards(latestRun),
          ports.readLiveObservation(latestGate, latestRun, activeOverride),
        ]);
        const observation: ConditionalMergeObservation = {
          ...liveObservation,
          ...(activeOverride !== undefined ? { turnOutcome: activeOverride } : {}),
        };
        const evaluation = evaluateConditionalMergeGate({
          gate: latestGate,
          observation,
          policy,
          guards,
        });
        const at = now();

        if (evaluation.outcome === "noop") {
          lastResult = latestGate;
          break;
        }

        if (evaluation.outcome === "cancel") {
          const cancelledGate: FactoryConditionalMergeGate = {
            ...latestGate,
            status: "cancelled",
            ...(evaluation.targetHeadOid ? { targetHeadOid: evaluation.targetHeadOid } : {}),
            reason: evaluation.reason,
            updatedAt: at,
          };
          await saveGate(projectKey, runId, cancelledGate, at);
          lastResult = cancelledGate;
          break;
        }

        if (evaluation.outcome === "wait") {
          const nextGate: FactoryConditionalMergeGate = {
            ...latestGate,
            status: evaluation.nextStatus,
            ...(evaluation.targetHeadOid ? { targetHeadOid: evaluation.targetHeadOid } : {}),
            ...(activeOverride === "completed" && !latestGate.turnCompletedAt ? { turnCompletedAt: at } : {}),
            reason: evaluation.reason,
            updatedAt: at,
          };
          const changed = nextGate.status !== latestGate.status
            || nextGate.targetHeadOid !== latestGate.targetHeadOid
            || nextGate.turnCompletedAt !== latestGate.turnCompletedAt
            || nextGate.reason !== latestGate.reason;
          if (changed) {
            await saveGate(projectKey, runId, nextGate, at);
          }
          if (evaluation.needsIndependentReview && evaluation.targetHeadOid && ports.triggerIndependentReview) {
            const reviewKey = `${latestGate.id}:${evaluation.targetHeadOid}`;
            if (!triggeredReviews.has(reviewKey)) {
              triggeredReviews.add(reviewKey);
              const started = await ports.triggerIndependentReview(nextGate, evaluation.targetHeadOid).catch((error) => {
                triggeredReviews.delete(reviewKey);
                ports.onError?.("Failed to start independent review for conditional merge gate", {
                  gateId: latestGate.id,
                  prNumber: latestGate.prNumber,
                  error: error instanceof Error ? error.message : String(error),
                });
                return false;
              });
              if (started === false) {
                triggeredReviews.delete(reviewKey);
              }
            }
          }
          lastResult = nextGate;
        } else if (evaluation.outcome === "abort") {
          let decisionTodoId = latestGate.decisionTodoId;
          if (!decisionTodoId) {
            try {
              const raised = await ports.raiseDecisionTodo({
                gate: latestGate,
                violationKind: evaluation.violationKind,
                reason: evaluation.reason,
                targetHeadOid: evaluation.targetHeadOid,
              });
              decisionTodoId = raised.todoId;
            } catch (error) {
              ports.onError?.("Failed to raise Project to-do decision card for aborted conditional merge", {
                gateId: latestGate.id,
                prNumber: latestGate.prNumber,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          const abortedGate: FactoryConditionalMergeGate = {
            ...latestGate,
            status: "aborted",
            ...(evaluation.targetHeadOid ? { targetHeadOid: evaluation.targetHeadOid } : {}),
            ...(decisionTodoId ? { decisionTodoId } : {}),
            reason: evaluation.reason,
            updatedAt: at,
          };
          await saveGate(projectKey, runId, abortedGate, at);
          lastResult = abortedGate;
          break;
        } else {
          // outcome === "merge": persist merging status, execute exact-SHA forge merge, then settle.
          const mergingGate: FactoryConditionalMergeGate = {
            ...latestGate,
            status: "merging",
            targetHeadOid: evaluation.headOid,
            ...(activeOverride === "completed" && !latestGate.turnCompletedAt ? { turnCompletedAt: at } : {}),
            reason: `Merging ${evaluation.headOid.slice(0, 7)} after follow-up, independent review, and green CI.`,
            updatedAt: at,
          };
          await saveGate(projectKey, runId, mergingGate, at);

          try {
            const result = await ports.mergePullRequest({
              projectKey,
              repository: latestGate.repository,
              prNumber: evaluation.prNumber,
              prUrl: evaluation.prUrl,
              headOid: evaluation.headOid,
              method: evaluation.method,
            });
            const settledAt = now();
            if (result.merged) {
              const mergedGate: FactoryConditionalMergeGate = {
                ...mergingGate,
                status: "merged",
                reason: result.summary || `Merged PR #${evaluation.prNumber} at ${evaluation.headOid.slice(0, 7)}.`,
                updatedAt: settledAt,
              };
              await saveGate(projectKey, runId, mergedGate, settledAt);
              lastResult = mergedGate;
              break;
            }
            if (result.queued) {
              const queuedGate: FactoryConditionalMergeGate = {
                ...mergingGate,
                status: "queued",
                reason: result.summary || `Admitted PR #${evaluation.prNumber} at ${evaluation.headOid.slice(0, 7)} to GitHub merge queue.`,
                updatedAt: settledAt,
              };
              await saveGate(projectKey, runId, queuedGate, settledAt);
              lastResult = queuedGate;
              break;
            }
            const raised = await ports.raiseDecisionTodo({
              gate: mergingGate,
              violationKind: "guard_blocked",
              reason: result.summary || "Forge refused the conditional merge.",
              targetHeadOid: evaluation.headOid,
            }).catch(() => ({ todoId: undefined }));
            const abortedGate: FactoryConditionalMergeGate = {
              ...mergingGate,
              status: "aborted",
              ...(raised.todoId ? { decisionTodoId: raised.todoId } : {}),
              reason: result.summary || "Forge refused the conditional merge.",
              updatedAt: settledAt,
            };
            await saveGate(projectKey, runId, abortedGate, settledAt);
            lastResult = abortedGate;
            break;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const settledAt = now();
            const raised = await ports.raiseDecisionTodo({
              gate: mergingGate,
              violationKind: "guard_blocked",
              reason: message,
              targetHeadOid: evaluation.headOid,
            }).catch(() => ({ todoId: undefined }));
            const abortedGate: FactoryConditionalMergeGate = {
              ...mergingGate,
              status: "aborted",
              ...(raised.todoId ? { decisionTodoId: raised.todoId } : {}),
              reason: message,
              updatedAt: settledAt,
            };
            await saveGate(projectKey, runId, abortedGate, settledAt);
            lastResult = abortedGate;
            break;
          }
        }

        const queued = pendingReeval.get(gate.id);
        if (!queued) break;
        pendingReeval.delete(gate.id);
        activeOverride = queued.turnOutcomeOverride;
      }
      return lastResult;
    } finally {
      pendingReeval.delete(gate.id);
      inFlight.delete(gate.id);
    }
  }

  async function observeTurnEvent(event: ConditionalMergeTurnEvent): Promise<void> {
    ensureHydrated();
    const targets = trackedRunsByThread.get(threadKey(event.backend, event.threadId, event.instanceId));
    if (!targets || targets.length === 0) {
      bufferRecentTurnEvent(event);
      return;
    }

    for (const target of [...targets]) {
      const run = engine.readRun(target.projectKey, target.runId);
      const gate = run?.conditionalMergeGate;
      if (!run || !gate || gate.status !== "waiting_turn") continue;

      if (event.status === "started" && event.queueEntryId && gate.queueEntryId === event.queueEntryId && event.turnId) {
        const updatedGate: FactoryConditionalMergeGate = {
          ...gate,
          turnId: event.turnId,
          updatedAt: now(),
        };
        await saveGate(target.projectKey, target.runId, updatedGate, updatedGate.updatedAt);
        continue;
      }

      if (event.status === "archived") {
        await evaluateGate(target.projectKey, target.runId, "archived");
        continue;
      }

      const matchesTurn = Boolean(
        (event.turnId && gate.turnId && event.turnId === gate.turnId)
        || (event.queueEntryId && gate.queueEntryId && event.queueEntryId === gate.queueEntryId)
        || (!gate.turnId && !gate.queueEntryId),
      );
      if (!matchesTurn) continue;

      if (event.status === "completed") {
        await evaluateGate(target.projectKey, target.runId, "completed");
      } else if (event.status === "failed" || event.status === "interrupted" || event.status === "cancelled") {
        await evaluateGate(target.projectKey, target.runId, event.status);
      }
    }
  }

  async function observePrEvent(params: { prNumber: number; repository?: string }): Promise<void> {
    const runs = engine.listRunsByPrNumber(params.prNumber, 25);
    const repoLower = params.repository?.trim().toLowerCase();
    for (const run of runs) {
      const gate = run.conditionalMergeGate;
      if (!gate || gate.status !== "waiting_review_and_ci") continue;
      if (repoLower && gate.repository.toLowerCase() !== repoLower) continue;
      await evaluateGate(run.projectKey, run.id);
    }
  }

  async function observeReviewSettled(params: { projectKey?: string; prNumber: number }): Promise<void> {
    const runs = engine.listRunsByPrNumber(params.prNumber, 25);
    for (const run of runs) {
      const gate = run.conditionalMergeGate;
      if (!gate || gate.status !== "waiting_review_and_ci") continue;
      if (params.projectKey && run.projectKey !== params.projectKey) continue;
      await evaluateGate(run.projectKey, run.id);
    }
  }

  async function observeThreadReviewSettled(params: { instanceId?: string; backend: string; threadId: string }): Promise<void> {
    ensureHydrated();
    const targets = trackedRunsByThread.get(threadKey(params.backend, params.threadId, params.instanceId));
    if (!targets || targets.length === 0) return;
    for (const target of [...targets]) {
      const run = engine.readRun(target.projectKey, target.runId);
      if (run?.conditionalMergeGate?.status === "waiting_review_and_ci") {
        await evaluateGate(target.projectKey, target.runId);
      }
    }
  }

  return {
    armGate,
    observeTurnEvent,
    observePrEvent,
    observeReviewSettled,
    observeThreadReviewSettled,
    evaluateGate,
  };
}
