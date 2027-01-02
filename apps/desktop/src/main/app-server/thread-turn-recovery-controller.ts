import type { BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  DEFAULT_DESKTOP_TURN_RECOVERY_SETTINGS,
  selectUsageLimitResetAt,
  type AppServerThreadTurnRecoveryStatus,
  type DesktopTurnRecoverySettings,
  type ThreadTurnRecoveryAction,
} from "@pwragent/shared/turn-recovery";
import {
  INITIAL_TURN_RECOVERY_STATE,
  projectTurnRecoveryStatus,
  stepTurnRecovery,
  type TurnRecoveryCommand,
  type TurnRecoveryContext,
  type TurnRecoveryInput,
  type TurnRecoveryPolicy,
  type TurnRecoveryState,
} from "@pwragent/owner-core/turn-recovery-lifecycle";
import { classifyTurnFailure } from "@pwragent/owner-core/turn-failure-classifier";
import { ThreadTurnQueueDispatchDeferred } from "@pwragent/owner-core/thread-turn-queue";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export const TURN_RECOVERY_ORIGIN: AppServerThreadMessageOrigin = {
  kind: "pwragent",
  systemReason: "turn-recovery",
};

export const TURN_RECOVERY_MANUAL_ORIGIN: AppServerThreadMessageOrigin = {
  kind: "pwragent",
  systemReason: "turn-recovery",
  operatorApproved: true,
};

export type TurnRecoveryDispatchResult =
  | { status: "started"; turnId?: string }
  | { status: "busy"; retryAfterMs?: number };

export type ThreadTurnRecoveryControlResult = {
  status: AppServerThreadTurnRecoveryStatus | null;
  dispatched?: boolean;
  turnId?: string;
};

