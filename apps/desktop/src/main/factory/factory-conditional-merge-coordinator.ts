import { randomUUID } from "node:crypto";
import type {
  FactoryAutopilotEngine,
  FactoryAutopilotGuardState,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  conditionalHumanSeats,
  evaluateConditionalMergeGate,
  failedTurnDecision,
  type ConditionalMergeObservation,
  type ConditionalMergeViolationKind,
} from "@pwragent/owner-core/factory-conditional-merge";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryMergeMethod } from "@pwragent/shared/contracts/factory-tools";
import type {
  FactoryConditionalMergeGate,
  FactoryPolicy,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";

export interface ConditionalMergeCoordinatorPorts {
  readPublicationAuthority?: (gate: FactoryConditionalMergeGate) => Promise<"observe" | "auto_low" | "blocked">;
  readPolicy(projectKey: string): Promise<FactoryPolicy>;
  readGuards(run: FactoryRun, observation: ConditionalMergeObservation): Promise<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>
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
    gate: FactoryConditionalMergeGate;
    baseOid: string;
    assertCurrent: () => void;
    revalidate: () => Promise<ConditionalMergeObservation>;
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
  lowRiskOnly?: true;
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

export interface FactoryMergePublication {
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  headOid: string;
  baseOid: string;
  reviewedHeadOid?: string;
  threadRef: string;
  threadBackend: string;
  threadId: string;
  threadInstanceId?: string;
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
  observePublication(input: FactoryMergePublication): Promise<FactoryConditionalMergeGate | undefined>;
  armGate(input: ArmConditionalMergeInput): Promise<{ run: FactoryRun; gate: FactoryConditionalMergeGate }>;
  observeTurnEvent(event: ConditionalMergeTurnEvent): Promise<void>;
  observePrEvent(params: {
    prNumber: number;
    repository?: string;
  }): Promise<void>;
  observeReviewSettled(params: {
    projectKey?: string;
    repository?: string;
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

function runStopped(run: FactoryRun): boolean {
  return run.status === "paused" || run.status === "taken_over"
    || run.status === "completed" || run.status === "cancelled";
}

function reviewPending(run: FactoryRun): boolean {
  return Boolean(run.review.pendingComments?.length) || run.review.openBlockers > 0;
}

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
  const armGenerationByPr = new Map<string, number>();
  const latestArmByPr = new Map<string, {
    generation: number;
    promise: Promise<{ run: FactoryRun; gate: FactoryConditionalMergeGate }>;
  }>();
  const triggeredReviews = new Map<string, Set<string>>();
  type Target = { projectKey: string; runId: string; gateId: string };
  const tracked = new Map<string, Map<string, Target>>();
  const recentTurnEvents: Array<{ receivedAt: number; event: ConditionalMergeTurnEvent }> = [];
  const MAX_BUFFERED_TURN_EVENTS = 64;
  const BUFFERED_TURN_EVENT_TTL_MS = 60_000;
  const MAX_REEVAL_PASSES = 16;
  let hydrated = false;

  function prArmKey(projectKey: string, repository: string, prNumber: number): string {
    return `${projectKey}\0${repository.toLowerCase()}\0${prNumber}`;
  }

  function readCurrentGate(
    projectKey: string,
    runId: string,
    gateId: string,
  ): FactoryConditionalMergeGate | undefined {
    const current = engine.readRun(projectKey, runId)?.conditionalMergeGate;
    return current?.id === gateId ? current : undefined;
  }

  function mergeTurnOutcomeOverride(
    incoming: ConditionalMergeObservation["turnOutcome"],
    existing: ConditionalMergeObservation["turnOutcome"],
  ): ConditionalMergeObservation["turnOutcome"] {
    // Preserve terminal overrides if a PR/review event arrives after a turn terminal was queued.
    if (incoming === undefined) return existing;
    if (
      existing !== undefined
      && existing !== "running"
      && incoming === "running"
    ) {
      return existing;
    }
    return incoming;
  }

  function threadKey(backend: string, threadId: string, instanceId?: string): string {
    return JSON.stringify([instanceId, backend, threadId]);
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
    for (const run of engine.iterateActiveConditionalMergeRuns()) {
      const gate = run.conditionalMergeGate;
      if (!gate || !ACTIVE_STATUSES.has(gate.status)) continue;
      trackRun(gate, run.id);
    }
    hydrated = true;
  }

  // Review and archive notifications are thread-wide. A turn delivery only
  // needs the matching bindings and gates still waiting for an unbound turn.
  function trackingKeys(gate: FactoryConditionalMergeGate) {
    const thread = threadKey(gate.threadBackend, gate.threadId, gate.threadInstanceId);
    const keys = [thread];
    if (gate.status === "waiting_turn") {
      if (gate.turnId) keys.push(`${thread}:turn:${gate.turnId}`);
      if (gate.queueEntryId) keys.push(`${thread}:queue:${gate.queueEntryId}`);
      if (!gate.turnId && !gate.queueEntryId) keys.push(`${thread}:unbound`);
    }
    return keys;
  }

  function trackRun(gate: FactoryConditionalMergeGate, runId: string): void {
    const target = { projectKey: gate.projectKey, runId, gateId: gate.id };
    for (const key of trackingKeys(gate)) {
      const targets = tracked.get(key) ?? new Map<string, Target>();
      targets.set(gate.id, target);
      tracked.set(key, targets);
    }
  }

  function untrackRun(gate: FactoryConditionalMergeGate): void {
    for (const key of trackingKeys(gate)) {
      const targets = tracked.get(key);
      targets?.delete(gate.id);
      if (!targets?.size) tracked.delete(key);
    }
  }

  async function saveGate(
    projectKey: string,
    runId: string,
    gate: FactoryConditionalMergeGate,
    at: number,
    previousGate: FactoryConditionalMergeGate | undefined,
  ): Promise<FactoryRun | undefined> {
    if (gate.status === "merging" && (previousGate?.id !== gate.id || !ACTIVE_STATUSES.has(previousGate.status))) return undefined;
    if (gate.status === "waiting_review_and_ci" && previousGate && !ACTIVE_STATUSES.has(previousGate.status)) return undefined;
    let transition: FactoryAutopilotTransitionResult;
    try {
      transition = engine.applyEvent(projectKey, runId, {
        kind: "conditional_merge_updated",
        expectedGate: previousGate ?? null,
        gate,
        at,
      });
    } catch (error) {
      // A competing WAL writer can also win after the reducer's comparison.
      if (error instanceof Error && error.message === "Factory autopilot run changed concurrently. Retry the operation.") {
        return undefined;
      }
      throw error;
    }
    if (!transition.changed) return undefined;
    if (previousGate) {
      untrackRun(previousGate);
      if (previousGate.id !== gate.id || !ACTIVE_STATUSES.has(gate.status)) triggeredReviews.delete(previousGate.id);
    }
    if (ACTIVE_STATUSES.has(gate.status)) trackRun(gate, runId);
    if (ports.onTransition) {
      await ports.onTransition(transition);
    }
    return transition.run;
  }

  function armGate(input: ArmConditionalMergeInput): Promise<{ run: FactoryRun; gate: FactoryConditionalMergeGate }> {
    const at = now();
    const prKey = prArmKey(input.projectKey, input.repository, input.prNumber);
    const generation = (armGenerationByPr.get(prKey) ?? 0) + 1;
    armGenerationByPr.set(prKey, generation);

    const armPromise = (async (): Promise<{ run: FactoryRun; gate: FactoryConditionalMergeGate }> => {
      try {
        const policy = input.policy ?? await ports.readPolicy(input.projectKey);
        if (armGenerationByPr.get(prKey) !== generation) {
          // A newer armGate superseded this call; wait for it if still pending so
          // this stale generation never saves or replays an obsolete gate.
          const superseding = latestArmByPr.get(prKey);
          if (superseding && superseding.generation !== generation) {
            return await superseding.promise;
          }
          const existingRun = engine.listRunsByPrNumber(input.prNumber, 25, input.repository)
            .find((r) => r.projectKey === input.projectKey && r.repository.toLowerCase() === input.repository.toLowerCase());
          if (existingRun?.conditionalMergeGate) {
            return { run: existingRun, gate: existingRun.conditionalMergeGate };
          }
          throw new Error(`Superseded conditional merge armGate for PR #${input.prNumber}`);
        }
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
          ...(input.lowRiskOnly ? { lowRiskOnly: true } : {}),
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
        const run = await saveGate(input.projectKey, attached.run.id, gate, at, attached.run.conditionalMergeGate);
        if (!run) throw new Error("The conditional merge gate changed while arming the follow-up.");

        // Replay any fast queue-start or terminal turn events buffered while dispatchFollowUp or readPolicy was running.
        const key = threadKey(gate.threadBackend, gate.threadId, gate.threadInstanceId);
        const cutoff = now() - BUFFERED_TURN_EVENT_TTL_MS;
        const hasExplicitTurnLink = Boolean(gate.turnId || gate.queueEntryId);
        const matching = recentTurnEvents.filter((entry) =>
          entry.receivedAt >= cutoff
          && (hasExplicitTurnLink || entry.receivedAt >= gate.armedAt)
          && threadKey(entry.event.backend, entry.event.threadId, entry.event.instanceId) === key,
        );
        for (const entry of matching) {
          await applyTurnEventToRun(input.projectKey, run.id, entry.event, gate.id);
        }
        const latestRun = engine.readRun(input.projectKey, run.id) ?? run;
        return { run: latestRun, gate: latestRun.conditionalMergeGate ?? gate };
      } finally {
        if (latestArmByPr.get(prKey)?.generation === generation) {
          latestArmByPr.delete(prKey);
        }
      }
    })();

    latestArmByPr.set(prKey, { generation, promise: armPromise });
    return armPromise;
  }

  async function observePublication(input: FactoryMergePublication): Promise<FactoryConditionalMergeGate | undefined> {
    const { projectKey, repository, prNumber, prUrl, headOid, baseOid } = input;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(prNumber) || prNumber < 1
      || prUrl.toLowerCase() !== `https://github.com/${repository}/pull/${prNumber}`.toLowerCase()) {
      throw new Error("Publication identity does not match its GitHub URL.");
    }
    // A replay must never replace a manual gate or reset an uncertain merge.
    const find = () => engine.listRunsByPrNumber(prNumber, 100, repository)
      .find((run) => run.projectKey === projectKey && run.repository.toLowerCase() === repository.toLowerCase());
    let run = find();
    if (!run) {
      const policy = await ports.readPolicy(projectKey).catch(() => defaultFactoryPolicy({
        ref: "unavailable", commitOid: baseOid, found: false,
      }));
      run = find() ?? engine.attachOrUpdateManualPr({
        projectKey, repository, repositoryId: repository, prNumber, url: prUrl,
        headOid, baseOid, policy, title: input.prTitle || `Pull request #${prNumber}`,
      }).run;
    }
    const existing = run.conditionalMergeGate;
    if (runStopped(run)) return existing;
    if (existing) {
      if (!existing.publication || !ACTIVE_STATUSES.has(existing.status)) return existing;
      const identical = existing.initialHeadOid === headOid && existing.publishedBaseOid === baseOid
        && existing.reviewedHeadOid === input.reviewedHeadOid && existing.threadRef === input.threadRef
        && existing.threadId === input.threadId && existing.threadBackend === input.threadBackend
        && existing.threadInstanceId === input.threadInstanceId;
      if (identical) return evaluateGate(projectKey, run.id);
    }
    const at = now();
    const gate: FactoryConditionalMergeGate = {
      id: randomUUID(), projectKey, repository, prNumber, prUrl,
      threadRef: input.threadRef, threadId: input.threadId, threadBackend: input.threadBackend,
      threadInstanceId: input.threadInstanceId, publication: true,
      initialHeadOid: headOid, publishedBaseOid: baseOid, baseOid, targetHeadOid: headOid, reviewedHeadOid: input.reviewedHeadOid,
      method: "squash", requestedSkills: [], instructions: "",
      status: "waiting_review_and_ci", armedAt: at, updatedAt: at, turnCompletedAt: at,
      recommendation: "hold", reason: "Checking the published commit and repository requirements.",
    };
    const created = await saveGate(projectKey, run.id, gate, at, existing);
    if (!created) return engine.readRun(projectKey, run.id)?.conditionalMergeGate;
    return evaluateGate(projectKey, run.id);
  }

  async function inspect(run: FactoryRun, gate: FactoryConditionalMergeGate, outcome?: ConditionalMergeObservation["turnOutcome"]) {
    const observation = { ...await ports.readLiveObservation(gate, run, outcome) };
    if (outcome !== undefined) observation.turnOutcome = outcome;
    if (reviewPending(run)) {
      observation.openReviewBlockers = Math.max(1, observation.openReviewBlockers ?? 0);
    }
    const policy = await ports.readPolicy(run.projectKey);
    if (gate.publication) observation.publicationAuthority = await ports.readPublicationAuthority?.(gate) ?? "observe";
    const guards = await ports.readGuards(run, observation);
    const evaluation = evaluateConditionalMergeGate({ gate, observation, policy, guards });
    const evidence = {
      assessment: observation.assessment,
      baseOid: observation.baseOid,
      riskBand: observation.riskBand,
      ...conditionalHumanSeats(observation, policy),
    };
    return { observation, evidence, evaluation };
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
        turnOutcomeOverride: mergeTurnOutcomeOverride(turnOutcomeOverride, existing?.turnOutcomeOverride),
      });
      return gate;
    }
    inFlight.add(gate.id);
    let activeOverride = turnOutcomeOverride;
    // Binding a queued turn can invalidate the save while the card is in flight.
    // Retry the observation for this gate without repeating its decision request.
    let decision: { todoId?: string } | undefined;
    let lastResult: FactoryConditionalMergeGate | undefined = gate;
    let followUpOverride: ConditionalMergeObservation["turnOutcome"] | undefined;
    let needsFollowUp = false;
    try {
      for (let pass = 0; pass < MAX_REEVAL_PASSES; pass += 1) {
        const latestRun = engine.readRun(projectKey, runId);
        const latestGate = latestRun?.conditionalMergeGate;
        if (!latestRun || runStopped(latestRun) || !latestGate || latestGate.id !== gate.id || !ACTIVE_STATUSES.has(latestGate.status)) {
          lastResult = latestGate;
          break;
        }

        let inspected = await inspect(latestRun, latestGate, activeOverride).catch((error) => {
          ports.onError?.("Conditional merge verification failed", { gateId: gate.id, error: String(error) });
          return undefined;
        });
        const observed = engine.readRun(projectKey, runId);
        const saved = observed?.conditionalMergeGate;
        if (!observed || runStopped(observed) || !saved || saved.id !== latestGate.id || !ACTIVE_STATUSES.has(saved.status)) {
          lastResult = saved;
          break;
        }
        // Queue binding can update this gate while a terminal event is in
        // flight. Re-evaluate the terminal event against the new binding.
        if (saved.status !== latestGate.status || saved.updatedAt !== latestGate.updatedAt
          || saved.turnId !== latestGate.turnId) continue;
        // A run observation can advance without changing the gate ID or timestamp.
        if (inspected && ((observed.headOid !== latestRun.headOid && observed.headOid !== inspected.observation.headOid)
          || (observed.baseOid !== latestRun.baseOid && observed.baseOid !== inspected.observation.baseOid))) {
          inspected = undefined;
        }
        const currentGate: FactoryConditionalMergeGate = {
          ...saved, assessment: undefined, riskBand: undefined, filledHumanSeats: undefined,
          requiredHumanSeats: undefined, recommendation: "hold", ...inspected?.evidence,
        };
        // Terminal turn outcomes belong to this binding, independently of PR evidence.
        let evaluation = inspected?.evaluation ?? failedTurnDecision(saved, activeOverride, observed.headOid) ?? {
          outcome: "wait" as const,
          nextStatus: activeOverride === "completed" ? "waiting_review_and_ci" as const : saved.status as "waiting_turn" | "waiting_review_and_ci",
          reason: "Unable to verify current policy, authority or PR evidence. Check project settings and retry.",
        };
        if (gate.publication && evaluation.outcome === "abort" && evaluation.violationKind !== "pr_closed") {
          evaluation = {
            outcome: "wait", nextStatus: "waiting_review_and_ci", targetHeadOid: evaluation.targetHeadOid,
            reason: evaluation.reason,
          };
        }
        const at = now();

        if (evaluation.outcome === "noop") {
          lastResult = currentGate;
        } else if (evaluation.outcome === "cancel") {
          const cancelledGate: FactoryConditionalMergeGate = {
            ...currentGate,
            status: "cancelled",
            ...(evaluation.targetHeadOid ? { targetHeadOid: evaluation.targetHeadOid } : {}),
            reason: evaluation.reason,
            updatedAt: at,
          };
          await saveGate(projectKey, runId, cancelledGate, at, latestGate);
          lastResult = cancelledGate;
          break;
        } else if (evaluation.outcome === "wait") {
          const nextGate: FactoryConditionalMergeGate = {
            ...currentGate,
            status: evaluation.nextStatus,
            recommendation: evaluation.recommendation ?? "hold",
            ...(evaluation.targetHeadOid ? { targetHeadOid: evaluation.targetHeadOid } : {}),
            ...(activeOverride === "completed" && !currentGate.turnCompletedAt ? { turnCompletedAt: at } : {}),
            reason: evaluation.reason,
            updatedAt: at,
          };
          const changed = JSON.stringify({ ...nextGate, updatedAt: saved.updatedAt }) !== JSON.stringify(saved);
          if (changed) {
            if (!await saveGate(projectKey, runId, nextGate, at, latestGate)) continue;
          }
          if (
            !gate.publication
            && evaluation.needsIndependentReview
            && evaluation.targetHeadOid
            && ports.triggerIndependentReview
            && readCurrentGate(projectKey, runId, gate.id)
          ) {
            const heads = triggeredReviews.get(currentGate.id) ?? new Set<string>();
            const reviewHead = evaluation.targetHeadOid;
            if (!heads.has(reviewHead)) {
              heads.add(reviewHead);
              triggeredReviews.set(currentGate.id, heads);
              const started = await ports.triggerIndependentReview(nextGate, evaluation.targetHeadOid).catch((error) => {
                ports.onError?.("Failed to start independent review for conditional merge gate", {
                  gateId: currentGate.id,
                  prNumber: currentGate.prNumber,
                  error: error instanceof Error ? error.message : String(error),
                });
                return false;
              });
              if (started === false) {
                heads.delete(reviewHead);
              }
            }
          }
          lastResult = nextGate;
        } else if (evaluation.outcome === "abort") {
          if (!currentGate.decisionTodoId && !decision) {
            try {
              decision = await ports.raiseDecisionTodo({
                gate: currentGate,
                violationKind: evaluation.violationKind,
                reason: evaluation.reason,
                targetHeadOid: evaluation.targetHeadOid,
              });
            } catch (error) {
              decision = {};
              ports.onError?.("Failed to raise Project to-do decision card for aborted conditional merge", {
                gateId: currentGate.id,
                prNumber: currentGate.prNumber,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          const postTodoGate = readCurrentGate(projectKey, runId, gate.id);
          if (!postTodoGate || !ACTIVE_STATUSES.has(postTodoGate.status)) {
            lastResult = engine.readRun(projectKey, runId)?.conditionalMergeGate;
            break;
          }
          const decisionTodoId = currentGate.decisionTodoId ?? decision?.todoId;
          const abortedGate: FactoryConditionalMergeGate = {
            ...currentGate,
            status: "aborted",
            ...(evaluation.targetHeadOid ? { targetHeadOid: evaluation.targetHeadOid } : {}),
            ...(decisionTodoId ? { decisionTodoId } : {}),
            reason: evaluation.reason,
            updatedAt: at,
          };
          if (!await saveGate(projectKey, runId, abortedGate, at, latestGate)) continue;
          lastResult = abortedGate;
          break;
        } else {
          // outcome === "merge": persist merging status, execute exact-SHA forge merge, then settle.
          const mergingGate: FactoryConditionalMergeGate = {
            ...currentGate,
            status: "merging",
            recommendation: "merge",
            targetHeadOid: evaluation.headOid,
            ...(activeOverride === "completed" && !currentGate.turnCompletedAt ? { turnCompletedAt: at } : {}),
            reason: `Merging ${evaluation.headOid.slice(0, 7)} after follow-up, independent review, and green CI.`,
            updatedAt: at,
          };
          const claimed = await saveGate(projectKey, runId, mergingGate, at, latestGate);
          if (!claimed) continue;
          // Re-check gate ownership after saveGate's onTransition await before invoking irreversible merge.
          const preMergeGate = readCurrentGate(projectKey, runId, gate.id);
          if (!preMergeGate || preMergeGate.status !== "merging") {
            lastResult = engine.readRun(projectKey, runId)?.conditionalMergeGate;
            break;
          }

          try {
            const assertCurrent = () => {
              const current = engine.readRun(projectKey, runId);
              if (!current || runStopped(current) || reviewPending(current)
                || current.conditionalMergeGate?.id !== gate.id || current.conditionalMergeGate.status !== "merging"
                || !current.conditionalMergeGate.assessment) {
                throw new Error("Conditional merge stopped, superseded, awaiting review or missing a current assessment.");
              }
            };
            const revalidate = async () => {
              const current = engine.readRun(projectKey, runId);
              if (!current || runStopped(current) || reviewPending(current)) throw new Error("Run stopped or awaiting review.");
              const fresh = await inspect(current, { ...mergingGate, status: "waiting_review_and_ci" }, "completed");
              if (fresh.evaluation.outcome !== "merge" || fresh.evaluation.headOid !== evaluation.headOid
                || !fresh.observation.baseOid || fresh.observation.baseOid !== mergingGate.baseOid) {
                throw new Error("reason" in fresh.evaluation ? fresh.evaluation.reason : "Head or base changed before merge.");
              }
              const prior = mergingGate.assessment;
              const latest = fresh.observation.assessment;
              if ((mergingGate.lowRiskOnly || mergingGate.publication)
                && (latest?.diffSha256 !== prior?.diffSha256 || latest?.provider !== prior?.provider || latest?.model !== prior?.model)) {
                throw new Error("The assessed diff or decision model changed before merge.");
              }
              assertCurrent();
              return fresh.observation;
            };
            await revalidate();
            assertCurrent();
            const result = await ports.mergePullRequest({
              revalidate,
              gate: mergingGate,
              baseOid: mergingGate.baseOid!,
              assertCurrent,
              projectKey,
              repository: currentGate.repository,
              prNumber: evaluation.prNumber,
              prUrl: evaluation.prUrl,
              headOid: evaluation.headOid,
              method: evaluation.method,
            });
            const settledAt = now();
            if (!readCurrentGate(projectKey, runId, gate.id)) {
              lastResult = engine.readRun(projectKey, runId)?.conditionalMergeGate;
              break;
            }
            if (result.merged) {
              const mergedGate: FactoryConditionalMergeGate = {
                ...mergingGate,
                status: "merged",
                reason: result.summary || `Merged PR #${evaluation.prNumber} at ${evaluation.headOid.slice(0, 7)}.`,
                updatedAt: settledAt,
              };
              await saveGate(projectKey, runId, mergedGate, settledAt, mergingGate);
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
              await saveGate(projectKey, runId, queuedGate, settledAt, mergingGate);
              lastResult = queuedGate;
              break;
            }
            const raised = await ports.raiseDecisionTodo({
              gate: mergingGate,
              violationKind: "guard_blocked",
              reason: result.summary || "Forge refused the conditional merge.",
              targetHeadOid: evaluation.headOid,
            }).catch(() => ({ todoId: undefined }));
            if (!readCurrentGate(projectKey, runId, gate.id)) {
              lastResult = engine.readRun(projectKey, runId)?.conditionalMergeGate;
              break;
            }
            const abortedGate: FactoryConditionalMergeGate = {
              ...mergingGate,
              recommendation: "hold",
              status: "aborted",
              ...(raised.todoId ? { decisionTodoId: raised.todoId } : {}),
              reason: result.summary || "Forge refused the conditional merge.",
              updatedAt: settledAt,
            };
            await saveGate(projectKey, runId, abortedGate, settledAt, mergingGate);
            lastResult = abortedGate;
            break;
          } catch (error) {
            if (!readCurrentGate(projectKey, runId, gate.id)) {
              lastResult = engine.readRun(projectKey, runId)?.conditionalMergeGate;
              break;
            }
            const message = error instanceof Error ? error.message : String(error);
            const settledAt = now();
            const raised = await ports.raiseDecisionTodo({
              gate: mergingGate,
              violationKind: "guard_blocked",
              reason: message,
              targetHeadOid: evaluation.headOid,
            }).catch(() => ({ todoId: undefined }));
            if (!readCurrentGate(projectKey, runId, gate.id)) {
              lastResult = engine.readRun(projectKey, runId)?.conditionalMergeGate;
              break;
            }
            const abortedGate: FactoryConditionalMergeGate = {
              ...mergingGate,
              assessment: undefined,
              riskBand: undefined,
              requiredHumanSeats: undefined,
              filledHumanSeats: undefined,
              recommendation: "hold",
              status: "aborted",
              ...(raised.todoId ? { decisionTodoId: raised.todoId } : {}),
              reason: message,
              updatedAt: settledAt,
            };
            await saveGate(projectKey, runId, abortedGate, settledAt, mergingGate);
            lastResult = abortedGate;
            break;
          }
        }

        const queued = pendingReeval.get(gate.id);
        if (!queued) break;
        if (pass + 1 >= MAX_REEVAL_PASSES) {
          const stillCurrent = readCurrentGate(projectKey, runId, gate.id);
          if (stillCurrent && ACTIVE_STATUSES.has(stillCurrent.status)) {
            needsFollowUp = true;
            followUpOverride = queued.turnOutcomeOverride;
          }
          break;
        }
        pendingReeval.delete(gate.id);
        activeOverride = queued.turnOutcomeOverride;
      }
    } finally {
      pendingReeval.delete(gate.id);
      inFlight.delete(gate.id);
    }
    if (needsFollowUp) {
      return evaluateGate(projectKey, runId, followUpOverride);
    }
    return lastResult;
  }

  async function applyTurnEventToRun(
    projectKey: string,
    runId: string,
    event: ConditionalMergeTurnEvent,
    gateId: string,
  ): Promise<void> {
    const gate = readCurrentGate(projectKey, runId, gateId);
    if (gate?.status !== "waiting_turn") return;

    if (event.status === "started" && event.queueEntryId && gate.queueEntryId === event.queueEntryId && event.turnId) {
      if (gate.turnId === event.turnId) return;
      const updatedGate: FactoryConditionalMergeGate = {
        ...gate,
        turnId: event.turnId,
        updatedAt: now(),
      };
      await saveGate(projectKey, runId, updatedGate, updatedGate.updatedAt, gate);
      // Replay any terminal event for this turnId that raced ahead of queue-start binding.
      const key = threadKey(updatedGate.threadBackend, updatedGate.threadId, updatedGate.threadInstanceId);
      const cutoff = now() - BUFFERED_TURN_EVENT_TTL_MS;
      const matchingTerminals = recentTurnEvents.filter((entry) =>
        entry.receivedAt >= cutoff
        && entry.event.status !== "started"
        && entry.event.turnId === event.turnId
        && threadKey(entry.event.backend, entry.event.threadId, entry.event.instanceId) === key,
      );
      for (const entry of matchingTerminals) {
        await applyTurnEventToRun(projectKey, runId, entry.event, updatedGate.id);
      }
      return;
    }

    if (event.status === "archived") {
      await evaluateGate(projectKey, runId, "archived");
      return;
    }

    const matchesTurn = Boolean(
      (event.turnId && gate.turnId && event.turnId === gate.turnId)
      || (event.queueEntryId && gate.queueEntryId && event.queueEntryId === gate.queueEntryId)
      || (!gate.turnId && !gate.queueEntryId),
    );
    if (!matchesTurn) return;

    if (event.status === "completed") {
      await evaluateGate(projectKey, runId, "completed");
    } else if (event.status === "failed" || event.status === "interrupted" || event.status === "cancelled") {
      await evaluateGate(projectKey, runId, event.status);
    }
  }

  async function observeTurnEvent(event: ConditionalMergeTurnEvent): Promise<void> {
    ensureHydrated();
    // Always buffer recent turn events so a concurrent armGate awaiting readPolicy
    // or onTransition replays them even when sibling gates are already tracked on the thread.
    bufferRecentTurnEvent(event);
    const thread = threadKey(event.backend, event.threadId, event.instanceId);
    const keys = event.status === "archived" ? [thread] : [`${thread}:unbound`];
    if (event.turnId) keys.push(`${thread}:turn:${event.turnId}`);
    if (event.queueEntryId) keys.push(`${thread}:queue:${event.queueEntryId}`);
    const targets = new Set<Target>();
    for (const key of keys) {
      for (const target of tracked.get(key)?.values() ?? []) targets.add(target);
    }
    for (const target of targets) {
      await applyTurnEventToRun(target.projectKey, target.runId, event, target.gateId);
    }
  }

  function shouldWakeForPrOrReview(gate: FactoryConditionalMergeGate | undefined): boolean {
    if (!gate) return false;
    return gate.status === "waiting_review_and_ci"
      || (gate.status === "waiting_turn" && inFlight.has(gate.id));
  }

  async function observePrEvent(params: { prNumber: number; repository?: string }): Promise<void> {
    const repoLower = params.repository?.trim().toLowerCase();
    const runs = engine.listRunsByPrNumber(params.prNumber, 25, repoLower);
    for (const run of runs) {
      const gate = run.conditionalMergeGate;
      if (!shouldWakeForPrOrReview(gate)) continue;
      if (repoLower && gate!.repository.toLowerCase() !== repoLower) continue;
      await evaluateGate(run.projectKey, run.id);
    }
  }

  async function observeReviewSettled(params: { projectKey?: string; repository?: string; prNumber: number }): Promise<void> {
    const runs = engine.listRunsByPrNumber(params.prNumber, 25, params.repository);
    for (const run of runs) {
      const gate = run.conditionalMergeGate;
      if (!shouldWakeForPrOrReview(gate)) continue;
      if (params.projectKey && run.projectKey !== params.projectKey) continue;
      if (params.repository && gate?.repository.toLowerCase() !== params.repository.toLowerCase()) continue;
      await evaluateGate(run.projectKey, run.id);
    }
  }

  async function observeThreadReviewSettled(params: { instanceId?: string; backend: string; threadId: string }): Promise<void> {
    ensureHydrated();
    const targets = tracked.get(threadKey(params.backend, params.threadId, params.instanceId));
    if (!targets) return;
    for (const target of [...targets.values()]) {
      if (shouldWakeForPrOrReview(readCurrentGate(target.projectKey, target.runId, target.gateId))) {
        await evaluateGate(target.projectKey, target.runId);
      }
    }
  }

  return {
    armGate,
    observePublication,
    observeTurnEvent,
    observePrEvent,
    observeReviewSettled,
    observeThreadReviewSettled,
    evaluateGate,
  };
}
