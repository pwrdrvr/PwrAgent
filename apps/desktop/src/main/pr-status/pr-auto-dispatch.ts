import { createHash, randomUUID } from "node:crypto";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PrAutoDispatchBudgetConfig,
  PrAutoDispatchBudgetStatus,
} from "@pwragent/shared/contracts/settings";
import type {
  PrSummary,
  ThreadPrAutoDispatchEventKind,
  ThreadPrAutoDispatchPending,
} from "@pwragent/shared/contracts/navigation";
import type { PrActivityEvent, PrActivityTone } from "@pwragent/shared/contracts/pr-activity";
import type { SetThreadPrAutoDispatchRequest } from "@pwragent/shared/contracts/agent";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  resolvePullRequestIdentity,
} from "@pwragent/shared/contracts/navigation";
import {
  DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
  DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
  DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
} from "@pwragent/shared/contracts/settings";
import type { PrAutoDispatchStorage } from "@pwragent/owner-core/pr-status-storage";
import type {
  ProviderConcurrencyScheduler,
  ProviderConcurrencyWaitEntry,
} from "@pwragent/owner-core/provider-concurrency-scheduler";
import { formatProviderConcurrencyWaitLabel } from "@pwragent/shared/provider-automation-policy";
import { describePrRepairDecision } from "./pr-activity";
import { isTerminalPullRequest } from "./pr-derivations";

export const MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT = 2;
export const PR_AUTO_DISPATCH_DELAY_MS = 30_000;
export const PR_AUTO_DISPATCH_LEASE_MS = 60_000;
const PR_AUTO_DISPATCH_LEASE_HEARTBEAT_MS = 20_000;
const PR_AUTO_DISPATCH_RESUME_RETRY_MS = 15_000;

/** An Auto-fix preference write, with the value it replaced. */
export type ThreadPrAutoDispatchPreferenceChange =
  Omit<SetThreadPrAutoDispatchRequest, "federationTarget"> & {
    /** Whether Auto-fix was on before this write. */
    previouslyEnabled: boolean;
  };

/**
 * Only an off -> on change is the operator asking for a fresh start. A
 * repeated `enabled: true` (a stale viewer's toggle, a peer re-sending the
 * preference) must not refill the incident's attempts.
 */
export function isPrAutoDispatchTurnedOn(
  change: ThreadPrAutoDispatchPreferenceChange,
): boolean {
  return change.enabled && !change.previouslyEnabled;
}

export type PrAutoDispatchOutcome = {
  threadKey: string;
  status:
    | "scheduled"
    | "dispatched"
    | "gate-off"
    | "not-actionable"
    | "deferred"
    | "stack-held"
    | "missing-head"
    | "disabled"
    | "project-off"
    | "hands-off"
    | "busy"
    | "pending"
    | "duplicate"
    | "attempt-limit"
    | "cancelled"
    | "stale"
    | "failed";
  fingerprint?: string;
  error?: string;
  /** With `hands-off`: why the project keeps this PR from being repaired. */
  handsOff?: string;
  stackHold?: string;
};

type PrAutoDispatchRegistry = {
  submitTurnIfIdle(params: {
    backend: AppServerBackendKind;
    threadId: string;
    input: AppServerTurnInputItem[];
    origin: "automation";
    messageOrigin: AppServerThreadMessageOrigin;
    canAdmit?: () => Promise<boolean>;
  }): Promise<
    | { status: "started"; turnId: string }
    | { status: "busy" }
  >;
};

type Identity = { backend: AppServerBackendKind; threadId: string };

export type MergeConflictDispatch = Identity & {
  prKey: string;
  prNumber: number;
  cwd: string;
  branch: string;
  headSha: string;
  baseRefName: string;
  baseSha: string;
  canAdmit: () => Promise<boolean>;
  isIdle: () => boolean;
  recovery?: {
    decide(definition: Record<string, unknown>, input: unknown, signal: AbortSignal): Promise<{ answers: unknown }>;
    admitTurn(model: string, backend: AppServerBackendKind, fallback?: boolean): Promise<void>;
    verify: (path: string, candidate: string, signal?: AbortSignal) => Promise<void>;
  };
};

type MergeConflictWorkflow = {
  enabled: (identity: Identity) => boolean;
  directory: (identity: Identity) => Promise<string | undefined>;
  isIdle: (identity: Identity) => boolean;
  // Explicit cancellation settles the incident without a repair turn.
  run: (input: MergeConflictDispatch) => Promise<string | null>;
};

export type PrAutoDispatchEvent = {
  conflict?: { baseRefName: string; baseSha: string };
  eventKinds: ThreadPrAutoDispatchEventKind[];
  fingerprint: string;
  headSha: string;
  prKey: string;
};

export class PrAutoDispatchCoordinator {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly slotHeldWakes = new Map<
    string,
    {
      identity: { backend: AppServerBackendKind; threadId: string };
      fingerprint: string;
    }
  >();
  private readonly ownerId = randomUUID();
  private recoveryTimer: NodeJS.Timeout | undefined;
  private resumePromise: Promise<void> | undefined;
  private resumed = false;
  private closed = false;
  private readonly unsubscribeSlotAdmissions?: () => void;