export type ThreadTurnRecoveryHost = {
  onEvent(listener: (event: AgentEvent) => void | Promise<void>): () => void;
  resolveSettings(): DesktopTurnRecoverySettings;
  resolveBackendRateLimits(backend: AppServerBackendKind): readonly BackendRateLimitSummary[] | undefined;
  resolveThreadModel(params: { backend: AppServerBackendKind; threadId: string }): Promise<string | undefined>;
  resolveThreadContext(params: {
    backend: AppServerBackendKind;
    threadId: string;
    ended?: boolean;
  }): Promise<TurnRecoveryContext> | TurnRecoveryContext;
  dispatchRecovery(params: {
    /** The failed turn whose work the recovery carries on, when it was named. */
    failedTurnId?: string;
    backend: AppServerBackendKind;
    threadId: string;
    promptText: string;
    manual: boolean;
  }): Promise<TurnRecoveryDispatchResult>;
  publish(event: AgentEvent): Promise<void>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

type ThreadEntry = {
  backend: AppServerBackendKind;
  threadId: string;
  state: TurnRecoveryState;
  chain: Promise<void>;
  timer?: unknown;
  scheduledFor?: number;
  published?: string;
  lastModel?: string;
  modelResolved?: boolean;
  pendingRateLimitRefresh?: boolean;
};

type Notification<M extends AppServerNotification["method"]> = Extract<AppServerNotification, { method: M }>;

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Watches local threads for rate-limit and transient turn failures, schedules
 * bounded in-memory continuations/retries via `stepTurnRecovery`, and executes
 * dispatches through `ThreadTurnQueue`.
 *
 * State lives purely in memory (zero per-tick or timer SQLite commits; clean
 * slate on restart). Status changes publish `thread/turnRecovery/updated` so
 * local renderers and federated viewers stay synchronized.
 */
export class ThreadTurnRecoveryController {
  private readonly threads = new Map<string, ThreadEntry>();
  private unsubscribe?: () => void;
  private disposed = false;

  constructor(private readonly host: ThreadTurnRecoveryHost) {}

  start(): void {
    if (this.unsubscribe || this.disposed) return;
    this.unsubscribe = this.host.onEvent((event) => this.observeTurnRecoveryEvent(event));
  }

  private observeTurnRecoveryEvent(event: AgentEvent): void {
    this.observe(event);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const entry of this.threads.values()) {
      this.clearTimer(entry);
    }
    this.threads.clear();
  }

  /** Test seam: internal lifecycle state for one thread. */
  stateFor(backend: AppServerBackendKind, threadId: string): TurnRecoveryState | undefined {
    return this.threads.get(this.key(backend, threadId))?.state;
  }

  readStatus(
    backend: AppServerBackendKind,
    threadId: string,
  ): AppServerThreadTurnRecoveryStatus | undefined {
    const entry = this.threads.get(this.key(backend, threadId));
    return entry ? projectTurnRecoveryStatus(threadId, entry.state) : undefined;
  }

  /** Resolves once every queued input across tracked threads has settled. */
  async idle(): Promise<void> {
    await Promise.all([...this.threads.values()].map((entry) => entry.chain));
  }

  /** Disarms any pending recovery immediately when an operator replies or cancels. */
  observeOperatorActivity(params: { backend: AppServerBackendKind; threadId: string }): void {
    if (this.disposed) return;
    this.enqueueKnown(params.backend, params.threadId, (entry) =>
      this.apply(entry, { kind: "operator-message" }),
    );
  }

  /** Applies patched settings changes to any tracked threads affected by the patch. */
  observeSettingsChanged(patch?: Partial<DesktopTurnRecoverySettings>): void {
    if (this.disposed) return;
    const effective = patch ?? this.readSettings();
    if (effective.transientErrorAutoRetry !== false && effective.rateLimitAutoContinue !== false) {
      return;
    }
    for (const entry of this.threads.values()) {
      this.enqueueKnown(entry.backend, entry.threadId, (target) => {
        const current = this.readSettings();
        const policy: Partial<DesktopTurnRecoverySettings> = {};
        if (effective.transientErrorAutoRetry === false && !current.transientErrorAutoRetry) {
          policy.transientErrorAutoRetry = false;
        }
        if (effective.rateLimitAutoContinue === false && !current.rateLimitAutoContinue) {
          policy.rateLimitAutoContinue = false;
        }
        if (policy.transientErrorAutoRetry !== false && policy.rateLimitAutoContinue !== false) {
          return;
        }
        return this.apply(target, { kind: "policy-updated", policy });
      });
    }
  }

  /** Handles an operator control action (`retry-now`, `cancel`, `arm`, `disarm`). */
  async control(params: {
    backend: AppServerBackendKind;
    threadId: string;
    action: ThreadTurnRecoveryAction;
  }): Promise<ThreadTurnRecoveryControlResult> {
    if (this.disposed) return { status: null };
    const existing = this.threads.get(this.key(params.backend, params.threadId));
    if (!existing) return { status: null };

    let result: ThreadTurnRecoveryControlResult = { status: null };
    let controlError: string | undefined;
    await this.enqueueAsync(params.backend, params.threadId, async (entry) => {
      switch (params.action) {
        case "cancel":
          await this.apply(entry, { kind: "cancel" });
          break;
        case "disarm":
          await this.apply(entry, { kind: "disarm" });
          break;
        case "arm": {
          const context = await this.safeContext(entry);
          if (this.disposed) return;
          const dispatched = await this.apply(entry, { kind: "arm", now: this.now(), context });
          if (this.disposed) return;
          if (dispatched?.error) {
            controlError = dispatched.error;
            return;
          }
          result = {
            status: projectTurnRecoveryStatus(entry.threadId, entry.state) ?? null,
            ...(dispatched
              ? { dispatched: true, ...(dispatched.turnId ? { turnId: dispatched.turnId } : {}) }
              : {}),
          };
          return;
        }
        case "retry-now": {
          const context = await this.safeContext(entry);
          if (this.disposed) return;
          if (context.turnRunning) {
            controlError = "Cannot retry while a turn is already running.";
            return;
          }
          const dispatched = await this.apply(entry, { kind: "retry-now", now: this.now(), context });
          if (this.disposed) return;
          if (dispatched?.error) {
            controlError = dispatched.error;
            return;
          }
          result = {
            status: projectTurnRecoveryStatus(entry.threadId, entry.state) ?? null,
            ...(dispatched ? { dispatched: true, ...(dispatched.turnId ? { turnId: dispatched.turnId } : {}) } : {}),
          };
          return;
        }
      }
      if (this.disposed) return;
      result = {
        status: projectTurnRecoveryStatus(entry.threadId, entry.state) ?? null,
      };
    });
    if (controlError) {
      throw new Error(controlError);
    }
    return result;
  }

  observe(event: AgentEvent): void {
    if (this.disposed) return;
    // Only the owner recovers its own threads; remote relayed events belong to peers.
    if (event.federationTarget?.scope === "remote") return;
    const notification = event.notification;
    if (notification.method === "thread/turnRecovery/updated") return;

    if (
      notification.method === "account/rateLimits/updated"
      || notification.method === "backend/providerStatus/updated"
    ) {
      this.observeBackendRateLimitsUpdated(event.backend);
      return;
    }

    const params = readRecord(notification.params);
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;

    switch (notification.method) {
      case "turn/failed": {
        const failed = (notification as Notification<"turn/failed">).params;
        const turnId = failed.turnId ?? failed.turn?.id;
        const turnError = failed.turn?.error;
        this.enqueue(event.backend, threadId, async (entry) => {
          const model = await this.safeResolveModel(entry);
          if (this.disposed) return;
          const context = await this.safeContext(entry, { ended: true });
          if (this.disposed) return;
          const now = this.now();
          const rateLimits = this.host.resolveBackendRateLimits(entry.backend);
          const failure = classifyTurnFailure({
            backend: entry.backend,
            message: turnError?.message ?? "Turn failed.",
            now,
            ...(model ? { model } : {}),
            ...(turnError?.codexErrorInfo !== undefined ? { codexErrorInfo: turnError.codexErrorInfo } : {}),
            ...(turnError?.httpStatusCode !== undefined ? { httpStatusCode: turnError.httpStatusCode } : {}),
            ...(turnError?.errorCode !== undefined ? { errorCode: turnError.errorCode } : {}),
            ...(turnError?.recovery ? { recovery: turnError.recovery } : {}),
            ...(turnError?.block ? { block: turnError.block } : {}),
            ...(turnError?.quotaHeldUntil !== undefined ? { quotaHeldUntil: turnError.quotaHeldUntil } : {}),
            ...(turnError?.rateLimitResetAt !== undefined ? { rateLimitResetAt: turnError.rateLimitResetAt } : {}),
            ...(rateLimits ? { rateLimits } : {}),
          });
          await this.apply(entry, {
            kind: "turn-failed",
            failure,
            ...(turnId ? { turnId } : {}),
            now,
            jitter: this.random(),
            context,
          });
        });
        return;
      }

      case "turn/started": {
        const started = (notification as Notification<"turn/started">).params;
        const turnId = started.turn?.id ?? started.turnId;
        this.enqueueKnown(event.backend, threadId, async (entry) => {
          // A new turn can run on a different model, so allow model cache refresh.
          entry.modelResolved = false;
          const isRecoveryTurn =
            entry.state.phase === "dispatching"
            || (entry.state.streak !== undefined
              && (entry.state.streak.activeRecoveryTurnId === undefined
                || (turnId !== undefined && entry.state.streak.activeRecoveryTurnId === turnId)));
          await this.apply(entry, {
            kind: "turn-started",
            ...(turnId ? { turnId } : {}),
            isRecoveryTurn,
          });
        });
        return;
      }

      case "turn/completed": {
        const completed = (notification as Notification<"turn/completed">).params;
        const turnId = completed.turnId ?? completed.turn?.id;
        this.enqueueKnown(event.backend, threadId, (entry) =>
          this.apply(entry, { kind: "turn-completed", ...(turnId ? { turnId } : {}) }),
        );
        return;
      }

      case "turn/cancelled": {
        const cancelled = (notification as Notification<"turn/cancelled">).params;
        const turnId = cancelled.turnId ?? cancelled.turn?.id;
        this.enqueueKnown(event.backend, threadId, (entry) =>
          this.apply(entry, { kind: "turn-cancelled", ...(turnId ? { turnId } : {}) }),
        );
        return;
      }

      case "thread/archived":
        this.enqueueKnown(event.backend, threadId, (entry) =>
          this.apply(entry, { kind: "archive" }),
        );
        return;

      case "thread/settled/updated": {
        const settled = (notification as Notification<"thread/settled/updated">).params;
        if (settled.settledAt === undefined) return;
        const ids = settled.threadIds && settled.threadIds.length > 0
          ? settled.threadIds
          : [settled.threadId];
        for (const id of ids) {
          this.enqueueKnown(event.backend, id, (entry) =>
            this.apply(entry, { kind: "settle" }),
          );
        }
        return;
      }

      case "thread/lock/updated": {
        const lockParams = (notification as Notification<"thread/lock/updated">).params;
        if (!lockParams.lock) return;
        this.enqueueKnown(event.backend, threadId, (entry) =>
          this.apply(entry, { kind: "cancel" }),
        );
        return;
      }
    }
  }

  private observeBackendRateLimitsUpdated(backend: AppServerBackendKind): void {
    const initial = this.host.resolveBackendRateLimits(backend);
    if (!initial || initial.length === 0) return;
    for (const entry of this.threads.values()) {
      if (entry.backend !== backend) continue;
      if (
        (entry.state.phase !== "armed" && entry.state.phase !== "offered")
        || entry.state.mode !== "rate-limit"
      ) {
        continue;
      }
      // Coalesce burst rate-limit notifications per thread so E events across T
      // threads execute O(T) refreshes instead of O(E × T) stale lookups.
      if (entry.pendingRateLimitRefresh) continue;
      entry.pendingRateLimitRefresh = true;
      this.enqueueKnown(entry.backend, entry.threadId, async (target) => {
        target.pendingRateLimitRefresh = false;
        if (
          (target.state.phase !== "armed" && target.state.phase !== "offered")
          || target.state.mode !== "rate-limit"
        ) {
          return;
        }
        const model = await this.safeResolveModel(target);
        if (this.disposed) return;
        const rateLimits = this.host.resolveBackendRateLimits(target.backend);
        if (!rateLimits || rateLimits.length === 0) return;
        const now = this.now();
        // Only refresh from actually depleted windows so a post-reset snapshot
        // (`usedPercent: 0%` with a new +5h window) never pushes an armed thread back.
        const resetAt = selectUsageLimitResetAt({
          rateLimits,
          now,
          model,
          requireDepleted: true,
        });
        if (resetAt === undefined) return;
        // Only update when we lacked a resetAt or the newly reported reset moved earlier/later meaningfully.
        if (target.state.resetAt !== undefined && Math.abs(target.state.resetAt - resetAt) < 5_000) {
          return;
        }
        await this.apply(target, {
          kind: "rate-limit-reset-updated",
          resetAt,
          now,
          jitter: this.random(),
        });
      });
    }
  }

  private key(backend: AppServerBackendKind, threadId: string): string {
    return `${backend}\n${threadId}`;
  }

  private now(): number {
    return (this.host.now ?? Date.now)();
  }

  private random(): number {
    return (this.host.random ?? Math.random)();
  }

  private readSettings(): DesktopTurnRecoverySettings {
    try {
      return this.host.resolveSettings();
    } catch {
      return DEFAULT_DESKTOP_TURN_RECOVERY_SETTINGS;
    }
  }

  private policy(): Partial<TurnRecoveryPolicy> {
    const settings = this.readSettings();
    return {
      rateLimitAutoContinue: settings.rateLimitAutoContinue,
      transientErrorAutoRetry: settings.transientErrorAutoRetry,
    };
  }

  private enqueue(
    backend: AppServerBackendKind,
    threadId: string,
    work: (entry: ThreadEntry) => Promise<unknown> | void,
  ): void {
    void this.enqueueAsync(backend, threadId, work);
  }

  private enqueueAsync(
    backend: AppServerBackendKind,
    threadId: string,
    work: (entry: ThreadEntry) => Promise<unknown> | void,
  ): Promise<void> {
    const key = this.key(backend, threadId);
    let entry = this.threads.get(key);
    if (!entry) {
      entry = { backend, threadId, state: INITIAL_TURN_RECOVERY_STATE, chain: Promise.resolve() };
      this.threads.set(key, entry);
    }
    const target = entry;
    const next: Promise<void> = target.chain
      .then(async () => {
        if (this.disposed) return;
        await work(target);
      })
      .catch((error: unknown) => {
        this.host.log.warn("turn-recovery input failed", {
          backend,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        // Only evict once this chain item is the tail (no newer work queued)
        // and the thread is completely idle with no active streak or timer.
        if (
          this.threads.get(key) === target
          && target.chain === next
          && target.state.phase === "idle"
          && !target.state.streak
          && target.timer === undefined
        ) {
          this.threads.delete(key);
        }
      });
    target.chain = next;
    return next;
  }

  private enqueueKnown(
    backend: AppServerBackendKind,
    threadId: string,
    work: (entry: ThreadEntry) => Promise<unknown> | void,
  ): void {
    if (this.threads.has(this.key(backend, threadId))) {
      this.enqueue(backend, threadId, work);
    }
  }

  private async safeResolveModel(entry: ThreadEntry): Promise<string | undefined> {
    if (entry.modelResolved) return entry.lastModel;
    try {
      const model = await this.host.resolveThreadModel(entry);
      entry.lastModel = model;
      entry.modelResolved = true;
      return model;
    } catch {
      return entry.lastModel;
    }
  }

  private async safeContext(
    entry: ThreadEntry,
    options: { ended?: boolean } = {},
  ): Promise<TurnRecoveryContext> {
    try {
      return await this.host.resolveThreadContext({
        backend: entry.backend,
        threadId: entry.threadId,
        ...(options.ended ? { ended: true } : {}),
      });
    } catch {
      return { turnRunning: false };
    }
  }

  private async apply(
    entry: ThreadEntry,
    input: TurnRecoveryInput,
  ): Promise<{ turnId?: string; error?: string } | undefined> {
    if (this.disposed) return undefined;
    const step = stepTurnRecovery(entry.state, input, this.policy());
    entry.state = step.state;
    this.syncTimer(entry);
    await this.publishStatusIfChanged(entry);
    if (this.disposed) return undefined;

    let dispatched: { turnId?: string; error?: string } | undefined;
    if (step.command) {
      dispatched = await this.executeCommand(entry, step.command);
    }

    return dispatched;
  }

  private async executeCommand(
    entry: ThreadEntry,
    command: TurnRecoveryCommand,
  ): Promise<{ turnId?: string; error?: string } | undefined> {
    try {
      const result = await this.host.dispatchRecovery({
        backend: entry.backend,
        threadId: entry.threadId,
        promptText: command.promptText,
        manual: command.manual,
        ...(entry.state.lastFailedTurnId ? { failedTurnId: entry.state.lastFailedTurnId } : {}),
      });
      if (this.disposed) return undefined;
      if (result.status === "started") {
        this.host.log.info("turn-recovery dispatched", {
          backend: entry.backend,
          threadId: entry.threadId,
          mode: command.mode,
          attempt: command.attempt,
          maxAttempts: command.maxAttempts,
          manual: command.manual,
          ...(result.turnId ? { turnId: result.turnId } : {}),
        });
        await this.apply(entry, {
          kind: "dispatch-accepted",
          ...(result.turnId ? { turnId: result.turnId } : {}),
        });
        return { ...(result.turnId ? { turnId: result.turnId } : {}) };
      }
      await this.apply(entry, {
        kind: "dispatch-deferred",
        now: this.now(),
        ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      });
      return command.manual
        ? { error: "The thread is busy right now. Try again once active or queued work clears." }
        : undefined;
    } catch (error: unknown) {
      if (this.disposed) return undefined;
      if (error instanceof ThreadTurnQueueDispatchDeferred) {
        const remaining = Math.max(1_000, error.until - this.now());
        await this.apply(entry, {
          kind: "dispatch-deferred",
          now: this.now(),
          retryAfterMs: remaining,
        });
        return command.manual ? { error: error.message } : undefined;
      }
      const reason = error instanceof Error ? error.message : String(error);
      const operatorInitiated = command.manual || entry.state.priorPhase !== undefined;
      this.host.log.warn("turn-recovery dispatch refused", {
        backend: entry.backend,
        threadId: entry.threadId,
        mode: command.mode,
        manual: command.manual,
        error: reason,
      });
      await this.apply(entry, { kind: "dispatch-refused", now: this.now(), reason });
      return operatorInitiated ? { error: reason } : undefined;
    }
  }

  private clearTimer(entry: ThreadEntry): void {
    if (entry.timer === undefined) return;
    const clear = this.host.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
    clear(entry.timer);
    entry.timer = undefined;
    entry.scheduledFor = undefined;
  }

  private syncTimer(entry: ThreadEntry): void {
    if (this.disposed || entry.state.phase !== "armed" || entry.state.scheduledAt === undefined) {
      this.clearTimer(entry);
      return;
    }
    if (entry.timer !== undefined && entry.scheduledFor === entry.state.scheduledAt) {
      return;
    }
    this.clearTimer(entry);
    const delay = Math.min(Math.max(0, entry.state.scheduledAt - this.now()), MAX_TIMER_DELAY_MS);
    entry.scheduledFor = entry.state.scheduledAt;
    const set = this.host.setTimer ?? ((cb: () => void, ms: number) => {
      const handle = setTimeout(cb, ms);
      if (typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function") {
        handle.unref();
      }
      return handle;
    });
    entry.timer = set(() => {
      entry.timer = undefined;
      entry.scheduledFor = undefined;
      if (this.disposed) return;
      this.enqueueKnown(entry.backend, entry.threadId, async (target) => {
        const context = await this.safeContext(target);
        if (this.disposed) return;
        await this.apply(target, { kind: "tick", now: this.now(), context });
      });
    }, delay);
  }

  private async publishStatusIfChanged(entry: ThreadEntry): Promise<void> {
    if (this.disposed) return;
    const status = projectTurnRecoveryStatus(entry.threadId, entry.state);
    const payload: AppServerThreadTurnRecoveryStatus = status ?? {
      threadId: entry.threadId,
      phase: "idle",
    };
    const serialized = JSON.stringify(payload);
    if (entry.published === serialized) return;
    // Do not publish an initial idle notification for a thread that was never surfaced.
    if (entry.published === undefined && payload.phase === "idle") return;
    entry.published = payload.phase === "idle" ? undefined : serialized;
    await this.host.publish({
      backend: entry.backend,
      notification: {
        method: "thread/turnRecovery/updated",
        params: payload,
      },
    });
  }
}

export type TurnRecoveryRegistry = {
  onEvent(listener: (event: AgentEvent) => void | Promise<void>): () => void;
  getBackendRateLimits(backend: AppServerBackendKind): readonly BackendRateLimitSummary[] | undefined;
  resolveAutoCompactionModel(params: { backend: AppServerBackendKind; threadId: string }): Promise<string | undefined>;
  resolveTurnRecoveryContext(params: {
    backend: AppServerBackendKind;
    threadId: string;
    ended?: boolean;
  }): Promise<TurnRecoveryContext>;
  submitTurnIfIdle(params: {
    backend: AppServerBackendKind;
    threadId: string;
    input: { type: "text"; text: string }[];
    origin?: "manual" | "automation";
    messageOrigin?: AppServerThreadMessageOrigin;
  }): Promise<{ status: string; turnId?: string }>;
  continuationMessageOrigin(
    notice: AppServerThreadMessageOrigin,
    earlier: { backend: AppServerBackendKind; threadId: string; turnId?: string },
  ): Promise<AppServerThreadMessageOrigin>;
  publishLocalEvent(event: AgentEvent): Promise<void>;
};

export function createRegistryTurnRecoveryController(params: {
  registry: TurnRecoveryRegistry;
  resolveSettings: () => DesktopTurnRecoverySettings;
  log: ThreadTurnRecoveryHost["log"];
  now?: ThreadTurnRecoveryHost["now"];
  random?: ThreadTurnRecoveryHost["random"];
  setTimer?: ThreadTurnRecoveryHost["setTimer"];
  clearTimer?: ThreadTurnRecoveryHost["clearTimer"];
}): ThreadTurnRecoveryController {
  const { registry } = params;
  return new ThreadTurnRecoveryController({
    onEvent: (listener) => registry.onEvent(listener),
    resolveSettings: params.resolveSettings,
    resolveBackendRateLimits: (backend) => registry.getBackendRateLimits(backend),
    resolveThreadModel: (identity) => registry.resolveAutoCompactionModel(identity),
    resolveThreadContext: (identity) => registry.resolveTurnRecoveryContext(identity),
    dispatchRecovery: async ({ backend, threadId, promptText, manual, failedTurnId }) => {
      if (!manual) {
        assertDesktopProviderAutomationAllowed({
          provider: backend,
          callerOrigin: "automation",
        });
      }
      const result = await registry.submitTurnIfIdle({
        backend,
        threadId,
        input: [{ type: "text", text: promptText }],
        origin: manual ? "manual" : "automation",
        // An operator's retry approves running the failed request again, not
        // new authority for it: the contact who made it still bounds it.
        messageOrigin: await registry.continuationMessageOrigin(
          manual ? TURN_RECOVERY_MANUAL_ORIGIN : TURN_RECOVERY_ORIGIN,
          { backend, threadId, ...(failedTurnId ? { turnId: failedTurnId } : {}) },
        ),
      });
      if (result.status === "started") {
        return { status: "started", ...(result.turnId ? { turnId: result.turnId } : {}) };
      }
      return { status: "busy" };
    },
    publish: (event) => registry.publishLocalEvent(event),
    log: params.log,
    ...(params.now ? { now: params.now } : {}),
    ...(params.random ? { random: params.random } : {}),
    ...(params.setTimer ? { setTimer: params.setTimer } : {}),
    ...(params.clearTimer ? { clearTimer: params.clearTimer } : {}),
  });
}
