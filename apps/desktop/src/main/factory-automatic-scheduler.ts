import { factoryVerifyRecovery } from "@pwragent/shared/factory-verify-recovery";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  activeFactoryHandback,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  factoryOpenPrAuthority,
  hasFactoryTurnReceipt,
} from "@pwragent/shared/factory-workflow";
import type {
  FactoryAdvanceLocalStepRequestPayload,
  FactoryAdvanceLocalStepResultPayload,
  FactoryLaunchUxActionRequestPayload,
  FactoryLaunchUxActionResultPayload,
  FactoryLaunchUxActionState,
  FactoryLocalDispatchHold,
  FactoryLocalItem,
  FactoryOpenPrAuthority,
  FactoryProjectAutomation,
  FactoryProjectSetupSnapshot,
  FactoryWorkflowCompletedStep,
  FactoryWorkflowRun,
  FactoryWorkflowLogEntry,
  FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";
import { factoryLaunchFailureNotice } from "./factory/factory-launch-failure";
import { FactoryLaunchHeld, quotaOnlyHold } from "./factory/factory-launch-hold";
import type { FactoryLaunchSelection } from "./factory/factory-stopped-turns";

export interface FactoryLaunchReservation {
  kind: "turn" | "review";
  turnId: string;
  /** Captured by the registry. False on replacement or any competing work. */
  ownsReservation: () => boolean;
}

export interface FactoryLaunchInput {
  item: FactoryLocalItem;
  backend: AppServerBackendKind;
  threadId: string;
  projectKey: string;
  ownerProjectKey: string;
  worktreePath: string;
  branch: string;
  headOid: string;
  baseBranch: string;
  baseOid: string;
  step: FactoryWorkflowStep;
  policyKey: string;
  automation: FactoryProjectAutomation;
  codingBudget?: FactoryProjectSetupSnapshot["codingBudget"];
  openPrAuthority: FactoryOpenPrAuthority;
  approved?: boolean;
  claimId: string;
  planDigest: string;
  /** Reconcile a prior admission by claimId. Never repeat an uncertain effect. */
  resume: boolean;
  /** Read only the original claim receipt. The current range no longer authorizes any effect. */
  reconcileOnly?: boolean;
  /** Check immediately before every effect. Rejects if this observation is stale. */
  authorize: () => Promise<void>;
  /** Recheck the local lease and durable claim synchronously after awaited validation. */
  assertClaim?: () => void;
  authorizeReserved?: (reservation: FactoryLaunchReservation) => Promise<void>;
}

export { FactoryLaunchHeld };

export type FactoryLaunchResult =
  /** Nothing was sent. `until` holds the thread, so a daily limit isn't retried on every observation. */
  | { status: "deferred"; reason: string; until?: number; quotaOnly?: true }
  | { status: "running"; uxHold?: string; turnId?: string; detail?: string; attempt?: FactoryWorkflowLogEntry["attempt"] }
  /** `askPerson` keeps a previous range from restarting on its own. */
  | { status: "blocked"; reason: string; askPerson?: boolean }
  | {
    status: "completed";
    evidence: FactoryWorkflowCompletedStep;
    prNumber?: number;
    prUrl?: string;
    /** A signed review repair may itself repeat the investigation on its final head. */
    investigation?: FactoryWorkflowCompletedStep;
    detail?: string;
  };

export interface FactoryLaunchOwner {
  beginBoardSweep?(): (items?: readonly FactoryLocalItem[], failures?: ReadonlySet<string>) => void;
  advance(input: FactoryLaunchInput): Promise<FactoryLaunchResult>;
  /** Compare receipts without dispatching, repairing, resuming a gate or authorizing publication. */
  reuse?(input: FactoryLaunchInput, source: { headOid: string; baseOid: string }): Promise<boolean>;
  uxChildRef?(item: FactoryLocalItem): string | undefined;
  uxHasState?(item: Pick<FactoryLocalItem, "backend" | "threadId" | "branch" | "worktreePath">): boolean;
  uxInspect?(item: FactoryLocalItem): Promise<FactoryLaunchUxActionState | undefined>;
  runUxAction?(
    item: FactoryLocalItem,
    request: FactoryLaunchUxActionRequestPayload,
  ): Promise<FactoryLaunchUxActionResultPayload>;
  readSetup(projectKey: string): Promise<FactoryProjectSetupSnapshot>;
  onTerminal(event: { backend: AppServerBackendKind; threadId: string; turnId: string; status: string }): void;
}

export interface FactoryAutomaticSchedulerPorts {
  owner: FactoryLaunchOwner;
  discover(): Promise<FactoryLocalItem[]>;
  /** Synchronous final lease, activity and grant fence. */
  ready(item: FactoryLocalItem, setup?: FactoryProjectSetupSnapshot, reservation?: FactoryLaunchReservation): boolean;
  /** The operator saw this turn stop and wants Factory to continue. A later turn needs its own decision. */
  acceptStoppedTurn?(item: FactoryLocalItem, turnId: string): void;
  /** A dispatched turn may already occupy the thread when its ID comes back. */
  ownsClaim?(): boolean;
  /** Confirm the checkout and activity. A matching failed turn is settlement-only. Work follows a turn that
   * didn't complete only if the `operator` asks for this step now or accepted that turn. Asking for a new step
   * accepts the turn. Continuing past a gate and retrying Verify both require independent turn consent. */
  confirm(item: FactoryLocalItem, selected: FactoryLaunchSelection,
    reservation?: FactoryLaunchReservation): Promise<void | Extract<FactoryLaunchResult, { status: "blocked" }>>;
  store: {
    get(backend: AppServerBackendKind, threadId: string): FactoryWorkflowRun | undefined;
    compareAndSet(expected: FactoryWorkflowRun | undefined, next: FactoryWorkflowRun): boolean;
  };
  notifyFailure?(notice: NonNullable<ReturnType<typeof factoryLaunchFailureNotice>>): void;
  /** Reconciles active handbacks against drift/enrollment outside launch discovery. */
  reconcileHandbacks?(): Promise<void>;
  failed(error: unknown): void;
  now?: () => number;
}

// These deadlines can become active again after a wall-clock correction,
// even if the durable run is identical to the original observation.
function held(item: FactoryLocalItem, now: number) {
  return (item.snoozedUntil ?? 0) > now || (item.run?.heldUntil ?? 0) > now;
}

const STOPPED_RECHECK_MS = 10 * 60_000;

/** Pausing and resuming change only the hold, its note and the time. */
function sameWork(left: FactoryWorkflowRun | undefined, right: FactoryWorkflowRun) {
  const work = (run: FactoryWorkflowRun) => ({ ...run, heldUntil: undefined, log: undefined, updatedAt: 0 });
  return Boolean(left) && isDeepStrictEqual(work(left!), work(right));
}

function launchStep(item: FactoryLocalItem, now: number, approval?: FactoryAdvanceLocalStepRequestPayload) {
  const { git, disposition, run } = item;
  if (activeFactoryHandback(item)) return;
  if (item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || item.prMode !== "late"
    || item.peer || item.agentRunning || item.detached || !item.branch || item.branch === item.baseBranch
    || !item.worktreePath || !item.headOid || !git.baseTipCommit || !item.policyKey
    || git.dirtyFiles !== 0 || git.untrackedFiles !== 0 || !(Number(git.baseAheadCommitCount) > 0)
    || git.rebaseInProgress || git.conflictedFiles?.length || item.continuation
    || held(item, now)
    || (item.ownerProjectKey && item.ownerProjectKey !== item.projectKey)
    || (approval && (approval.approval?.headOid !== item.headOid || approval.approval.baseOid !== git.baseTipCommit
      || approval.approval.policyKey !== item.policyKey))) return;
  const gate = approval?.override === "continue_gate";
  const paused = disposition.pausedAfter;
  if (gate) {
    if (!paused || run?.running || paused.status !== "done" || paused.stale || paused.step.gate !== "pause"
      || paused.step.id !== approval?.stepId || (paused.step.kind !== "commit" && !run?.done.some((receipt) =>
        receipt.stepId === paused.step.id && receipt.policyKey === item.policyKey
        && receipt.headOid === item.headOid && receipt.baseOid === git.baseTipCommit))) return;
  } else if (!run?.running && (paused || disposition.pillKind === "paused")) return;
  const pending = run?.running?.claim;
  if (run?.running && (!pending || run.workflowId !== item.workflowId)) return;
  // A claim records admission, not continued coverage. At the same range,
  // a missing prerequisite moves the current step back even after a crash.
  const lostPrerequisite = pending && pending.headOid === item.headOid && pending.baseOid === git.baseTipCommit
    && pending.policyKey === item.policyKey && disposition.nextStep?.step.id !== run?.running?.stepId;
  // Verification is read-only. A new admission invalidates its completion CAS.
  const superseded = pending && run?.running?.stepId === "verify"
    && pending.projectKey === item.projectKey && pending.worktreePath === item.worktreePath
    && pending.branch === item.branch
    && (lostPrerequisite || disposition.nextStep?.step.id === "investigate");
  // A new pause blocks fresh work, but Continue needs the prior claim
  // settled first. Retire an obsolete verifier without starting a new one.
  const claim = superseded && !paused ? undefined : pending;
  if (!superseded && claim && run?.running?.stepId === "verify" && (claim.policyKey !== item.policyKey
    || claim.baseOid !== git.baseTipCommit || claim.headOid !== item.headOid || claim.baseBranch !== item.baseBranch)) return;
  const current = claim ? item.plan.find((entry) => entry.step.id === run?.running?.stepId)
    : gate ? paused : disposition.nextStep;
  const reconcileOnly = Boolean(claim && (superseded || claim.policyKey !== item.policyKey || claim.baseBranch !== item.baseBranch
    || lostPrerequisite
    || (current?.step.kind !== "rebase" && claim.baseOid !== git.baseTipCommit)
    // A quota wait before first submission has no turn that could have changed HEAD.
    || (run?.running?.quotaHold && !run.running.turnId && claim.headOid !== item.headOid)
    || (current?.step.kind === "open_pr" && claim.headOid !== item.headOid)));
  // A removed custom prompt still needs a receipt lookup. Never dispatch its old text.
  const step: FactoryWorkflowStep | undefined = current?.step ?? (reconcileOnly && run?.running
    ? { kind: "prompt", id: run.running.stepId, label: "Previous prompt", gate: "auto" } : undefined);
  if (!step || (!reconcileOnly && (current?.phase !== "pre_pr" || step.enabled === false))
    || (!gate && step.kind === "commit") || step.kind === "land_local") return;
  let approved = Boolean(claim?.approved);
  if (claim) {
    if (approval || claim.projectKey !== item.projectKey || claim.worktreePath !== item.worktreePath
      || claim.branch !== item.branch) return;
  } else if (!gate) {
    const failure = run?.failed;
    const failed = failure?.stepId === step.id && (!failure.headOid || failure.headOid === item.headOid)
      && (!failure.baseOid || failure.baseOid === git.baseTipCommit)
      && (!failure.policyKey || failure.policyKey === item.policyKey);
    // A retry is a new claim with its own reservation. It meets the live limits and grants again.
    const retry = approval && failed && current?.status === "blocked" && failure.headOid && failure.baseOid
      && failure.policyKey;
    // Without the operator, a stopped turn is only checked again. The owner refuses until a later one completes.
    if ((!retry && (current?.status !== "current" || failed)) || item.review.status === "running"
      || (!approval && !disposition.auto && !disposition.stoppedTurn)) return;
    if (approval?.override === "skip" && (!retry || step.kind !== "prompt" || step.id === "investigate")) return;
    if (approval) {
      if (approval.stepId !== step.id || (!retry && (step.kind !== "open_pr" || factoryOpenPrAuthority(step) !== "ask"))) return;
      approved = true;
    }
    if (step.kind === "open_pr" && run?.done.some((done) => done.stepId === step.id && done.headOid === item.headOid
      && done.baseOid === git.baseTipCommit && done.policyKey === item.policyKey)) return;
  }
  if (!reconcileOnly && step.kind === "open_pr"
    && (step.draft || (factoryOpenPrAuthority(step) !== "auto_ready"
      && !(approved && factoryOpenPrAuthority(step) === "ask")))) return;
  return {
    // A Verify retry never consents to a stopped turn, even one first discovered by confirm().
    reconcileOnly, resume: Boolean(claim), gate,
    operator: (Boolean(approval) && step.kind !== "verify") || (approved && step.kind === "open_pr"),
    step, approved, headOid: item.headOid, baseOid: git.baseTipCommit,
    policyKey: item.policyKey, branch: item.branch, worktreePath: item.worktreePath,
  };
}

function admission(setup: FactoryProjectSetupSnapshot, item: FactoryLocalItem, step: FactoryWorkflowStep, approved: boolean) {
  const { automation, plan, workflow } = setup;
  const saved = workflow.steps.find((entry) => entry.id === step.id);
  // The owner resolves the snippet into item.plan and binds its text in policyKey.
  const effective = saved?.snippetId && saved.kind === "prompt" ? { ...saved, text: step.text } : saved;
  const granted = setup.projectKey === item.projectKey && setup.tracked && setup.ownership.complete && Boolean(setup.owner.instanceId)
    && setup.eligibleThreadRefs.includes(item.threadRef)
    && setup.localPolicy?.autopilotMode === "semi_auto"
    && (setup.effectiveMode === "semi_auto" || setup.effectiveMode === "enforce")
    && automation.mode === "live" && !automation.paused && !automation.excludedThreadRefs.includes(item.threadRef)
    && (step.kind !== "review" && step.kind !== "prompt" || (Number.isFinite(automation.spendUsd) && automation.spendUsd > 0
      && (setup.codingBudget?.mode === "unlimited"
        || (typeof automation.turnMaxUsd === "number" && Number.isFinite(automation.turnMaxUsd) && automation.turnMaxUsd >= 0))))
    && Boolean(plan.digest) && !plan.holds.length && plan.digest === setup.assignment.attestedPlanDigest
    && workflow.workflowId === item.workflowId && workflow.prMode === item.prMode
    && isDeepStrictEqual(effective, step)
    && (step.kind !== "open_pr" || (setup.openPrAuthority === factoryOpenPrAuthority(step)
      && (setup.openPrAuthority === "auto_ready" || (approved && setup.openPrAuthority === "ask"))));
  if (!granted) return "denied";
  if ((step.kind === "prompt" || step.kind === "review") && setup.codingBudget?.mode === "unlimited"
    && !setup.codingBudget.effectiveUnlimited) return quotaOnlyHold(setup) ? "quota" : "denied";
  return "allowed";
}

function append(run: FactoryWorkflowRun, step: FactoryWorkflowStep, event: FactoryWorkflowLogEntry["event"],
  headOid: string, at: number, detail?: string, attempt?: FactoryWorkflowLogEntry["attempt"]): FactoryWorkflowRun {
  const entry = { stepId: step.id, stepLabel: step.label.slice(0, 80), event, headOid, at,
    ...(detail ? { detail } : {}), ...(attempt ? { attempt } : {}) };
  return { ...run, log: [...(run.log ?? []), entry].slice(-24), updatedAt: at };
}

function publicationReceipt(result: Extract<FactoryLaunchResult, { status: "completed" }>) {
  return {
    ...result.evidence,
    ...(result.prNumber !== undefined ? { prNumber: result.prNumber } : {}),
    ...(result.prUrl ? { prUrl: result.prUrl } : {}),
  };
}

function settle(run: FactoryWorkflowRun, input: FactoryLaunchInput, result: FactoryLaunchResult, at: number) {
  const { step, headOid, baseOid, policyKey } = input;
  if (result.status === "running") {
    const waiting = run.running?.quotaHold;
    if (waiting) run = { ...run, running: { ...run.running!, quotaHold: undefined } };
    if (result.uxHold) {
      if (!waiting && run.running?.uxHold === result.uxHold) return;
      return append({ ...run, running: { ...run.running!, uxHold: result.uxHold } }, step, "note", headOid, at, result.uxHold);
    }
    const hadUxHold = Boolean(run.running?.uxHold);
    if (hadUxHold) run = { ...run, running: { ...run.running!, uxHold: undefined } };
    if (!result.turnId || run.running?.turnId === result.turnId) return waiting || hadUxHold ? run : undefined;
    return append({ ...run, running: { ...run.running!, turnId: result.turnId } }, step, "note", headOid, at,
      result.detail, result.attempt);
  }
  const stopped = { ...run, running: undefined };
  if (result.status === "completed") {
    const { evidence, investigation } = result;
    const valid = evidence.stepId === step.id && evidence.policyKey === policyKey && evidence.headOid && evidence.baseOid
      && (step.kind === "rebase" || evidence.baseOid === baseOid)
      && (step.kind === "prompt" || step.kind === "rebase" || step.kind === "review" || evidence.headOid === headOid)
      && ((step.kind !== "prompt" && step.kind !== "review") || hasFactoryTurnReceipt(run.threadId, evidence))
      && (step.kind !== "review" || (evidence.reviewId?.trim() && evidence.reviewedHeadOid === evidence.headOid))
      && (step.kind !== "verify" || (evidence.reviewedHeadOid === evidence.headOid
        && evidence.verification?.claimId === input.claimId && evidence.verification.signature
        && evidence.verification.commands.length && evidence.verification.commands.every((command) =>
          command.exitCode === 0 && command.outputDigest)))
      && (!investigation || (step.kind === "review" && investigation.stepId === "investigate"
        && hasFactoryTurnReceipt(run.threadId, investigation)
        && investigation.policyKey === policyKey && investigation.headOid === evidence.headOid && investigation.baseOid === baseOid));
    if (valid) {
      const original = run.running!.claim!;
      const moved = step.kind === "rebase" && (evidence.headOid !== original.headOid || evidence.baseOid !== original.baseOid);
      // Refresh must run again after review of the newly observed range.
      const receipts = moved ? [] : investigation ? [investigation, evidence]
        : [step.kind === "open_pr" ? publicationReceipt(result) : evidence];
      const done = run.done.filter((prior) => prior.stepId !== step.id && prior.stepId !== investigation?.stepId);
      return append({ ...stopped, done: [...done, ...receipts], failed: undefined },
        step, "passed", evidence.headOid, at, result.detail);
    }
  }
  const reason = result.status === "blocked" ? result.reason : "The step returned incomplete or stale evidence. Check the turn, commit, base and policy.";
  return append({ ...stopped, failed: { stepId: step.id, headOid, baseOid, policyKey, reason, at } },
    step, "failed", headOid, at, reason);
}

/** One coalesced observation stream. Only the persistent CAS winner may initiate an effect. */
export function createFactoryAutomaticScheduler(ports: FactoryAutomaticSchedulerPorts) {
  const { store, owner, now = Date.now } = ports;
  let disposed = false;
  let requested = false;
  let pending: Promise<void> | undefined;
  const busy = new Set<string>();
  const retries = new Set<Promise<void>>();
  type DenialEntry = FactoryLocalDispatchHold & { headOid?: string; baseOid?: string; policyKey?: string };
  const denials = new Map<string, DenialEntry>();
  const matchingDenial = (item: FactoryLocalItem): FactoryLocalDispatchHold | undefined => {
    const entry = denials.get(item.key);
    if (!entry) return undefined;
    if (entry.headOid !== item.headOid || entry.baseOid !== item.git.baseTipCommit || entry.policyKey !== item.policyKey) {
      return undefined;
    }
    const { stepId, stepLabel, reason, at } = entry;
    return { stepId, stepLabel, reason, at };
  };
  /** Rows already checked behind their current stopped turn. A check lists every thread and asks peers and Git. */
  const refusals = new Map<string, { row: string; at: number }>();
  const read = (item: FactoryLocalItem) => store.get(item.backend, item.threadId);

  function waitForQuota(run: FactoryWorkflowRun, step: FactoryWorkflowStep, headOid: string) {
    const reason = FactoryLaunchHeld.quota().message;
    if (run.running && run.running.quotaHold !== reason) {
      store.compareAndSet(run, append({ ...run, running: { ...run.running, quotaHold: reason } },
        step, "note", headOid, now(), reason));
    }
    return { status: "deferred" as const, reason, quotaOnly: true as const };
  }

  async function advance(item: FactoryLocalItem, approval?: FactoryAdvanceLocalStepRequestPayload, claimedVerify?: () => void) {
    const selection = launchStep(item, now(), approval);
    if (!selection || disposed || busy.has(item.key) || !ports.ready(item) || !isDeepStrictEqual(read(item), item.run)) return;
    const { step, approved, branch, worktreePath, headOid, baseOid, policyKey } = selection;
    const stopped = !approval && !selection.reconcileOnly ? item.disposition.stoppedTurn : undefined;
    const row = stopped && JSON.stringify([stopped.turnId, headOid, baseOid, policyKey, item.lastActivityAt, item.run?.updatedAt]);
    const last = row ? refusals.get(item.key) : undefined;
    // The turn's own event ends the wait. A slower recheck finds a turn that another process ran, or a refusal that passed.
    if (last && last.row === row && now() >= last.at && now() - last.at < STOPPED_RECHECK_MS) return;
    refusals.delete(item.key);
    const { projectKey, backend, threadId, baseBranch } = item;
    busy.add(item.key);
    try {
      const setup = await owner.readSetup(projectKey);
      const planDigest = setup.plan.digest;
      const previous = selection.resume ? item.run?.running?.claim : undefined;
      if (!selection.reconcileOnly) {
        if (previous && previous.planDigest !== planDigest) return;
        const decision = admission(setup, item, step, approved);
        if (decision === "quota" && previous && !disposed && ports.ready(item, setup)) {
          return waitForQuota(item.run!, step, headOid);
        }
        if (decision !== "allowed") {
          const retryReason = !approval?.verifyRetry ? undefined
            : !setup.tracked ? "Track this project on the owner before retrying."
            : !setup.ownership.complete ? "Resolve project ownership in Factory Setup."
            : setup.automation.paused ? "Resume Factory on the owner before retrying."
            : !setup.eligibleThreadRefs.includes(item.threadRef) || setup.automation.excludedThreadRefs.includes(item.threadRef)
              ? "This thread is excluded from the active workflow. Check Factory Setup on the owner."
              : "The active Factory plan no longer allows Verify. Review Factory Setup on the owner.";
          if (denials.size >= 512) denials.clear();
          const reason = retryReason ?? setup.plan.holds[0] ?? setup.ownership.warnings[0] ?? setup.codingBudget?.holdReason
            ?? (setup.automation.paused ? "Automation is paused."
              : "Check the thread, owner, grants and confirmed plan in PR Late setup.");
          denials.set(item.key, {
            headOid: item.headOid,
            baseOid: item.git.baseTipCommit,
            policyKey: item.policyKey,
            stepId: step.id,
            stepLabel: step.label,
            reason,
            at: now(),
          });
          return approval?.verifyRetry ? { status: "blocked" as const, reason } : undefined;
        }
        denials.delete(item.key);
      }
      if (selection.reconcileOnly && (!setup.tracked || !setup.ownership.complete || setup.automation.mode !== "live"
        || setup.automation.paused || !setup.eligibleThreadRefs.includes(item.threadRef)
        || setup.automation.excludedThreadRefs.includes(item.threadRef))) return;
      const failure = await ports.confirm(item, selection).catch((error: unknown) => {
        if (row) {
          if (refusals.size >= 512) refusals.clear();
          refusals.set(item.key, { row, at: now() });
        }
        throw error;
      });
      if (failure && !previous) {
        if (selection.gate) return;
        // Offer Retry at this range too. The failure recorded at an earlier one no longer applies.
        const { backend, threadId, workflowId } = item;
        const base = item.run ?? { backend, threadId, workflowId, done: [], resumedGates: [], updatedAt: now() };
        const at = Math.max(now(), (approval?.verifyRetry?.failedAt ?? -1) + 1);
        store.compareAndSet(item.run, append({ ...base,
          failed: { stepId: step.id, headOid, baseOid, policyKey, reason: failure.reason, at } },
        step, "failed", headOid, at, failure.reason));
        return failure;
      }
      if (disposed || held(item, now()) || !ports.ready(item, setup) || !isDeepStrictEqual(read(item), item.run)) return;
      const claim = previous ?? {
        claimId: randomUUID(), projectKey, worktreePath, branch, baseBranch, headOid, baseOid, policyKey, planDigest, approved,
      };
      let run = item.run;
      if (!previous) {
        // A failed retry at the same range must have a new identity even under a frozen or corrected clock.
        const at = Math.max(now(), (approval?.verifyRetry?.failedAt ?? -1) + 1);
        const base = item.run ?? { backend, threadId, workflowId: item.workflowId, done: [], resumedGates: [], updatedAt: at };
        if (approval?.override === "skip") {
          if (setup.workflow.source !== "customized" || !setup.assignment.override?.steps.some(row =>
            row.kind === "prompt" && row.id === step.id && row.enabled !== false)) return;
          const resumedGates = [...base.resumedGates.filter(entry => entry.stepId !== step.id),
            { stepId: step.id, headOid, baseOid, policyKey, at, skipped: true as const }];
          const skipped = append({ ...base, resumedGates, failed: undefined }, step, "skipped", headOid, at, "Skipped by operator");
          if (!store.compareAndSet(item.run, skipped)) return;
          request();
          return { status: "skipped" as const };
        }
        if (selection.gate) {
          const resumedGates = [...base.resumedGates.filter((entry) => entry.stepId !== step.id),
            { stepId: step.id, headOid, baseOid, policyKey, at }];
          const resumed = append({ ...base, resumedGates }, step, "gate_resumed", headOid, at);
          if (!store.compareAndSet(item.run, resumed)) return;
          request();
          return { status: "gate_resumed" as const };
        }
        // Only the two standard paid phases can follow a proven equivalent change.
        // Keep their source range immutable across arbitrarily many base advances.
        const paid = base.done.filter(row => row.stepId === "investigate" || row.stepId === "review");
        const audit = paid.find(row => row.stepId === "investigate");
        const review = paid.find(row => row.stepId === "review");
        if (owner.reuse && step.id === "investigate" && !base.running
          && base.workflowId === item.workflowId && !item.review.open && paid.length <= 2
          && audit?.baseOid && audit.policyKey === policyKey && hasFactoryTurnReceipt(threadId, audit)
          && (audit.headOid !== headOid || audit.baseOid !== baseOid)
          && (!review || (review.policyKey === policyKey && review.headOid === audit.headOid
            && review.baseOid === audit.baseOid && review.reviewedHeadOid === audit.headOid
            && review.reviewId && hasFactoryTurnReceipt(threadId, review)))
          && item.plan.every(entry => entry.step.kind !== "prompt" || entry.step.id === "investigate")) {
          const source = audit.sourceRange ?? { headOid: audit.headOid, baseOid: audit.baseOid };
          let reusable: boolean;
          try {
            reusable = await owner.reuse({
              ...claim, backend, threadId, item, step, ownerProjectKey: projectKey, automation: setup.automation,
              openPrAuthority: setup.openPrAuthority, resume: false,
              authorize: async () => { throw new Error("Evidence comparison cannot authorize work."); },
            }, source);
          } catch (error) {
            const reason = error instanceof Error ? error.message : "Check prior Factory evidence before retrying.";
            if (!disposed && ports.ready(item, setup)) store.compareAndSet(item.run, append({ ...base,
              failed: { stepId: step.id, headOid, baseOid, policyKey, reason, at },
            }, step, "failed", headOid, at, reason));
            return;
          }
          if (reusable) {
            const current = await owner.readSetup(projectKey);
            if (admission(current, item, step, approved) !== "allowed" || current.revision !== setup.revision
              || current.plan.digest !== planDigest || current.owner.instanceId !== setup.owner.instanceId
              || await ports.confirm(item, selection) || disposed || held(item, now()) || !ports.ready(item, current)) return;
            const done = paid.map(row => ({
              ...row, headOid, baseOid, sourceRange: row.sourceRange ?? { headOid: row.headOid, baseOid: row.baseOid! },
              ...(row.stepId === "review" ? { reviewedHeadOid: headOid } : {}),
            }));
            const next = append({ ...base, done, failed: undefined }, step, "note", headOid, now(),
              "Reused equivalent branch work from " + source.headOid + ". Refresh and verify this exact range.");
            if (store.compareAndSet(item.run, next)) request();
            return;
          }
        }
        // A replacement review invalidates even a same-SHA verification:
        // verification signs the identity of the prerequisite receipts.
        const invalid = new Set(item.plan.slice(item.plan.findIndex((entry) => entry.step.id === step.id))
          .filter((entry) => entry.step.kind !== "open_pr").map((entry) => entry.step.id));
        const next = append({
          ...base, workflowId: item.workflowId,
          done: base.done.filter((receipt) => !invalid.has(receipt.stepId)),
          running: { stepId: step.id, startedAt: at, claim },
        }, step, "started", headOid, at);
        if (next.failed?.stepId === step.id) delete next.failed;
        if (!store.compareAndSet(item.run, next)) return;
        run = next;
        claimedVerify?.();
      }
      if (!run || !isDeepStrictEqual(run, read(item))) return;
      const claimed = run;
      let waiting: FactoryLaunchHeld | undefined;
      const assertClaim = (live: FactoryProjectSetupSnapshot, reservation?: FactoryLaunchReservation) => {
        const latest = read(item);
        if (held({ ...item, run: latest }, now())) {
          waiting = new FactoryLaunchHeld("Factory was paused during this step.");
          throw waiting;
        }
        if (disposed || !ports.ready(item, live, reservation) || !sameWork(latest, claimed)) {
          throw new Error("The thread or its Factory claim changed. Refresh the workflow.");
        }
      };
      const authorize = async (reservation?: FactoryLaunchReservation) => {
        try {
          await authorizeStep(reservation);
        } catch (error) {
          if (error instanceof FactoryLaunchHeld) waiting = error;
          throw error;
        }
      };
      const authorizeStep = async (reservation?: FactoryLaunchReservation) => {
        if (selection.reconcileOnly) throw new Error("Only receipt reconciliation is permitted for a previous range.");
        const checkReservation = () => {
          if (!reservation) return;
          const exact = reservation.kind === "review"
            ? step.kind === "review" && reservation.turnId === claim.claimId
            : reservation.kind === "turn" && (step.kind === "prompt" || step.kind === "review")
              && reservation.turnId === `pending:${threadId}`;
          if (backend !== "codex" || !exact || !reservation.ownsReservation()) {
            throw new Error("Factory dispatch reservation changed.");
          }
        };
        checkReservation();
        const live = await owner.readSetup(projectKey);
        checkReservation();
        const decision = admission(live, item, step, approved);
        if (decision === "denied" || live.plan.digest !== planDigest || live.owner.instanceId !== setup.owner.instanceId) {
          throw new Error("Factory ownership, plan or grant changed. Refresh the project.");
        }
        if (step.kind === "prompt" || step.kind === "review") {
          if (decision === "quota" && setup.codingBudget?.effectiveUnlimited) throw FactoryLaunchHeld.quota();
          if (decision !== "allowed" || Boolean(live.codingBudget?.effectiveUnlimited) !== Boolean(setup.codingBudget?.effectiveUnlimited)) {
            throw new Error(live.codingBudget?.holdReason ?? "Factory coding budget authority changed.");
          }
        }
        // Still allowed, but planned from older settings, such as a daily limit that was just raised.
        if (live.revision !== setup.revision) throw new FactoryLaunchHeld("Project settings changed during this step.");
        const blocked = await ports.confirm(item, selection, reservation);
        if (blocked) throw new Error(blocked.reason);
        checkReservation();
        assertClaim(live, reservation);
      };
      const input: FactoryLaunchInput = {
        item: { ...item, run }, backend, threadId, projectKey, ownerProjectKey: projectKey, baseBranch,
        step, approved, branch, worktreePath, headOid, baseOid, policyKey, reconcileOnly: selection.reconcileOnly,
        automation: setup.automation, codingBudget: setup.codingBudget, openPrAuthority: setup.openPrAuthority, planDigest,
        claimId: claim.claimId, resume: Boolean(previous),
        assertClaim: () => assertClaim(setup),
        authorize: () => authorize(), authorizeReserved: (reservation) => authorize(reservation),
      };
      const result = failure || (selection.reconcileOnly && step.kind === "verify"
        ? { status: "blocked" as const, reason: "The verified range changed." }
        : await owner.advance(input));
      // A lost acknowledgement is uncertain. Leave the claim intact for the adapter to reconcile.
      if (disposed || !(ports.ownsClaim?.() ?? ports.ready(item))) return;
      if (result.status === "blocked" && waiting && step.kind === "verify") {
        // Verification only reads. Run it again once the pause ends or with the new settings.
        store.compareAndSet(run, append({ ...run, running: undefined }, step, "note", headOid, now(), waiting.message));
        return { status: "deferred" as const, reason: waiting.message };
      }
      if (result.status === "deferred") {
        // Only a fresh, positively unsubmitted provider step can relinquish
        // its claim. Never discard a previous turn or retry an uncertain effect.
        // A held review keeps the claim that owns its earlier turns.
        const fresh = !previous && (step.kind === "prompt" || step.kind === "review");
        // Losing this write to a pause or resume is safe. A claim that never started is offered again.
        if (result.quotaOnly) return waitForQuota(run, step, headOid);
        if (fresh || result.until !== undefined) {
          store.compareAndSet(run, append({
            ...run, ...(fresh ? { running: undefined } : {}), ...(result.until !== undefined ? { heldUntil: result.until } : {}),
          }, step, "note", headOid, now(), result.reason));
        }
        return result;
      }
      if (selection.reconcileOnly) {
        if (result.status === "running") return result;
        if (result.status === "blocked" && result.askPerson) {
          // Earlier receipts don't cover this range, so the failure belongs to its first unfinished step.
          const next = item.plan.find((entry) => entry.step.kind !== "commit" && entry.step.enabled !== false && entry.status !== "done")?.step ?? step;
          store.compareAndSet(run, append({ ...run, running: undefined,
            failed: { stepId: next.id, headOid, baseOid, policyKey, reason: result.reason, at: now() } },
          next, "failed", headOid, now(), result.reason));
          return result;
        }
        const done = step.kind === "open_pr" && result.status === "completed" && result.evidence.stepId === step.id
          && result.evidence.policyKey === claim.policyKey && result.evidence.headOid === claim.headOid
          && result.evidence.baseOid === claim.baseOid ? [...run.done, publicationReceipt(result)] : run.done;
        const retired = append({ ...run, done, running: undefined }, step, "note", claim.headOid, now(),
          "Previous range settled. Checking the current commits and policy.");
        if (store.compareAndSet(run, retired)) request();
        return;
      }
      const next = settle(run, input, result, Math.max(now(), claimed.running!.startedAt));
      if (next && !store.compareAndSet(run, next)) return;
      // Only the settlement winner can announce a failure. Delivery is a
      // passive, claim-keyed reminder and never affects admission or retry.
      if (next?.failed?.stepId === step.id && !next.running && ports.notifyFailure) {
        const notice = factoryLaunchFailureNotice({ ...item, run: next }, claim.claimId);
        if (notice) {
          try { ports.notifyFailure(notice); }
          catch (error) { ports.failed(error); }
        }
      }
      if (result.status === "completed" && !next?.failed && step.kind !== "open_pr") request();
      return next?.failed ? { status: "blocked" as const, reason: next.failed.reason } : result;
    } finally {
      busy.delete(item.key);
    }
  }

  async function sweep() {
    while (requested && !disposed) {
      requested = false;
      const finish = ports.owner.beginBoardSweep?.();
      try {
        if (ports.reconcileHandbacks) {
          try { await ports.reconcileHandbacks(); }
          catch (error) { ports.failed(error); }
        }
        const failures = new Set<string>();
        const items = await ports.discover();
        for (const item of items) {
          if (disposed) return;
          try { await advance(item); }
          catch (error) {
            failures.add(item.projectKey);
            ports.failed(error);
          }
        }
        if (!disposed) finish?.(items, failures);
      } catch (error) {
        finish?.();
        ports.failed(error);
      }
    }
  }

  function request() {
    if (disposed) return;
    requested = true;
    pending ??= Promise.resolve().then(sweep).finally(() => {
      pending = undefined;
      if (requested) request();
    });
  }

  return {
    request,
    lastDenial: (item: FactoryLocalItem) => matchingDenial(item)?.reason,
    lastDispatchHold: (item: FactoryLocalItem) => matchingDenial(item),
    isBusy: (itemKey: string) => busy.has(itemKey),
    async drain() {
      while (pending || retries.size) await Promise.all([pending, ...retries]);
    },
    dispose() { disposed = true; requested = false; },
    async approve(payload: FactoryAdvanceLocalStepRequestPayload): Promise<FactoryAdvanceLocalStepResultPayload> {
      if (!payload.approval || payload.instanceId || payload.ownerProjectKey && payload.ownerProjectKey !== payload.projectKey
        || (payload.override && payload.override !== "continue_gate" && payload.override !== "skip") || payload.draft || disposed) throw new Error("A local operator approval is required.");
      const find = async () => (await ports.discover()).find((entry) => entry.projectKey === payload.projectKey
        && entry.backend === payload.backend && entry.threadId === payload.threadId);
      let item = await find();
      if (!item) throw new Error("Approval is stale or the thread is no longer eligible. Refresh Factory.");
      if (activeFactoryHandback(item)) {
        throw new Error("Publication is handed to the thread. Return it to PR Late first.");
      }
      const stopped = item.disposition.stoppedTurn;
      if (stopped && payload.override === "skip") throw new Error("Resolve the stopped turn before skipping a prompt.");
      const { stoppedTurnId } = payload.approval;
      if (stoppedTurnId !== undefined || (stopped && item.disposition.nextStep?.step.kind === "verify"
        && item.disposition.nextStep.status === "blocked")) {
        const next = item.disposition.nextStep;
        if (!stopped || stoppedTurnId !== stopped.turnId || payload.verifyRetry || payload.override
          || next?.step.kind !== "verify" || next.status !== "blocked" || next.step.id !== payload.stepId
          || payload.approval.headOid !== item.headOid || payload.approval.baseOid !== item.git.baseTipCommit
          || payload.approval.policyKey !== item.policyKey || !ports.acceptStoppedTurn
          || !ports.ready(item) || !isDeepStrictEqual(read(item), item.run)) {
          throw new Error("Review the latest stopped turn in Factory on the owner before retrying Verify.");
        }
        ports.acceptStoppedTurn(item, stopped.turnId);
        return { ok: true, action: "turn_accepted" };
      }
      if (payload.verifyRetry) {
        const selected = item;
        const recovery = factoryVerifyRecovery(selected, now());
        if (payload.override || !recovery?.retry || payload.stepId !== recovery.retry.stepId
          || !isDeepStrictEqual(payload.verifyRetry, recovery.retry.verifyRetry)) {
          throw new Error(recovery && !recovery.retry ? recovery.detail : "Verify attempt changed. Refresh Factory.");
        }
        // Verification may exceed the transport deadline. Acknowledge only after durable admission.
        return new Promise((resolve, reject) => {
          let admitted = false;
          const task = advance(selected, payload, () => {
            admitted = true;
            resolve({ ok: true, action: "verifying" });
          }).then(result => {
            if (!admitted) reject(new Error(result?.status === "blocked" || result?.status === "deferred"
              ? result.reason : "Verify is busy or no longer eligible. Refresh Factory and check project setup."));
          }, error => {
            if (admitted) ports.failed(error);
            else reject(error);
          }).finally(() => retries.delete(task));
          retries.add(task);
        });
      }
      if (stopped && !payload.override) {
        const { approval, stepId } = payload;
        if (item.disposition.nextStep?.step.id !== stepId || approval.headOid !== item.headOid
          || approval.baseOid !== item.git.baseTipCommit || approval.policyKey !== item.policyKey) {
          throw new Error("Approval is stale or the thread is no longer eligible. Refresh Factory.");
        }
        ports.acceptStoppedTurn?.(item, stopped.turnId);
        item = await find() ?? item;
      }
      const result = await advance(item, stopped ? undefined : payload);
      // A step that was already claimed can settle without anything left to report. A check that was
      // already running can also hold or claim the step. The accepted turn lets the next check start it.
      if (!result && stopped && (item.run?.running || read(item)?.running || busy.has(item.key))) {
        request();
        return { ok: true, action: "step_started" };
      }
      if (!result) throw new Error("Approval is stale or the thread is no longer eligible. Refresh Factory.");
      if (result.status === "blocked" || result.status === "deferred") throw new Error(result.reason);
      if (result.status === "gate_resumed" || result.status === "skipped") return { ok: true, action: result.status };
      if (payload.stepId === "verify") return { ok: true, action: result.status === "running" ? "verifying" : "verified_locally" };
      if (item.plan.find((entry) => entry.step.id === payload.stepId)?.step.kind !== "open_pr") return { ok: true, action: "step_started" };
      if (result.status === "running") return { ok: true, action: "opening_pr" };
      return {
        ok: true, action: "opened_pr",
        ...(result.prNumber !== undefined ? { prNumber: result.prNumber } : {}),
        ...(result.prUrl ? { prUrl: result.prUrl } : {}),
      };
    },
  };
}