  constructor(
    private readonly options: {
      store: PrAutoDispatchStorage;
      mergeConflictWorkflow?: MergeConflictWorkflow;
      // The operator-selected recovery path consumes the same election, budget
      // and lease as Auto-fix. A stop must never fall through to another wake.
      // `waiting` proves that nothing ran, so the incident can be offered again.
      recovery?: (owner: Identity, pr: PrSummary) =>
        ((canAdmit: () => Promise<boolean>, claimWorkspace: () => Promise<boolean>) =>
          Promise<string | { waiting: string } | undefined>) | undefined;
      // Resolve only on the winning thread. A bound CI workflow replaces the
      // wake for this incident. Its own isolated workers acquire provider slots.
      ciWorkflow?: (owner: Identity, pr: PrSummary) =>
        ((canAdmit: () => Promise<boolean>) => Promise<string | undefined>) | undefined;
      onActivity?: (event: Omit<PrActivityEvent, "id" | "occurredAt">) => void;
      registry: PrAutoDispatchRegistry;
      providerConcurrency?: ProviderConcurrencyScheduler;
      onProviderConcurrencyAdmitted?: (
        listener: (entries: readonly ProviderConcurrencyWaitEntry[]) => void,
      ) => () => void;
      isBackgroundPollingEnabled?: () => boolean;
      isThreadEligible?: (thread: { backend: AppServerBackendKind; threadId: string }) => boolean;
      isThreadEligibleNow?: (thread: { backend: AppServerBackendKind; threadId: string }) => boolean;
      isCurrentWinner?: (thread: { backend: AppServerBackendKind; threadId: string }, pr: PrSummary) => boolean | Promise<boolean>;
      isPrAttached?: (params: {
        backend: AppServerBackendKind;
        threadId: string;
        prKey: string;
      }) => boolean | Promise<boolean>;
      stackHold?: (pr: PrSummary) => string | undefined | Promise<string | undefined>;
      getCurrentPr?: (prKey: string) => PrSummary | undefined;
      /**
       * Whether the thread's project lets Auto-fix act on this kind of
       * incident (Forge Automation). Absent means every kind is allowed.
       * Read at scheduling and again at dispatch, so a repair scheduled
       * before the project changed is cancelled rather than sent.
       */
      allowsEventKind?: (
        identity: { backend: AppServerBackendKind; threadId: string },
        kind: ThreadPrAutoDispatchEventKind,
      ) => boolean;
      /**
       * Why the thread's project keeps this PR from being repaired (a Forge
       * Automation hands-off rule or a Factory hold), or undefined. Read at
       * scheduling, at dispatch and at admission, so a label added after a
       * repair was scheduled cancels it.
       */
      handsOff?: (
        identity: { backend: AppServerBackendKind; threadId: string },
        pr: PrSummary,
      ) => string | undefined;
      /** Learn anything `handsOff` cannot read synchronously. Awaited before a due repair is claimed. */
      refreshHandsOff?: (identity: { backend: AppServerBackendKind; threadId: string }) => Promise<void>;
      /**
       * Optional per-provider automated invocation restriction check. Returns
       * the human-readable refusal reason when PR auto-dispatch is blocked for
       * `backend`, or undefined when allowed.
       */
      providerAutomationBlockedReason?: (
        backend: AppServerBackendKind,
      ) => string | undefined;
      refreshPendingPrs?: (
        pending: ThreadPrAutoDispatchPending[],
      ) => Promise<ReadonlySet<string>>;
      onPendingChanged?: (params: {
        backend: AppServerBackendKind;
        threadId: string;
        pending: ThreadPrAutoDispatchPending | null;
      }) => void | Promise<void>;
      getBudgetConfig?: () => PrAutoDispatchBudgetConfig;
      onBudgetStatusChanged?: (
        status: PrAutoDispatchBudgetStatus,
      ) => void | Promise<void>;
      now?: () => number;
    },
  ) {
    if (this.options.onProviderConcurrencyAdmitted) {
      this.unsubscribeSlotAdmissions = this.options.onProviderConcurrencyAdmitted(
        (entries) => {
          this.handleProviderSlotsAdmitted(entries);
        },
      );
    }
  }

  handleProviderSlotsAdmitted(
    entries: readonly ProviderConcurrencyWaitEntry[],
  ): void {
    for (const entry of entries) {
      const held = this.slotHeldWakes.get(entry.id);
      if (!held) continue;
      this.slotHeldWakes.delete(entry.id);
      if (this.closed) {
        this.options.providerConcurrency?.releaseSlot(
          entry.provider,
          entry.threadKey,
          "cancelled",
        );
        continue;
      }
      void this.dispatchPending(held.identity, held.fingerprint, {
        fromSlotAdmission: true,
      });
    }
  }

  private clearSlotHeldWakes(): void {
    for (const waitId of this.slotHeldWakes.keys()) {
      this.options.providerConcurrency?.cancelWait(waitId);
    }
    this.slotHeldWakes.clear();
  }

  private cancelSlotWaitForThread(
    identity: { backend: AppServerBackendKind; threadId: string },
  ): void {
    const threadKey = this.threadKey(identity);
    for (const [waitId, held] of this.slotHeldWakes.entries()) {
      if (this.threadKey(held.identity) !== threadKey) continue;
      this.slotHeldWakes.delete(waitId);
      this.options.providerConcurrency?.cancelWait(waitId);
    }
  }

  async handleStatusSnapshot(params: {
    pr: PrSummary;
    threadKeys: string[];
    observedAt: number;
    backgroundPollingEnabled: boolean;
    operatorInitiated?: boolean;
  }): Promise<PrAutoDispatchOutcome[]> {
    if (!params.backgroundPollingEnabled) {
      return params.threadKeys.map((threadKey) => ({
        threadKey,
        status: "gate-off",
      }));
    }

    const eventKinds = getPrAutoDispatchEventKinds(params.pr);
    const unfilteredEvent = buildPrAutoDispatchEvent(params.pr);
    const prKey = buildPullRequestStatusKey(params.pr);
    const resolvedKinds = getDefinitivelyResolvedEventKinds(params.pr);
    const outcomes: PrAutoDispatchOutcome[] = [];

    for (const threadKey of params.threadKeys) {
      const identity = parseThreadIdentityKey(threadKey);
      if (!identity) {
        outcomes.push({ threadKey, status: "disabled" });
        continue;
      }
      if (this.options.isThreadEligible?.(identity) === false) continue;

      await this.options.store.resolveThreadPrAutoDispatchIncident({
        ...identity,
        prKey,
        resolvedKinds,
        now: params.observedAt,
      });

      const providerBlocked = this.options.providerAutomationBlockedReason?.(identity.backend);
      if (providerBlocked) {
        const record = await this.options.store
          .getThreadPrAutoDispatchPending(identity);
        if (record?.pending.prKey === prKey) {
          await this.cancelForProject(identity, record.pending, params.observedAt, `Cancelled: ${providerBlocked}`);
        }
        outcomes.push({ threadKey, status: "disabled", error: providerBlocked });
        continue;
      }

      const handsOff = this.options.handsOff?.(identity, params.pr);
      if (handsOff) {
        const record = await this.options.store
          .getThreadPrAutoDispatchPending(identity);
        if (record?.pending.prKey === prKey) {
          await this.cancelForProject(identity, record.pending, params.observedAt, `Cancelled: ${handsOff}`);
        }
        if (eventKinds.length === 0) {
          outcomes.push({ threadKey, status: "not-actionable" });
          continue;
        }
        // Lifting this hold would not release a layer its stack also holds.
        const stackHold = await this.options.stackHold?.(params.pr);
        outcomes.push({ threadKey, status: "hands-off", handsOff, ...(stackHold ? { stackHold } : {}) });
        continue;
      }

      // The project's Forge Automation narrows the incident to the kinds it
      // allows; the fingerprint follows, so dispatch can tell a change.
      const event = unfilteredEvent
        ? this.eventFor(identity, params.pr)
        : undefined;
      if (unfilteredEvent && !event) {
        const record = await this.options.store
          .getThreadPrAutoDispatchPending(identity);
        if (record?.pending.prKey === prKey) {
          await this.cancelForProject(identity, record.pending, params.observedAt);
        }
        outcomes.push({ threadKey, status: "project-off" });
        continue;
      }

      if (!event) {
        const record = await this.options.store
          .getThreadPrAutoDispatchPending(identity);
        const deferred = Boolean(
          record
          && shouldDeferPendingCiFailure(record.pending, params.pr),
        );
        const cancelled = deferred && record
          ? await this.options.store.cancelThreadPrAutoDispatch({
              ...identity,
              fingerprint: record.pending.fingerprint,
              now: params.observedAt,
              status: "deferred",
            })
          : await this.options.store.cancelPendingThreadPrAutoDispatchForPr({
              ...identity,
              prKey,
              now: params.observedAt,
            });
        if (cancelled) {
          this.clearTimer(threadKey);
          await this.notifyPending(identity, null);
        }
        outcomes.push({
          threadKey,
          status: deferred
            ? "deferred"
            : eventKinds.length > 0 ? "missing-head" : "not-actionable",
        });
        continue;
      }

      // An explicit refresh can re-arm cancelled or failed claims. Pending
      // claims still need the live gate to re-arm timers and cover PR watches.
      if (await this.options.store.hasPrAutoFixFingerprintBlockingSchedule({
        prKey: event.prKey,
        fingerprint: event.fingerprint,
        operatorInitiated: params.operatorInitiated,
      })) {
        outcomes.push({ threadKey, status: "duplicate", fingerprint: event.fingerprint });
        continue;
      }
      if (this.options.isThreadEligibleNow?.(identity) === false) continue;
      const stackHold = await this.options.stackHold?.(params.pr);
      if (stackHold) {
        outcomes.push({ threadKey, status: "stack-held", stackHold });
        continue;
      }
      const pending: ThreadPrAutoDispatchPending = {
        fingerprint: event.fingerprint,
        prKey: event.prKey,
        prNumber: params.pr.number,
        ...(params.pr.title ? { prTitle: params.pr.title } : {}),
        prUrl: params.pr.url,
        ...(params.pr.failedCheckUrl
          ? { failedCheckUrl: params.pr.failedCheckUrl }
          : {}),
        headSha: event.headSha,
        eventKinds: event.eventKinds,
        createdAt: params.observedAt,
        scheduledAt: params.observedAt + PR_AUTO_DISPATCH_DELAY_MS,
      };
      const result = await this.options.store.scheduleThreadPrAutoDispatch({
        ...identity,
        pending,
        prompt: buildPrAutoDispatchPrompt({
          event,
          observedAt: params.observedAt,
          pr: params.pr,
        }),
        maxAttempts: MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
        allowCancelledRearm: params.operatorInitiated,
        ...(event.conflict ? { freshConflict: true } : {}),
      });
      outcomes.push({
        threadKey,
        status: result.status,
        fingerprint: event.fingerprint,
      });
      if (result.pending) {
        this.arm(identity, result.pending);
      }
      if (result.status === "scheduled") {
        await this.notifyPending(identity, pending);
      }
    }
    return outcomes;
  }

  dispose(): void {
    this.close();
  }

  async cancelPending(params: {
    backend: AppServerBackendKind;
    threadId: string;
    fingerprint: string;
  }): Promise<boolean> {
    this.cancelSlotWaitForThread(params);
    const cancelled = await this.options.store.cancelThreadPrAutoDispatch({
      ...params,
      now: this.now(),
    });
    if (cancelled) {
      this.clearTimer(this.threadKey(params));
      await this.notifyPending(params, null);
    }
    return cancelled;
  }

  async resetForOperator(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<boolean> {
    this.cancelSlotWaitForThread(params);
    const reset = await this.options.store
      .resetThreadPrAutoDispatchForOperator(params);
    this.clearTimer(this.threadKey(params));
    if (reset) await this.notifyPending(params, null);
    return reset;
  }

  /** Reset the thread's claims and attempts only when Auto-fix turned on. */
  async resetIfTurnedOn(
    change: ThreadPrAutoDispatchPreferenceChange,
  ): Promise<boolean> {
    if (!isPrAutoDispatchTurnedOn(change)) return false;
    return await this.resetForOperator(change);
  }

  async sendPendingNow(params: {
    backend: AppServerBackendKind;
    threadId: string;
    fingerprint: string;
  }): Promise<boolean> {
    if (this.options.isBackgroundPollingEnabled?.() === false) return false;
    const record = await this.options.store.getThreadPrAutoDispatchPending(params);
    if (!record || record.pending.fingerprint !== params.fingerprint) return false;
    this.clearTimer(this.threadKey(params));
    await this.dispatchPending(params, params.fingerprint);
    return true;
  }

  /**
   * Cancel the thread's pending repair when its project no longer allows
   * every kind it would fix. Cancelled as deferred, so the next observation
   * after the project allows it again can schedule a fresh repair.
   */
  async cancelPendingDisallowedByProject(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<boolean> {
    const record = await this.options.store.getThreadPrAutoDispatchPending(params);
    if (!record || !this.projectDisallows(params, record.pending.eventKinds)) {
      return false;
    }
    return await this.cancelForProject(params, record.pending, this.now());
  }

  async cancelAllPendingForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<boolean> {
    this.cancelSlotWaitForThread(params);
    this.clearTimer(this.threadKey(params));
    const record = await this.options.store.getThreadPrAutoDispatchPending(params);
    if (!record) return false;
    return await this.cancelPending({
      ...params,
      fingerprint: record.pending.fingerprint,
    });
  }

  async cancelPendingForPr(params: {
    backend: AppServerBackendKind;
    threadId: string;
    prKey: string;
  }): Promise<boolean> {
    const record = await this.options.store.getThreadPrAutoDispatchPending(params);
    if (!record || record.pending.prKey !== params.prKey) return false;
    return await this.cancelPending({
      backend: params.backend,
      threadId: params.threadId,
      fingerprint: record.pending.fingerprint,
    });
  }

  async resume(refreshEligibility = false): Promise<void> {
    if (refreshEligibility) {
      await this.resumePromise;
      this.resumed = false;
    }
    if (this.closed || this.options.isBackgroundPollingEnabled?.() === false) return;
    if (this.resumed) return;
    if (this.resumePromise) return await this.resumePromise;
    this.resumePromise = this.resumeFromStore()
      .finally(() => {
        this.resumePromise = undefined;
      });
    return await this.resumePromise;
  }

  pause(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.clearSlotHeldWakes();
    this.resumed = false;
  }

  close(): void {
    this.closed = true;
    this.unsubscribeSlotAdmissions?.();
    this.pause();
  }

  private arm(
    identity: { backend: AppServerBackendKind; threadId: string },
    pending: ThreadPrAutoDispatchPending,
  ): void {
    if (this.options.isBackgroundPollingEnabled?.() === false || this.options.isThreadEligible?.(identity) === false) return;
    const threadKey = this.threadKey(identity);
    this.clearTimer(threadKey);
    const timer = setTimeout(() => {
      this.timers.delete(threadKey);
      void this.dispatchPending(identity, pending.fingerprint);
    }, Math.max(0, pending.scheduledAt - this.now()));
    timer.unref?.();
    this.timers.set(threadKey, timer);
  }

  private async dispatchPending(
    identity: { backend: AppServerBackendKind; threadId: string },
    fingerprint: string,
    options?: { fromSlotAdmission?: boolean },
  ): Promise<void> {
    const threadKey = this.threadKey(identity);
    const waitId = `pr-auto-dispatch:${threadKey}:${fingerprint}`;
    let ownsSlot = options?.fromSlotAdmission === true;
    let slotReleaseReason: "cancelled" | "failed" = "cancelled";
    try {
    if (this.closed || this.options.isBackgroundPollingEnabled?.() === false) return;
    const stillEligible = () => this.options.isThreadEligible?.(identity) !== false;
    if (!stillEligible() || this.options.isThreadEligibleNow?.(identity) === false) return;
    const record = await this.options.store.getThreadPrAutoDispatchPending(identity);
    if (!record || record.pending.fingerprint !== fingerprint || !stillEligible()) return;
    if (this.projectDisallows(identity, record.pending.eventKinds)) {
      await this.cancelForProject(identity, record.pending, this.now());
      return;
    }
    const providerBlocked = this.options.providerAutomationBlockedReason?.(identity.backend);
    if (providerBlocked) {
      await this.cancelForProject(identity, record.pending, this.now(), `Cancelled: ${providerBlocked}`);
      return;
    }

    const activity = (
      message: string,
      tone?: PrActivityTone,
      budget?: { delta: number; availableTokens?: number },
    ): void => {
      this.options.onActivity?.({
        category: budget ? "budget" : "repair", source: "Auto-fix",
        threadKeys: [this.threadKey(identity)], prKeys: [record.pending.prKey], message,
        ...(tone ? { tone } : {}),
        ...(budget ? { budget: "repair" as const, ...budget } : {}),
      });
    };
    // The countdown can outlast the reading that scheduled it.
    await this.options.refreshHandsOff?.(identity);
    const attached = (await this.options.isPrAttached?.({
      ...identity,
      prKey: record.pending.prKey,
    })) ?? true;
    if (!stillEligible()) return;
    const currentPr = this.options.getCurrentPr?.(record.pending.prKey);
    if (currentPr && this.options.isCurrentWinner && !await this.options.isCurrentWinner(identity, currentPr)) return;
    if (!stillEligible() || this.options.isThreadEligibleNow?.(identity) === false) return;
    const handsOff = currentPr && this.options.handsOff?.(identity, currentPr);
    if (handsOff) {
      await this.cancelForProject(identity, record.pending, this.now(), `Cancelled: ${handsOff}`);
      return;
    }
    const currentEvent = currentPr
      ? this.eventFor(identity, currentPr)
      : undefined;
    if (
      attached
      && currentPr
      && shouldDeferPendingCiFailure(record.pending, currentPr)
    ) {
      await this.options.store.cancelThreadPrAutoDispatch({
        ...identity,
        fingerprint,
        now: this.now(),
        status: "deferred",
      });
      activity("Waiting for running checks to finish", "warning");
      await this.notifyPending(identity, null);
      return;
    }
    if (
      !attached
      || !currentEvent
      || currentEvent.fingerprint !== fingerprint
    ) {
      await this.options.store.cancelThreadPrAutoDispatch({
        ...identity,
        fingerprint,
        now: this.now(),
        status: "superseded",
      });
      activity("Cancelled: PR detached, resolved, or head changed");
      await this.notifyPending(identity, null);
      return;
    }

    const stackHold = currentPr && await this.options.stackHold?.(currentPr);
    if (stackHold) {
      activity(stackHold, "warning");
      return;
    }

    if (this.closed || !stillEligible()) return;
    // Workflow child turns acquire their own provider slots. Holding a slot
    // for the parent while waiting for those turns can deadlock a cap of one.
    const recovery = currentPr && this.options.recovery?.(identity, currentPr);
    const ciWorkflow = !recovery && currentPr && allowsCiWorkflow(currentPr, currentEvent.eventKinds)
      ? this.options.ciWorkflow?.(identity, currentPr) : undefined;
    const background = Boolean(recovery || currentEvent.conflict || ciWorkflow);
    if (!background && this.options.providerConcurrency && !ownsSlot) {
      const slot = this.options.providerConcurrency.requestSlot({
        id: waitId,
        provider: identity.backend,
        threadKey,
        tier: "background",
      });
      if (slot.decision === "held") {
        this.slotHeldWakes.set(waitId, { identity, fingerprint });
        if (slot.waitState) {
          activity(
            formatProviderConcurrencyWaitLabel({
              provider: identity.backend,
              inFlightCount: slot.waitState.inFlightCount,
              effectiveCap: slot.waitState.effectiveCap,
            }),
            "warning",
          );
        }
        return;
      }
      // Only claim ownership if a brand-new slot was allocated for this thread.
      // When the thread already has an active turn (`slot.acquired === false`),
      // releasing on busy/early return would steal the running turn's slot.
      ownsSlot = slot.acquired;
    }
    this.slotHeldWakes.delete(waitId);

    const now = this.now();
    const begin = await this.options.store.beginThreadPrAutoDispatch({
      ...identity,
      fingerprint,
      leaseExpiresAt: now + PR_AUTO_DISPATCH_LEASE_MS,
      maxAttempts: MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
      now,
      ownerId: this.ownerId,
    });
    if (begin.status !== "ready") {
      activity(describePrRepairDecision(begin.status), "warning");
      // A lock parks the thread for another agent, so its repair is
      // dropped rather than retried once the thread is unlocked.
      if (begin.status === "disabled" || begin.status === "locked") {
        await this.options.store.cancelThreadPrAutoDispatch({
          ...identity,
          fingerprint,
          now,
        });
      }
      if (begin.status !== "stale") {
        await this.notifyPending(identity, null);
      }
      return;
    }

    if (this.options.isBackgroundPollingEnabled?.() === false || !stillEligible()) {
      await this.restoreAfterBusy(identity, fingerprint, now);
      return;
    }

    const reservation = await this.options.store.reserveThreadPrAutoDispatchBudget({
      ...identity,
      config: this.budgetConfig(),
      fingerprint,
      now: this.now(),
      ownerId: this.ownerId,
    });
    activity(reservation.status === "reserved" ? "Used a repair"
      : `Repair blocked: budget ${reservation.status}`,
    reservation.status === "reserved" ? undefined : "warning", {
      delta: reservation.status === "reserved" ? -1 : 0,
      availableTokens: reservation.budget.availableTokens,
    });
    if (reservation.budget.paused) {
      await this.notifyBudgetStatus(reservation.budget);
    }
    if (reservation.status !== "reserved") {
      if (reservation.status !== "stale") {
        await this.options.store.rejectThreadPrAutoDispatchForBudget({
          ...identity,
          fingerprint,
          now: this.now(),
          ownerId: this.ownerId,
        });
        await this.notifyPending(identity, null);
      }
      return;
    }

    // Archive disables Auto-fix permanently for this subscription. It can
    // land during budget reservation, then be followed by restore, so check
    // the persisted setting before routing the reserved event.
    const thread = await this.options.store.getThreadOverlayState(identity);
    if (thread?.prAutoDispatchEnabled !== true || thread.archiveRetentionStartedAt !== undefined || thread.archiveTombstonedAt !== undefined) {
      await this.restoreAfterBusy(identity, fingerprint, this.now());
      await this.notifyPending(identity, null);
      return;
    }

    let admissionHold: string | undefined;
    let admissionHandsOff: string | undefined;
    let admissionWinnerChanged = false;
    const currentAdmissionPr = () => {
      if (background && (this.closed || this.options.isBackgroundPollingEnabled?.() === false)) return;
      if (!stillEligible() || this.options.isThreadEligibleNow?.(identity) === false) return;
      const latest = this.options.getCurrentPr?.(record.pending.prKey);
      const latestEvent = latest && this.eventFor(identity, latest);
      if (!latest || latestEvent?.fingerprint !== fingerprint) return;
      if (background && latest.headRefName !== currentPr?.headRefName) return;
      admissionHandsOff = this.options.handsOff?.(identity, latest);
      return admissionHandsOff ? undefined : latest;
    };
    // Recheck cheap PR policy after reserving. The queue guard reads live
    // stack evidence after attachment preparation, independently of the
    // pre-claim read.
    if (!currentAdmissionPr()) {
      if (admissionHandsOff) {
        await this.cancelForProject(identity, record.pending, this.now(), `Cancelled: ${admissionHandsOff}`, "dispatching");
        return;
      }
      await this.restoreAfterBusy(identity, fingerprint, this.now());
      this.clearTimer(this.threadKey(identity));
      activity("The PR observation changed before repair admission", "warning");
      return;
    }

    let leaseLost = false;
    const ownsLease = async () => {
      const lease = await this.options.store.getThreadPrAutoDispatchLease({ ...identity, fingerprint });
      return !leaseLost && lease?.ownerId === this.ownerId && lease.expiresAt > this.now();
    };
    const canAdmit = async () => {
      const latest = currentAdmissionPr();
      if (!latest) return false;
      const { baseRefName, baseSha } = latest;
      admissionHold = await this.options.stackHold?.(latest);
      if (admissionHold) return false;
      if (this.options.isCurrentWinner && !await this.options.isCurrentWinner(identity, latest)) {
        admissionWinnerChanged = true;
        return false;
      }
      if (background) {
        const owner = await this.options.store.getThreadOverlayState(identity);
        if (!owner?.prAutoDispatchEnabled || owner.lock || owner.archiveRetentionStartedAt !== undefined
          || owner.archiveTombstonedAt !== undefined || this.options.providerAutomationBlockedReason?.(identity.backend)
          || await this.options.isPrAttached?.({ ...identity, prKey: currentEvent.prKey }) === false) return false;
      }
      if (background && !await ownsLease()) return false;
      const current = currentAdmissionPr();
      // The legacy incident fingerprint survives a retarget. Settlement evidence
      // still belongs to the base branch and tip that the stack read saw.
      return Boolean(current && current.baseRefName === baseRefName && current.baseSha === baseSha);
    };
    const stopLeaseHeartbeat = this.startLeaseHeartbeat(identity, fingerprint, () => { leaseLost = true; });
    let submission: Awaited<ReturnType<PrAutoDispatchRegistry["submitTurnIfIdle"]>>
      | { status: "silent"; receipt: string; warning?: boolean }
      | { status: "waiting"; reason: string };
    let conflictFailure = begin.record.conflictFailure;
    try {
      const wakeOwner = () => this.options.registry.submitTurnIfIdle({
        ...identity,
        canAdmit,
        input: [{
          type: "text",
          text: conflictFailure && currentEvent.conflict ? [
            `Merge conflict workflow stopped for ${currentEvent.prKey}.`,
            `Expected head ${normalizeBranch(currentPr?.headRefName)} @ ${currentEvent.headSha}.`,
            `Expected base ${currentEvent.conflict.baseRefName} @ ${currentEvent.conflict.baseSha}.`,
            `Reason: ${conflictFailure}`,
            "Verify the live PR and local state before continuing the repair. Preserve local edits.",
          ].join("\n") : [
            begin.record.prompt,
            `- Automatic attempt: ${begin.attemptCount}/${MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT}`,
          ].join("\n"),
        }],
        origin: "automation",
        messageOrigin: {
          kind: "pwragent",
          prAutomation: {
            kind: "auto-fix",
            prKey: begin.record.pending.prKey,
            prNumber: begin.record.pending.prNumber,
            ...(begin.record.pending.prTitle
              ? { prTitle: begin.record.pending.prTitle }
              : {}),
            ...(begin.record.pending.failedCheckUrl
              ? { failedCheckUrl: begin.record.pending.failedCheckUrl }
              : {}),
            headSha: begin.record.pending.headSha,
            eventKinds: begin.record.pending.eventKinds,
          },
        },
      });
      const workflow = this.options.mergeConflictWorkflow;
      const claimWorkspace = async () => {
        if (!currentPr || !await canAdmit()) return false;
        const workspace = JSON.stringify([currentEvent.prKey.split("#")[0], normalizeBranch(currentPr.headRefName)]);
        return this.options.store.claimMergeConflictWorkflow({
          ...identity, fingerprint, ownerId: this.ownerId, workspace,
        });
      };
      if (recovery) {
        if (begin.record.conflictWorkspace || conflictFailure) {
          submission = { status: "silent", warning: true, receipt: conflictFailure
            ?? "Interrupted conflict publication. Inspect workflow runs and remote head before taking action." };
        } else {
          const receipt = await recovery(canAdmit, claimWorkspace);
          submission = !receipt ? { status: "busy" }
            : typeof receipt === "string" ? { status: "silent", receipt } : { status: "waiting", reason: receipt.waiting };
        }
      } else if (ciWorkflow) {
        const receipt = await ciWorkflow(canAdmit);
        submission = receipt ? { status: "silent", receipt } : { status: "busy" };
      } else if (!currentEvent.conflict || !workflow || conflictFailure) {
        submission = await wakeOwner();
      } else if (begin.record.conflictWorkspace) {
        // A previous process crossed the durable admission boundary. An
        // expired heartbeat cannot prove a push failed, so never run it again.
        conflictFailure = "The previous workflow was interrupted and its push outcome is unknown. Inspect workflow runs and the remote head before taking action.";
        submission = await wakeOwner();
      } else if (!currentPr) {
        submission = { status: "busy" };
      } else {
        const branch = normalizeBranch(currentPr.headRefName);
        const claimed = await claimWorkspace();
        if (!claimed) {
          submission = { status: "busy" };
        } else {
          const { baseRefName, baseSha } = currentEvent.conflict;
          try {
            const cwd = await workflow.directory(identity);
            const blocked = conflictPrerequisite(currentPr, currentEvent.prKey, cwd, branch, baseRefName, baseSha);
            if (blocked || !cwd) throw new Error(blocked);
            const receipt = await workflow.run({
              ...identity, prKey: currentEvent.prKey, prNumber: currentPr.number,
              headSha: currentEvent.headSha, cwd, branch, baseRefName, baseSha,
              canAdmit: async () => {
                if (await workflow.directory(identity) !== cwd || !await canAdmit()) return false;
                const latest = currentAdmissionPr();
                return Boolean(latest && !isForkConflict(latest, currentEvent.prKey));
              },
              isIdle: () => workflow.isIdle(identity),
            });
            submission = { status: "silent", receipt: receipt ?? "Merge conflict workflow cancelled." };
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            conflictFailure = reason.slice(0, 1200) || "Unknown workflow failure";
            activity(`Merge conflict workflow stopped: ${conflictFailure}`, "warning");
            submission = await wakeOwner();
          }
        }
      }
    } catch (error) {
      const completion = await this.options.store.finishThreadPrAutoDispatch({
        ...identity,
        budgetConfig: this.budgetConfig(),
        fingerprint,
        ownerId: this.ownerId,
        refundBudgetReservation: true,
        status: "failed",
        now: this.now(),
      });
      const reason = error instanceof Error ? error.message : String(error);
      activity(`${completion ? "Repair submission failed: repair and attempt refunded" : "Repair submission failed; claim ownership changed"}: ${reason}`,
        "error", completion ? { delta: 1, availableTokens: completion.budget.availableTokens } : undefined);
      if (completion?.budget.paused) {
        await this.notifyBudgetStatus(completion.budget);
      }
      await this.notifyPending(identity, null);
      slotReleaseReason = "failed";
      return;
    } finally {
      stopLeaseHeartbeat();
    }

    if (submission.status === "waiting") {
      // No timer runs meanwhile. The next PR check schedules the incident again once the wait ends.
      if (await this.options.store.refundThreadPrAutoDispatch({
        ...identity, budgetConfig: this.budgetConfig(), fingerprint, ownerId: this.ownerId,
        releaseWorkspace: true, next: { status: "deferred" }, now: this.now(),
      })) {
        this.clearTimer(threadKey);
        activity(submission.reason, "warning", { delta: 1 });
        await this.notifyPending(identity, null);
      }
      return;
    }
    if (submission.status === "busy") {
      // Recovery reads the owner's live setup, which can refuse what the saved policy allowed.
      if (recovery && currentPr) admissionHandsOff ??= this.options.handsOff?.(identity, currentPr);
      // Recovery without a receipt started nothing, even after it claimed the branch.
      const releaseWorkspace = Boolean(recovery);
      if (admissionHandsOff) {
        await this.cancelForProject(identity, record.pending, this.now(), `Cancelled: ${admissionHandsOff}`, "dispatching", releaseWorkspace);
        return;
      }
      if (await this.restoreAfterBusy(identity, fingerprint, this.now(), conflictFailure, releaseWorkspace)) {
        if (admissionHold || admissionWinnerChanged) this.clearTimer(this.threadKey(identity));
        activity(admissionHold ?? (admissionWinnerChanged ? "Auto-fix owner changed: repair refunded"
          : recovery ? "PR Late recovery did not admit this repair: refunded, retrying in 30 seconds"
          : "Thread busy: repair refunded, retrying in 30 seconds"), "warning", { delta: 1 });
      }
      return;
    }
    // Only a started parent turn takes ownership of its provider slot.
    if (submission.status === "started") ownsSlot = false;
    // Submission succeeded. Persistence or notification failures after this
    // boundary must not be reported or refunded as rejected submissions.
    const completion = await this.options.store.finishThreadPrAutoDispatch({
      ...identity,
      budgetConfig: this.budgetConfig(),
      fingerprint,
      ownerId: this.ownerId,
      status: "dispatched",
      now: this.now(),
    });
    if (submission.status === "silent") activity(submission.receipt, submission.warning ? "warning" : "ok");
    else activity(`Repair started (attempt ${begin.attemptCount}/${MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT})`, "active");
    if (completion?.budget.paused) {
      await this.notifyBudgetStatus(completion.budget);
    }
    await this.notifyPending(identity, null);
    } finally {
      if (ownsSlot) {
        this.options.providerConcurrency?.releaseSlot(
          identity.backend,
          threadKey,
          slotReleaseReason,
        );
      }
    }
  }

  private async restoreAfterBusy(
    identity: { backend: AppServerBackendKind; threadId: string },
    fingerprint: string,
    now: number,
    conflictFailure?: string,
    releaseWorkspace = false,
  ): Promise<boolean> {
    const result = await this.options.store.refundThreadPrAutoDispatch({
      ...(conflictFailure ? { conflictFailure } : {}),
      releaseWorkspace,
      ...identity,
      budgetConfig: this.budgetConfig(),
      fingerprint,
      ownerId: this.ownerId,
      next: { status: "pending", scheduledAt: now + PR_AUTO_DISPATCH_DELAY_MS },
      now,
    });
    if (result?.status !== "pending") return false;
    await this.notifyPending(identity, result.pending);
    this.arm(identity, result.pending);
    return true;
  }

  private async resumeFromStore(): Promise<void> {
    const now = this.now();
    const recovery = await this.options.store.recoverOrphanedThreadPrAutoDispatches({
      budgetConfig: this.budgetConfig(),
      now,
      scheduledAt: now + PR_AUTO_DISPATCH_DELAY_MS,
    });
    const readEligible = async () => (await this.options.store.listPendingThreadPrAutoDispatches())
      // Settle commits before navigation publishes the placement change.
      .filter((record) => this.options.isThreadEligible?.(record) !== false
        && this.options.isThreadEligibleNow?.(record) !== false);
    let records = await readEligible();
    let refreshedPrKeys: ReadonlySet<string> | undefined;
    if (records.length > 0 && this.options.refreshPendingPrs) {
      try {
        refreshedPrKeys = await this.options.refreshPendingPrs(
          records.map((record) => record.pending),
        );
        records = await readEligible();
      } catch {
        this.armRecovery(this.now() + PR_AUTO_DISPATCH_RESUME_RETRY_MS);
        return;
      }
    }
    if (this.options.isBackgroundPollingEnabled?.() === false) {
      this.resumed = false;
      return;
    }
    for (const record of records) {
      if (refreshedPrKeys && !refreshedPrKeys.has(record.pending.prKey)) {
        continue;
      }
      this.arm(record, record.pending);
    }
    const skippedRefresh =
      refreshedPrKeys
      && records.some((record) => !refreshedPrKeys.has(record.pending.prKey));
    this.resumed = !skippedRefresh;
    this.armRecovery(
      skippedRefresh
        ? this.now() + PR_AUTO_DISPATCH_RESUME_RETRY_MS
        : recovery.nextLeaseExpiresAt
          ?? this.now() + PR_AUTO_DISPATCH_LEASE_MS,
    );
  }

  private armRecovery(at: number | undefined): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    if (at === undefined || this.options.isBackgroundPollingEnabled?.() === false) {
      return;
    }
    const timer = setTimeout(() => {
      this.recoveryTimer = undefined;
      this.resumed = false;
      void this.resume();
    }, Math.max(0, at - this.now()));
    timer.unref?.();
    this.recoveryTimer = timer;
  }

  private startLeaseHeartbeat(
    identity: { backend: AppServerBackendKind; threadId: string },
    fingerprint: string,
    onLost: () => void,
  ): () => void {
    const timer = setInterval(() => {
      const now = this.now();
      void this.options.store
        .renewThreadPrAutoDispatchLease({
          ...identity,
          fingerprint,
          leaseExpiresAt: now + PR_AUTO_DISPATCH_LEASE_MS,
          now,
          ownerId: this.ownerId,
        })
        .then(renewed => { if (!renewed) onLost(); }, onLost);
    }, PR_AUTO_DISPATCH_LEASE_HEARTBEAT_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private eventFor(identity: Identity, pr: PrSummary): PrAutoDispatchEvent | undefined {
    return buildPrAutoDispatchEvent(pr, this.kindFilter(identity),
      pr.mergeState === "conflicting" && this.options.mergeConflictWorkflow?.enabled(identity));
  }

  private kindFilter(
    identity: { backend: AppServerBackendKind; threadId: string },
  ): ((kind: ThreadPrAutoDispatchEventKind) => boolean) | undefined {
    const allows = this.options.allowsEventKind;
    return allows ? (kind) => allows(identity, kind) : undefined;
  }

  private projectDisallows(
    identity: { backend: AppServerBackendKind; threadId: string },
    eventKinds: readonly ThreadPrAutoDispatchEventKind[],
  ): boolean {
    const allows = this.kindFilter(identity);
    return Boolean(allows && eventKinds.some((kind) => !allows(kind)));
  }

  private async cancelForProject(
    identity: { backend: AppServerBackendKind; threadId: string },
    pending: Pick<ThreadPrAutoDispatchPending, "fingerprint" | "prKey">,
    now: number,
    message = "Cancelled: off in this project's Forge Automation",
    claimStatus: "pending" | "dispatching" = "pending",
    releaseWorkspace = false,
  ): Promise<boolean> {
    // An admission rejection owns a lease. Refunding and deferring it must
    // be one transition so neither another owner nor Send Now can reclaim it.
    const refund = claimStatus === "dispatching"
      ? await this.options.store.refundThreadPrAutoDispatch({
          ...identity,
          releaseWorkspace,
          budgetConfig: this.budgetConfig(),
          fingerprint: pending.fingerprint,
          ownerId: this.ownerId,
          now,
          next: { status: "deferred" },
        })
      : undefined;
    if (refund) {
      this.options.onActivity?.({
        category: "budget",
        source: "Auto-fix",
        threadKeys: [this.threadKey(identity)],
        prKeys: [pending.prKey],
        budget: "repair",
        delta: 1,
        message: "Repair refunded after the project's policy blocked admission",
      });
    }
    const cancelled = claimStatus === "dispatching"
      ? refund?.status === "deferred"
      : await this.options.store.cancelThreadPrAutoDispatch({
          ...identity,
          fingerprint: pending.fingerprint,
          now,
          status: "deferred",
        });
    if (cancelled || claimStatus === "pending") this.clearTimer(this.threadKey(identity));
    if (!cancelled) return false;
    this.options.onActivity?.({
      category: "repair",
      source: "Auto-fix",
      threadKeys: [this.threadKey(identity)],
      prKeys: [pending.prKey],
      tone: "warning",
      message,
    });
    await this.notifyPending(identity, null);
    return true;
  }

  private async notifyPending(
    identity: { backend: AppServerBackendKind; threadId: string },
    pending: ThreadPrAutoDispatchPending | null,
  ): Promise<void> {
    await this.options.onPendingChanged?.({ ...identity, pending });
  }

  private async notifyBudgetStatus(
    status: PrAutoDispatchBudgetStatus,
  ): Promise<void> {
    await this.options.onBudgetStatusChanged?.(status);
  }

  private clearTimer(threadKey: string): void {
    const timer = this.timers.get(threadKey);
    if (timer) clearTimeout(timer);
    this.timers.delete(threadKey);
  }

  private threadKey(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): string {
    return buildThreadIdentityKey(params.backend, params.threadId);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private budgetConfig(): PrAutoDispatchBudgetConfig {
    return this.options.getBudgetConfig?.() ?? {
      capacity: DEFAULT_PR_AUTO_DISPATCH_BUDGET_CAPACITY,
      refillPerMinute: DEFAULT_PR_AUTO_DISPATCH_BUDGET_REFILL_PER_MINUTE,
      pauseWhenEmpty: DEFAULT_PAUSE_PR_AUTO_DISPATCH_WHEN_BUDGET_EMPTY,
    };
  }
}

export function getPrAutoDispatchEventKinds(
  pr: PrSummary,
  workflowEnabled = false,
): ThreadPrAutoDispatchEventKind[] {
  if (isTerminalPullRequest(pr)) return [];
  if (workflowEnabled && pr.mergeState === "conflicting") return ["merge-conflict"];
  const eventKinds: ThreadPrAutoDispatchEventKind[] = [];
  if (pr.checkState === "failing" && !pr.checksStillRunning) {
    eventKinds.push("ci-failure");
  }
  if (pr.mergeState === "conflicting") eventKinds.push("merge-conflict");
  return eventKinds;
}

export function buildPrRepositoryKey(
  host: string,
  owner: string,
  repo: string,
): string {
  return [host, owner, repo]
    .map((part) => part.trim().toLowerCase())
    .join("/");
}

export { pullRequestMatchesRepositoryKey } from "@pwragent/shared/contracts/navigation";

export function allowsCiWorkflow(pr: PrSummary, kinds: readonly ThreadPrAutoDispatchEventKind[]) {
  return pr.mergeState !== "conflicting" && kinds.includes("ci-failure");
}

export function conflictPrerequisite(
  pr: PrSummary, prKey: string, cwd: string | undefined, branch: string, baseRefName: string, baseSha: string,
) {
  if (!cwd || !branch || !baseRefName || !baseSha) {
    return "Missing workspace, PR branch or verified base tip. No rebase attempted.";
  }
  if (isForkConflict(pr, prKey)) return "Fork PR requires manual resolution. No rebase attempted.";
}

function isForkConflict(pr: PrSummary, prKey: string): boolean {
  const source = resolvePullRequestIdentity(pr).sourceRepository;
  return Boolean(source && buildPrRepositoryKey(source.provider, source.org, source.repo) !== prKey.split("#")[0]);
}

export function normalizeBranch(ref: string | undefined): string {
  return ref?.trim().replace(/^refs\/heads\//, "") ?? "";
}

export function buildPrAutoDispatchEvent(
  pr: PrSummary,
  allowsKind?: (kind: ThreadPrAutoDispatchEventKind) => boolean,
  workflowEnabled = false,
): PrAutoDispatchEvent | undefined {
  const eventKinds = getPrAutoDispatchEventKinds(pr, workflowEnabled)
    .filter((kind) => !allowsKind || allowsKind(kind));
  if (eventKinds.length === 0 || !pr.headSha) return undefined;
  const prKey = buildPullRequestStatusKey(pr);
  if (workflowEnabled && eventKinds.includes("merge-conflict")) {
    const headSha = pr.headSha.trim().toLowerCase();
    if (!headSha) return undefined;
    const baseRefName = normalizeBranch(pr.baseRefName);
    const baseSha = pr.baseSha?.trim().toLowerCase() ?? "";
    return {
      eventKinds, prKey, headSha, conflict: { baseRefName, baseSha },
      fingerprint: createHash("sha256")
        .update(JSON.stringify(["conflict-v1", prKey, headSha, baseRefName, baseSha]))
        .digest("hex"),
    };
  }
  const fingerprintPayload = {
    version: 2,
    prKey,
    headSha: pr.headSha,
    eventKinds,
    checkState: eventKinds.includes("ci-failure") ? pr.checkState : undefined,
    mergeState: eventKinds.includes("merge-conflict") ? pr.mergeState : undefined,
  };
  return {
    eventKinds,
    headSha: pr.headSha,
    prKey,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(fingerprintPayload))
      .digest("hex"),
  };
}

function shouldDeferPendingCiFailure(
  pending: ThreadPrAutoDispatchPending,
  pr: PrSummary,
): boolean {
  return (
    !isTerminalPullRequest(pr)
    && pr.checksStillRunning === true
    && pending.prKey === buildPullRequestStatusKey(pr)
    && pending.headSha === pr.headSha
    && pending.eventKinds.includes("ci-failure")
  );
}

function getDefinitivelyResolvedEventKinds(
  pr: PrSummary,
): ThreadPrAutoDispatchEventKind[] {
  const resolved: ThreadPrAutoDispatchEventKind[] = [];
  // Pending/unknown are intentionally not healthy: a repair push normally
  // passes through pending before it can fail, and resetting here would turn
  // the finite attempt budget into an unbounded loop.
  if (pr.checkState === "passing") resolved.push("ci-failure");
  if (pr.mergeState === "mergeable") resolved.push("merge-conflict");
  return resolved;
}

function buildPrAutoDispatchPrompt(params: {
  event: PrAutoDispatchEvent;
  observedAt: number;
  pr: PrSummary;
}): string {
  return [
    "You are the Auto-fix PR repair turn. PwrAgent started this turn so you can repair the attached pull request. No separate agent or repair turn is handling it.",
    "This PwrAgent event makes the current turn a repair turn. A status-tool result and prAutomation.autoFixActive alone never start a repair turn.",
    "If prAutomation.autoFixActive is true, that means this thread owns automatic monitoring. During this turn, it is not a reason to stop or wait for another agent.",
    "Fix only the event kinds listed in this prompt. Do not fix anything else from prior conversation context, including review findings the user did not ask this turn to address.",
    "",
    "Pull request event",
    `- PR: ${params.event.prKey}`,
    `- URL: ${params.pr.url}`,
    `- Title: ${params.pr.title ?? "(untitled)"}`,
    `- Head SHA: ${params.event.headSha}`,
    `- Event kinds: ${params.event.eventKinds.join(", ")}`,
    `- Check state: ${params.pr.checkState ?? "unknown"}`,
    `- Merge state: ${params.pr.mergeState ?? "unknown"}`,
    `- Observed at: ${new Date(params.observedAt).toISOString()}`,
    `- Dedupe fingerprint: ${params.event.fingerprint}`,
    "",
    "Work on the incident now. Verify current provider state, inspect the failed checks or merge conflict, and make only scoped fixes. When a code change is the safe fix, implement it, run relevant validation, commit it, and push it to the attached PR branch. Do not merely report the failure and end the turn. If the condition is external, transient, or has no safe fix, explain that and stop; do not create another retry loop.",
  ].join("\n");
}
