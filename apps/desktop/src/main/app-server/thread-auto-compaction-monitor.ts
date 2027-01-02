import { readCodexContextWindow } from "@pwragent/shared/thread-context-window";
import {
  AUTO_COMPACTION_ALL,
  effectiveAutoCompactionRules,
  matchAutoCompactionRule,
  resolveAutoCompactionThreshold,
  resolveIdleAutoCompactionPolicy,
  resolvePreSleepWarmWindowMs,
  sameAutoCompactionRules,
  type AutoCompactionThreshold,
  type ClaudePromptCacheTier,
  type DesktopAutoCompactionRule,
  type EffectiveAutoCompactionRule,
  type ResolvedIdleAutoCompactionPolicy,
} from "@pwragent/shared/auto-compaction";
import type { AgentEvent, SteerTurnResponse } from "@pwragent/shared/contracts/agent";
import { isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerThreadAutoCompactionStatus,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import {
  INITIAL_AUTO_COMPACTION_STATE,
  evaluateIdleCompactionWindow,
  evaluatePreSleepWarmWindow,
  isAutoCompactionInFlight,
  stepAutoCompaction,
  type AutoCompactionCommand,
  type AutoCompactionContext,
  type AutoCompactionInput,
  type AutoCompactionState,
} from "@pwragent/owner-core/auto-compaction-lifecycle";
import { AUTO_COMPACTION_ORIGIN } from "./host-notice-steer-origins";
import { isAcpPromptTurnId } from "./thread-turn-keys";

/** After a steered `/compact` ends the turn it was steered into. */
export const AUTO_COMPACTION_CONTINUATION_TEXT = [
  "PwrAgent compacted this conversation because it reached its context budget.",
  "Continue the work you were doing before the compaction.",
  "If it was already complete, reply with a short summary instead.",
].join(" ");

/**
 * How long after a compaction's turn ends to wait for evidence (a lower fill
 * or a provider compaction report) before judging that it did not help.
 */
export const AUTO_COMPACTION_SETTLE_MS = 15_000;
/**
 * Backoff before retrying a blocked or busy idle pre-expiry compaction while
 * the prompt cache is still warm, preventing a tight 0ms timer loop.
 */
export const AUTO_COMPACTION_IDLE_RETRY_MS = 15_000;

type CompactStartResult = { status: "started"; turnId?: string } | { status: "busy"; ready?: Promise<void> };

export type ThreadAutoCompactionHost = {
  onEvent(listener: (event: AgentEvent) => void | Promise<void>): () => void;
  /** Saved rules; the monitor merges the built-in defaults. */
  resolveSavedRules(): readonly DesktopAutoCompactionRule[];
  resolveThreadModel(params: { backend: AppServerBackendKind; threadId: string }): Promise<string | undefined>;
  resolvePromptCacheTier?(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): ClaudePromptCacheTier | undefined | Promise<ClaudePromptCacheTier | undefined>;
  /** The running turn's id, or undefined when the thread is idle. */
  activeTurnId(params: { backend: AppServerBackendKind; threadId: string }): string | undefined;
  support(params: { backend: AppServerBackendKind; threadId: string }):
    | Pick<AutoCompactionContext, "canSteer" | "canStart" | "reportsFillOnNextTurn">
    | Promise<Pick<AutoCompactionContext, "canSteer" | "canStart" | "reportsFillOnNextTurn">>;
  steerCompact(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
    requestId: string;
  }): Promise<"steered" | "deferred">;
  /** `afterTurnId` is the turn the compaction follows, when it was named. */
  startCompact(params: {
    backend: AppServerBackendKind;
    threadId: string;
    afterTurnId?: string;
  }): Promise<CompactStartResult>;
  /** `afterTurnId` is the steered turn whose work the new turn carries on. */
  startContinuation(params: { backend: AppServerBackendKind; threadId: string; afterTurnId?: string }): Promise<void>;
  publish(event: AgentEvent): Promise<void>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

type ThreadEntry = {
  backend: AppServerBackendKind;
  threadId: string;
  state: AutoCompactionState;
  threshold?: AutoCompactionThreshold;
  idlePolicy?: ResolvedIdleAutoCompactionPolicy;
  lastModel?: string;
  /** Remembered from the last support lookup so hot-path events avoid async support I/O. */
  reportsFillOnNextTurn?: boolean;
  /** Serializes this thread's inputs across awaits. */
  chain: Promise<void>;
  settleTimer?: unknown;
  idleTimer?: unknown;
  idleScheduledAt?: number;
  idleRetryNotBefore?: number;
  startReadiness?: Promise<void>;
  lastFill?: ContextFill;
  /** Most recent turnId whose `turn-ended` event was applied on `entry.chain`. */
  lastEndedTurnId?: string;
  /** The turn the latest `/compact` was steered into, which a continuation carries on. */
  steeredTurnId?: string;
  /** Monotonic count of `turn-ended` events applied on `entry.chain`, disambiguating unnamed turn-ends. */
  turnEndedSeq: number;
  published?: string;
};

type Notification<M extends AppServerNotification["method"]> = Extract<AppServerNotification, { method: M }>;

type ContextFill = { usedTokens: number; reportedContextWindow: number; model?: string };

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Codex's `thread/tokenUsage/updated`: the last request's total is the
 * context in use, against `modelContextWindow`. The renderer's moon reads the
 * same pair.
 */
export function readCodexContextFill(tokenUsage: unknown): Omit<ContextFill, "model"> | undefined {
  const reading = readCodexContextWindow(tokenUsage);
  return reading && { usedTokens: reading.totalTokens, reportedContextWindow: reading.modelContextWindow };
}

function isContextCompactionItem(notification: AppServerNotification): boolean {
  if (notification.method !== "item/completed") return false;
  const type = readRecord(readRecord(notification.params)?.item)?.type;
  return typeof type === "string" && type.replace(/[-_\s]/gu, "").toLowerCase() === "contextcompaction";
}

/** ACP uses owner-issued prompt IDs for the lifetime of each turn. */
function compactionTurnId(backend: AppServerBackendKind, threadId: string, turnId: string | undefined): string | undefined {
  if (!turnId) return undefined;
  return !turnId.startsWith("pending:") || (isAcpBackendId(backend) && isAcpPromptTurnId(threadId, turnId))
    ? turnId
    : undefined;
}

/**
 * Watches each local thread's context fill against its auto-compaction rule
 * and compacts it through the owner: a `/compact` steered into the running
 * turn where the provider takes one, or a compaction started between turns.
 * The lifecycle is `stepAutoCompaction`; this class turns provider events
 * into its inputs and carries out its commands. State is in memory only.
 */
export class ThreadAutoCompactionMonitor {
  private readonly threads = new Map<string, ThreadEntry>();
  private unsubscribe?: () => void;
  private rulesInitialized = false;
  private cachedSavedRules?: readonly DesktopAutoCompactionRule[];
  private cachedEffectiveRules: EffectiveAutoCompactionRule[] = [];
  private cachedEnabledBackends = new Set<string>();
  private cachedIdleBackends = new Set<string>();
  private cachedPreSleepBackends = new Set<string>();
  private requestSequence = 0;

  constructor(private readonly host: ThreadAutoCompactionHost) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.host.onEvent((event) => this.observe(event));
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const entry of this.threads.values()) {
      this.clearSettleTimer(entry);
      this.clearIdleTimer(entry);
    }
    this.threads.clear();
  }

  /** Test seam: the lifecycle state for one thread. */
  stateFor(backend: AppServerBackendKind, threadId: string): AutoCompactionState | undefined {
    return this.threads.get(`${backend}\n${threadId}`)?.state;
  }

  readStatus(backend: AppServerBackendKind, threadId: string): AppServerThreadAutoCompactionStatus | undefined {
    const entry = this.threads.get(this.key(backend, threadId));
    return entry && this.status(entry);
  }

  /** Resolves once every input queued so far has been applied. */
  async idle(): Promise<void> {
    await Promise.all([...this.threads.values()].map((entry) => entry.chain));
  }

  /**
   * Signals that this local thread registered a waiting agent dependency
   * barrier. If an enabled auto-compaction rule covers the thread and its
   * context fill is above the rule's pre-sleep threshold, PwrAgent compacts
   * it while its prompt cache is still warm (right after the current turn
   * completes, or immediately if already idle) rather than paying a cold
   * full-context replay when the dependency fires later.
   */
  notePendingWait(target: { backend: AppServerBackendKind; threadId: string }): void {
    // Default rules never compact on waits, even before the first fill.
    this.resolveRules();
    if (!this.cachedPreSleepBackends.has(AUTO_COMPACTION_ALL) && !this.cachedPreSleepBackends.has(target.backend)) return;
    const capturedTurnId = this.host.activeTurnId(target);
    const capturedEndedSeq = this.threads.get(this.key(target.backend, target.threadId))?.turnEndedSeq ?? 0;
    const work = async (entry: ThreadEntry) => {
      const liveTurnId = this.host.activeTurnId(entry);
      // If a turn was active when notePendingWait was called and its turn-ended has not
      // yet run on entry.chain, keep treating this wait as registered during that turn
      // even if activeTurnId cleared before work ran or while awaiting model resolution.
      const capturedEnded = capturedTurnId !== undefined
        && entry.turnEndedSeq !== capturedEndedSeq
        && (entry.lastEndedTurnId === "*" || entry.lastEndedTurnId === capturedTurnId);
      const effectiveTurnId = liveTurnId
        ?? (capturedTurnId !== undefined && !capturedEnded ? capturedTurnId : undefined);
      const running = effectiveTurnId !== undefined;
      if (
        entry.state.phase !== "armed"
        && !(running && (entry.state.phase === "verifying" || entry.state.phase === "due"))
      ) return;
      if (!running && (entry.state.lastActivityAt === undefined || entry.state.lastFill === undefined)) {
        return;
      }
      if (!entry.lastFill) {
        if (!running) return;
        await this.apply(entry, {
          kind: "wait-registered",
          context: await this.context(entry, { includeSupport: false, forcedRunningTurnId: effectiveTurnId }),
        });
        return;
      }
      const rules = this.resolveRules();
      if (
        entry.state.phase !== "armed"
        && !(running && (entry.state.phase === "verifying" || entry.state.phase === "due"))
      ) return;
      if (!running && (entry.state.lastActivityAt === undefined || entry.state.lastFill === undefined)) {
        return;
      }
      if (running && entry.state.preSleepPending && entry.state.preSleepTriggerTokens !== undefined) {
        return;
      }
      const model = entry.lastFill.model ?? entry.lastModel ?? await this.host.resolveThreadModel(entry);
      if (model) entry.lastModel = model;
      entry.threshold = resolveAutoCompactionThreshold({
        rules,
        backend: entry.backend,
        model,
        reportedContextWindow: entry.lastFill.reportedContextWindow,
      });
      const preSleepTriggerTokens = entry.threshold?.preSleepTriggerTokens;
      if (preSleepTriggerTokens === undefined) {
        if (running && !model) {
          await this.apply(entry, {
            kind: "wait-registered",
            context: await this.context(entry, { includeSupport: false, forcedRunningTurnId: effectiveTurnId }),
          });
        }
        return;
      }
      if (running) {
        await this.apply(entry, {
          kind: "wait-registered",
          preSleepTriggerTokens,
          context: await this.context(entry, { includeSupport: false, forcedRunningTurnId: effectiveTurnId }),
        });
        return;
      }
      const promptCacheTier = entry.backend === "claude" && entry.threshold?.rule.idleCacheTtlMinutes === undefined
        ? await this.host.resolvePromptCacheTier?.(entry)
        : undefined;
      const warmCacheWindowMs = resolvePreSleepWarmWindowMs({
        rules,
        backend: entry.backend,
        model,
        promptCacheTier,
      });
      const now = this.now();
      const warmWindow = evaluatePreSleepWarmWindow({
        lastActivityAt: entry.state.lastActivityAt,
        now,
        warmCacheWindowMs,
      });
      const includeSupport = !entry.startReadiness
        && warmWindow.kind === "warm"
        && entry.state.lastFill !== undefined
        && entry.state.lastFill >= preSleepTriggerTokens;
      await this.apply(entry, {
        kind: "wait-registered",
        preSleepTriggerTokens,
        now,
        warmCacheWindowMs,
        context: await this.context(entry, { includeSupport }),
      });
    };
    if (capturedTurnId !== undefined) this.enqueue(target.backend, target.threadId, work);
    else this.enqueueKnown(target.backend, target.threadId, work);
  }

  observe(event: AgentEvent): void {
    // Only the owner compacts. Events relayed from a peer belong to it.
    if (event.federationTarget?.scope === "remote") return;
    if (event.notification.method === "thread/autoCompaction/updated") return;
    const notification = event.notification;
    const params = readRecord(notification.params);
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    switch (notification.method) {
      case "thread/contextWindow/updated": {
        const fill = (notification as Notification<"thread/contextWindow/updated">).params;
        if (fill.source === "compaction") {
          const turnId = compactionTurnId(event.backend, threadId, fill.turnId);
          this.enqueueKnown(event.backend, threadId, (entry) => this.apply(entry, {
            kind: "compaction-summary-observed",
            ...(turnId ? { turnId } : {}),
          }));
          return;
        }
        if (fill.source) return;
        this.enqueue(event.backend, threadId, (entry) => this.onFill(entry, {
          usedTokens: fill.usedTokens,
          reportedContextWindow: fill.modelContextWindow,
        }));
        return;
      }
      case "thread/tokenUsage/updated": {
        // ACP and Claude report fill on their own event; their usage here is
        // per turn, not context.
        if (event.backend !== "codex") return;
        const usage = (notification as Notification<"thread/tokenUsage/updated">).params;
        const fill = readCodexContextFill(usage.tokenUsage);
        if (!fill) return;
        const model = usage.model;
        this.enqueue(event.backend, threadId, (entry) => this.onFill(entry, { ...fill, ...(model ? { model } : {}) }));
        return;
      }
      case "turn/started": {
        const started = (notification as Notification<"turn/started">).params;
        const turnId = compactionTurnId(event.backend, threadId, started.turn?.id ?? started.turnId);
        this.enqueueKnown(event.backend, threadId, (entry) => {
          entry.lastEndedTurnId = undefined;
          if (!turnId) return;
          return this.apply(entry, { kind: "turn-started", turnId });
        });
        return;
      }
      case "turn/completed":
      case "turn/failed":
      case "turn/cancelled": {
        const ended = (notification as Notification<"turn/completed" | "turn/failed" | "turn/cancelled">).params;
        const rawEndedTurnId = ended.turnId ?? ended.turn?.id;
        const turnId = compactionTurnId(event.backend, threadId, rawEndedTurnId);
        const outcome = notification.method === "turn/completed"
          ? "completed"
          : notification.method === "turn/failed"
            ? "failed"
            : "cancelled";
        const work = async (entry: ThreadEntry) => {
          entry.turnEndedSeq += 1;
          entry.lastEndedTurnId = rawEndedTurnId ?? "*";
          if (outcome === "completed") await this.refreshIdlePolicy(entry);
          const preSleepReady = outcome === "completed"
            && entry.state.phase === "armed"
            && entry.state.preSleepPending === true
            && !entry.startReadiness
            && entry.state.lastFill !== undefined
            && entry.state.preSleepTriggerTokens !== undefined
            && entry.state.lastFill >= entry.state.preSleepTriggerTokens;
          await this.apply(entry, {
            kind: "turn-ended",
            ...(turnId ? { turnId } : {}),
            outcome,
            now: this.now(),
            context: await this.context(entry, {
              ended: true,
              includeSupport: entry.state.phase === "due" || preSleepReady,
            }),
          });
        };
        if (outcome === "completed" && this.mayHaveIdleCompactionRule(event.backend)) {
          this.enqueue(event.backend, threadId, work);
        } else {
          this.enqueueKnown(event.backend, threadId, work);
        }
        return;
      }
      case "thread/compacted":
        this.enqueueKnown(event.backend, threadId, async (entry) => this.apply(entry, {
          kind: "compaction-observed",
          context: await this.context(entry, { includeSupport: false }),
        }));
        return;
      default:
        if (isContextCompactionItem(notification)) {
          this.enqueueKnown(event.backend, threadId, async (entry) => this.apply(entry, {
            kind: "compaction-observed",
            context: await this.context(entry, { includeSupport: false }),
          }));
        }
    }
  }

  private key(backend: AppServerBackendKind, threadId: string): string {
    return `${backend}\n${threadId}`;
  }

  /** Fill reports create a thread's entry; other events only reach threads already watched. */
  private enqueue(
    backend: AppServerBackendKind,
    threadId: string,
    work: (entry: ThreadEntry) => Promise<void> | void,
  ): void {
    const key = this.key(backend, threadId);
    let entry = this.threads.get(key);
    if (!entry) {
      // Usage reports also arrive for providers without rules. Existing entries
      // still need events to finish tracking requests accepted before a change.
      this.resolveRules();
      if (!this.hasEnabledRule(backend)) return;
      entry = { backend, threadId, state: INITIAL_AUTO_COMPACTION_STATE, chain: Promise.resolve(), turnEndedSeq: 0 };
      this.threads.set(key, entry);
    }
    const target = entry;
    target.chain = target.chain
      .then(() => work(target))
      .catch((error: unknown) => {
        this.host.log.warn("auto-compaction input failed", {
          backend,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private enqueueKnown(
    backend: AppServerBackendKind,
    threadId: string,
    work: (entry: ThreadEntry) => Promise<void> | void,
  ): void {
    if (this.threads.has(this.key(backend, threadId))) this.enqueue(backend, threadId, work);
  }

  private now(): number {
    return (this.host.now ?? Date.now)();
  }

  private hasEnabledRule(backend: AppServerBackendKind): boolean {
    return this.cachedEnabledBackends.has(AUTO_COMPACTION_ALL) || this.cachedEnabledBackends.has(backend);
  }

  private mayHaveIdleCompactionRule(backend: AppServerBackendKind): boolean {
    this.resolveRules();
    return this.cachedIdleBackends.has(AUTO_COMPACTION_ALL)
      || this.cachedIdleBackends.has(backend);
  }

  private resolveRules(): readonly EffectiveAutoCompactionRule[] {
    const saved = this.host.resolveSavedRules();
    if (this.rulesInitialized && (saved === this.cachedSavedRules || sameAutoCompactionRules(saved, this.cachedSavedRules))) {
      this.cachedSavedRules = saved;
      return this.cachedEffectiveRules;
    }
    const first = !this.rulesInitialized;
    this.rulesInitialized = true;
    this.cachedSavedRules = saved;
    this.cachedEffectiveRules = effectiveAutoCompactionRules(saved);
    this.cachedEnabledBackends = new Set(
      this.cachedEffectiveRules.filter((rule) => rule.enabled).map((rule) => rule.provider),
    );
    this.cachedPreSleepBackends = new Set(
      this.cachedEffectiveRules
        .filter((rule) => rule.enabled && rule.preSleepMinTokens !== undefined)
        .map((rule) => rule.provider),
    );
    this.cachedIdleBackends = new Set(
      this.cachedEffectiveRules
        .filter((rule) => rule.enabled && rule.idleBeforeCacheExpiry === true)
        .map((rule) => rule.provider),
    );
    if (!first) {
      for (const entry of this.threads.values()) {
        // An open or accepted request keeps its tracking: reset, its answer
        // would be dropped and the next fill would send a second `/compact`.
        if (isAutoCompactionInFlight(entry.state.phase)) continue;
        this.clearSettleTimer(entry);
        this.clearIdleTimer(entry);
        entry.threshold = undefined;
        entry.idlePolicy = undefined;
        entry.idleRetryNotBefore = undefined;
        // Preserve compaction turn-end suppression if a compaction turn is still finishing.
        entry.state = entry.state.ignoreTurnEndId !== undefined
          ? {
              phase: "armed",
              ignoreTurnEndId: entry.state.ignoreTurnEndId,
              ...(entry.state.ignoreTurnEndCompactionTurn ? { ignoreTurnEndCompactionTurn: true } : {}),
            }
          : INITIAL_AUTO_COMPACTION_STATE;
      }
    }
    return this.cachedEffectiveRules;
  }

  private async refreshIdlePolicy(
    entry: ThreadEntry,
    options: { rules?: readonly EffectiveAutoCompactionRule[]; model?: string } = {},
  ): Promise<ResolvedIdleAutoCompactionPolicy | undefined> {
    const rules = options.rules ?? this.resolveRules();
    if (!this.cachedIdleBackends.has(AUTO_COMPACTION_ALL) && !this.cachedIdleBackends.has(entry.backend)) {
      entry.idlePolicy = undefined;
      return undefined;
    }
    const model = "model" in options
      ? options.model
      : entry.lastModel ?? await this.host.resolveThreadModel(entry);
    if (model) entry.lastModel = model;
    const promptCacheTier = entry.backend === "claude"
      ? await this.host.resolvePromptCacheTier?.(entry)
      : undefined;
    entry.idlePolicy = resolveIdleAutoCompactionPolicy({
      rules,
      backend: entry.backend,
      model,
      promptCacheTier,
    });
    return entry.idlePolicy;
  }

  /**
   * The thread's context now. A turn that just ended can still read as
   * active while its terminal event is being delivered, so `turn-ended`
   * passes `ended: true` to report it idle. Callers whose reducer transition
   * cannot dispatch pass `includeSupport: false` to avoid async support I/O
   * on the event hot path.
   */
  private async context(
    entry: ThreadEntry,
    options: { ended?: boolean; includeSupport?: boolean; forcedRunningTurnId?: string } = {},
  ): Promise<AutoCompactionContext> {
    let support: Pick<AutoCompactionContext, "canSteer" | "canStart" | "reportsFillOnNextTurn"> = {
      canSteer: false,
      canStart: "blocked",
      ...(entry.reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
    };
    if (options.includeSupport !== false) {
      try {
        support = await this.host.support(entry);
        entry.reportsFillOnNextTurn = support.reportsFillOnNextTurn === true;
      } catch (error) {
        this.host.log.warn("auto-compaction support check failed", {
          backend: entry.backend,
          threadId: entry.threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const activeTurnId = this.host.activeTurnId(entry) ?? options.forcedRunningTurnId;
    const turnId = options.ended ? undefined : compactionTurnId(entry.backend, entry.threadId, activeTurnId);
    const running = !options.ended && activeTurnId !== undefined;
    return {
      turnRunning: running,
      ...(turnId ? { turnId } : {}),
      canSteer: support.canSteer && !entry.startReadiness,
      canStart: entry.startReadiness ? "blocked" : support.canStart,
      ...(support.reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
    };
  }

  private async onFill(entry: ThreadEntry, fill: ContextFill): Promise<void> {
    if (!Number.isFinite(fill.usedTokens) || fill.usedTokens < 0) return;
    entry.lastFill = fill;
    const rules = this.resolveRules();
    const model = fill.model ?? (this.hasEnabledRule(entry.backend) ? await this.host.resolveThreadModel(entry) : undefined);
    if (model) entry.lastModel = model;
    entry.threshold = resolveAutoCompactionThreshold({
      rules,
      backend: entry.backend,
      model,
      reportedContextWindow: fill.reportedContextWindow,
    });
    await this.refreshIdlePolicy(entry, { rules, model });
    const inOwnCompactionTurn = entry.state.phase === "armed"
      && entry.state.ignoreTurnEndCompactionTurn === true
      && this.host.activeTurnId(entry) !== undefined;
    const canDispatchOnFill =
      !entry.startReadiness
      && !inOwnCompactionTurn
      && entry.threshold !== undefined
      && fill.usedTokens >= entry.threshold.triggerTokens
      && (
        entry.state.phase === "armed"
        || entry.state.phase === "due"
        || (
          entry.state.phase === "compacting"
          && entry.state.turnEnded === true
          && entry.state.via === "steer"
          && !entry.state.startUsed
        )
      );
    await this.apply(entry, {
      kind: "fill",
      usedTokens: fill.usedTokens,
      ...(entry.threshold
        ? {
            threshold: {
              triggerTokens: entry.threshold.triggerTokens,
              rearmTokens: entry.threshold.rearmTokens,
              duringTurn: entry.threshold.duringTurn,
              preSleepTriggerTokens: entry.threshold.preSleepTriggerTokens,
            },
          }
        : {}),
      context: await this.context(entry, { includeSupport: canDispatchOnFill }),
    });
  }

  private async apply(entry: ThreadEntry, input: AutoCompactionInput): Promise<void> {
    const previous = entry.state;
    const step = stepAutoCompaction(previous, input);
    entry.state = step.state;
    if (step.state.lastActivityAt !== previous.lastActivityAt || input.kind === "turn-started") {
      entry.idleRetryNotBefore = undefined;
    } else if (
      input.kind === "idle-tick"
      && !step.command
      && step.state.phase === "armed"
      && step.state.lastActivityAt !== undefined
      && input.context.canStart === "blocked"
    ) {
      entry.idleRetryNotBefore = input.now + AUTO_COMPACTION_IDLE_RETRY_MS;
    } else if (
      input.kind === "dispatch-deferred"
      && previous.reason === "idle-cache-expiry"
      && step.state.phase === "armed"
      && step.state.lastActivityAt !== undefined
      && !entry.startReadiness
    ) {
      entry.idleRetryNotBefore = this.now() + AUTO_COMPACTION_IDLE_RETRY_MS;
    }
    this.syncSettleTimer(entry);
    this.syncIdleTimer(
      entry,
      input.kind === "turn-ended" ? { ended: true, endedTurnId: input.turnId } : undefined,
    );
    await this.publishState(entry);
    if (!step.command) return;
    // Support checks and status publication can outlive the rule authorizing
    // a compact. Never cancel the continuation of an already accepted request.
    if (step.command.kind !== "start-continuation") {
      const current = matchAutoCompactionRule(this.resolveRules(), { backend: entry.backend, model: entry.lastModel });
      // The idle timer can resolve the model after a fill had no threshold.
      const planned = step.command.kind === "start-compact" && step.command.reason === "idle-cache-expiry"
        ? entry.idlePolicy?.rule
        : entry.threshold?.rule;
      if (!current?.enabled || !planned || !sameAutoCompactionRules([planned], [current])) {
        entry.threshold = undefined;
        entry.idlePolicy = undefined;
        await this.apply(entry, { kind: "reset" });
        return;
      }
    }
    await this.run(entry, step.command);
  }

  private async run(entry: ThreadEntry, command: AutoCompactionCommand): Promise<void> {
    const identity = { backend: entry.backend, threadId: entry.threadId };
    switch (command.kind) {
      case "steer-compact": {
        this.host.log.info("auto-compaction steering /compact", {
          ...identity, turnId: command.turnId, usedTokens: command.usedTokens, triggerTokens: command.triggerTokens,
        });
        entry.steeredTurnId = command.turnId;
        let result: Awaited<ReturnType<ThreadAutoCompactionHost["steerCompact"]>> | undefined;
        try {
          result = await this.host.steerCompact({
            ...identity,
            turnId: command.turnId,
            requestId: `auto-compaction:${entry.backend}:${entry.threadId}:${++this.requestSequence}`,
          });
        } catch (error) {
          this.host.log.warn("auto-compaction steer refused", {
            ...identity, error: error instanceof Error ? error.message : String(error),
          });
        }
        if (result === "deferred") {
          await this.apply(entry, { kind: "dispatch-deferred" });
        } else if (result === "steered") {
          await this.apply(entry, {
            kind: "dispatch-accepted",
            context: await this.context(entry, { includeSupport: false }),
          });
        } else {
          await this.apply(entry, {
            kind: "dispatch-refused",
            context: await this.context(entry, { includeSupport: true }),
          });
        }
        return;
      }
      case "start-compact": {
        this.host.log.info("auto-compaction starting /compact", {
          ...identity,
          usedTokens: command.usedTokens,
          triggerTokens: command.triggerTokens,
          ...(command.reason ? { reason: command.reason } : {}),
        });
        let result: CompactStartResult | undefined;
        try {
          const afterTurnId = entry.lastEndedTurnId === "*" ? undefined : entry.lastEndedTurnId;
          result = await this.host.startCompact({ ...identity, ...(afterTurnId ? { afterTurnId } : {}) });
        } catch (error) {
          this.host.log.warn("auto-compaction start refused", {
            ...identity, error: error instanceof Error ? error.message : String(error),
          });
        }
        if (!result) {
          await this.apply(entry, {
            kind: "dispatch-refused",
            context: await this.context(entry, { includeSupport: true }),
          });
          return;
        }
        if (result.status === "busy") {
          if (result.ready) this.waitForStartReadiness(entry, result.ready);
          await this.apply(entry, { kind: "dispatch-deferred" });
          return;
        }
        const turnId = compactionTurnId(entry.backend, entry.threadId, result.turnId);
        await this.apply(entry, {
          kind: "dispatch-accepted",
          ...(turnId ? { turnId } : {}),
          context: await this.context(entry, { includeSupport: false }),
        });
        return;
      }
      case "start-continuation":
        try {
          await this.host.startContinuation({
            ...identity, ...(entry.steeredTurnId ? { afterTurnId: entry.steeredTurnId } : {}),
          });
        } catch (error) {
          // One attempt. The operator sees the compaction in the transcript.
          this.host.log.warn("auto-compaction continuation failed", {
            ...identity, error: error instanceof Error ? error.message : String(error),
          });
        }
    }
  }

  private waitForStartReadiness(entry: ThreadEntry, ready: Promise<void>): void {
    entry.startReadiness = ready;
    const onSettled = () => {
      if (this.threads.get(this.key(entry.backend, entry.threadId)) !== entry) return;
      this.enqueueKnown(entry.backend, entry.threadId, async (current) => {
        if (current.startReadiness !== ready) return;
        current.startReadiness = undefined;
        current.idleRetryNotBefore = undefined;
        if (current.state.phase === "due" && current.lastFill) {
          await this.onFill(current, current.lastFill);
          return;
        }
        if (current.state.phase === "armed" && current.state.lastActivityAt !== undefined) {
          await this.refreshIdlePolicy(current);
          const window = evaluateIdleCompactionWindow({
            lastActivityAt: current.state.lastActivityAt,
            usedTokens: current.state.lastFill,
            now: this.now(),
            policy: current.idlePolicy,
          });
          if (window.kind === "due" || window.kind === "expired") {
            await this.apply(current, {
              kind: "idle-tick",
              now: this.now(),
              policy: current.idlePolicy,
              context: await this.context(current, { includeSupport: window.kind === "due" }),
            });
          } else {
            this.syncIdleTimer(current);
          }
        }
      });
    };
    void ready.then(onSettled, onSettled);
  }

  private syncIdleTimer(
    entry: ThreadEntry,
    options: { ended?: boolean; endedTurnId?: string } = {},
  ): void {
    const activeTurnId = this.host.activeTurnId(entry);
    const activeTurnStillRunning = activeTurnId !== undefined
      && !(options.ended && (!options.endedTurnId || activeTurnId === options.endedTurnId));
    if (
      entry.state.phase !== "armed"
      || entry.startReadiness
      || activeTurnStillRunning
    ) {
      this.clearIdleTimer(entry);
      return;
    }
    const now = this.now();
    const window = evaluateIdleCompactionWindow({
      lastActivityAt: entry.state.lastActivityAt,
      usedTokens: entry.state.lastFill,
      now,
      policy: entry.idlePolicy,
    });
    if (window.kind !== "wait" && window.kind !== "due") {
      this.clearIdleTimer(entry);
      return;
    }
    const targetAt = window.kind === "wait"
      ? window.compactAt
      : Math.max(now, entry.idleRetryNotBefore ?? now);
    if (targetAt >= window.expiresAt) {
      // Backed-off retry would land after the prompt cache already expired.
      this.clearIdleTimer(entry);
      return;
    }
    const delayMs = Math.max(0, targetAt - now);
    if (entry.idleTimer !== undefined && entry.idleScheduledAt === targetAt) return;
    this.clearIdleTimer(entry);
    const setTimer = this.host.setTimer ?? ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return timer;
    });
    entry.idleScheduledAt = targetAt;
    entry.idleTimer = setTimer(() => {
      entry.idleTimer = undefined;
      entry.idleScheduledAt = undefined;
      this.enqueueKnown(entry.backend, entry.threadId, async (current) => {
        const policy = await this.refreshIdlePolicy(current);
        const tickNow = this.now();
        const currentWindow = evaluateIdleCompactionWindow({
          lastActivityAt: current.state.lastActivityAt,
          usedTokens: current.state.lastFill,
          now: tickNow,
          policy,
        });
        await this.apply(current, {
          kind: "idle-tick",
          now: tickNow,
          policy,
          context: await this.context(current, { includeSupport: currentWindow.kind === "due" }),
        });
      });
    }, delayMs);
  }

  private clearIdleTimer(entry: ThreadEntry): void {
    if (entry.idleTimer === undefined) return;
    (this.host.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)))(entry.idleTimer);
    entry.idleTimer = undefined;
    entry.idleScheduledAt = undefined;
  }

  private syncSettleTimer(entry: ThreadEntry): void {
    const settling = entry.state.phase === "compacting" && entry.state.turnEnded === true;
    if (!settling) {
      this.clearSettleTimer(entry);
      return;
    }
    if (entry.settleTimer !== undefined) return;
    const setTimer = this.host.setTimer ?? ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return timer;
    });
    entry.settleTimer = setTimer(() => {
      entry.settleTimer = undefined;
      this.enqueueKnown(entry.backend, entry.threadId, async (current) => this.apply(current, {
        kind: "settle-timeout",
        context: await this.context(current, {
          includeSupport:
            current.state.phase === "compacting"
            && current.state.turnEnded === true
            && current.state.via === "steer"
            && !current.state.startUsed,
        }),
      }));
    }, AUTO_COMPACTION_SETTLE_MS);
  }

  private clearSettleTimer(entry: ThreadEntry): void {
    if (entry.settleTimer === undefined) return;
    (this.host.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)))(entry.settleTimer);
    entry.settleTimer = undefined;
  }

  /** The live event and transcript recovery read expose the same owner state. */
  private status(entry: ThreadEntry): AppServerThreadAutoCompactionStatus | undefined {
    const { state, threshold } = entry;
    // A thread no rule covers has nothing to show until a rule applies.
    if (entry.published === undefined && !threshold && state.phase === "armed") return;
    return {
      threadId: entry.threadId,
      phase: state.phase,
      ...(state.turnId && !state.turnEnded ? { turnId: state.turnId } : {}),
      ...(threshold
        ? {
            triggerTokens: threshold.triggerTokens,
            effectiveContextWindow: threshold.effectiveContextWindow,
            reportedContextWindow: threshold.reportedContextWindow,
          }
        : {}),
      ...(state.via ? { via: state.via } : {}),
      ...(state.dispatchedAtTokens !== undefined ? { dispatchedAtTokens: state.dispatchedAtTokens } : {}),
      ...(state.heldReason ? { heldReason: state.heldReason } : {}),
    };
  }

  /** Publishes when the phase, its active turn or the threshold changes. */
  private async publishState(entry: ThreadEntry): Promise<void> {
    const params = this.status(entry);
    if (!params) return;
    const signature = JSON.stringify(params);
    if (signature === entry.published) return;
    entry.published = signature;
    await this.host.publish({
      backend: entry.backend,
      notification: { method: "thread/autoCompaction/updated", params },
    }).catch((error: unknown) => {
      this.host.log.warn("auto-compaction state publish failed", {
        backend: entry.backend,
        threadId: entry.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

/** The registry calls the monitor needs, so tests can supply a fake. */
export type AutoCompactionRegistry = {
  onEvent(listener: (event: AgentEvent) => void | Promise<void>): () => void;
  getActiveTurnForThread(params: { backend: AppServerBackendKind; threadId: string }): { turnId: string } | undefined;
  autoCompactionSupport(params: { backend: AppServerBackendKind; threadId: string }):
    | Pick<AutoCompactionContext, "canSteer" | "canStart" | "reportsFillOnNextTurn">
    | Promise<Pick<AutoCompactionContext, "canSteer" | "canStart" | "reportsFillOnNextTurn">>;
  resolveAutoCompactionModel(params: { backend: AppServerBackendKind; threadId: string }): Promise<string | undefined>;
  resolveAutoCompactionPromptCacheTier?(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): ClaudePromptCacheTier | undefined | Promise<ClaudePromptCacheTier | undefined>;
  startAutoCompaction(params: {
    backend: AppServerBackendKind;
    threadId: string;
    messageOrigin: AppServerThreadMessageOrigin;
  }): Promise<CompactStartResult>;
  steerAutoCompaction?(params: {
    backend: AppServerBackendKind;
    threadId: string;
    expectedTurnId: string;
    requestId: string;
    messageOrigin: AppServerThreadMessageOrigin;
  }): Promise<Pick<SteerTurnResponse, "disposition">>;
  steerTurn(
    params: {
      backend: AppServerBackendKind;
      threadId: string;
      expectedTurnId: string;
      requestId: string;
      input: { type: "text"; text: string }[];
    },
    origin?: AppServerThreadMessageOrigin,
  ): Promise<Pick<SteerTurnResponse, "disposition">>;
  submitTurnIfIdle(params: {
    backend: AppServerBackendKind;
    threadId: string;
    input: { type: "text"; text: string }[];
    origin?: "automation";
    messageOrigin?: AppServerThreadMessageOrigin;
  }): Promise<{ status: string }>;
  continuationMessageOrigin(
    notice: AppServerThreadMessageOrigin,
    earlier: { backend: AppServerBackendKind; threadId: string; turnId?: string },
  ): Promise<AppServerThreadMessageOrigin>;
  publishLocalEvent(event: AgentEvent): Promise<void>;
};

export function createRegistryAutoCompactionMonitor(params: {
  registry: AutoCompactionRegistry;
  resolveSavedRules: () => readonly DesktopAutoCompactionRule[];
  log: ThreadAutoCompactionHost["log"];
  now?: ThreadAutoCompactionHost["now"];
  setTimer?: ThreadAutoCompactionHost["setTimer"];
  clearTimer?: ThreadAutoCompactionHost["clearTimer"];
}): ThreadAutoCompactionMonitor {
  const { registry } = params;
  return new ThreadAutoCompactionMonitor({
    onEvent: (listener) => registry.onEvent(listener),
    resolveSavedRules: params.resolveSavedRules,
    resolveThreadModel: (identity) => registry.resolveAutoCompactionModel(identity),
    ...(registry.resolveAutoCompactionPromptCacheTier
      ? { resolvePromptCacheTier: (identity) => registry.resolveAutoCompactionPromptCacheTier!(identity) }
      : {}),
    activeTurnId: (identity) => registry.getActiveTurnForThread(identity)?.turnId,
    support: (identity) => registry.autoCompactionSupport(identity),
    steerCompact: async ({ turnId, requestId, ...identity }) => {
      assertDesktopProviderAutomationAllowed({
        provider: identity.backend,
        callerOrigin: "automation",
      });
      const request = { ...identity, expectedTurnId: turnId, requestId };
      const result = registry.steerAutoCompaction
        ? await registry.steerAutoCompaction({ ...request, messageOrigin: AUTO_COMPACTION_ORIGIN })
        : await registry.steerTurn({ ...request, input: [{ type: "text", text: "/compact" }] }, AUTO_COMPACTION_ORIGIN);
      return result.disposition === "steered" ? "steered" : "deferred";
    },
    startCompact: async ({ afterTurnId, ...identity }) => {
      assertDesktopProviderAutomationAllowed({
        provider: identity.backend,
        callerOrigin: "automation",
      });
      return await registry.startAutoCompaction({
        ...identity,
        messageOrigin: await registry.continuationMessageOrigin(AUTO_COMPACTION_ORIGIN, { ...identity, turnId: afterTurnId }),
      });
    },
    startContinuation: async ({ afterTurnId, ...identity }) => {
      assertDesktopProviderAutomationAllowed({
        provider: identity.backend,
        callerOrigin: "automation",
      });
      const result = await registry.submitTurnIfIdle({
        ...identity,
        input: [{ type: "text", text: AUTO_COMPACTION_CONTINUATION_TEXT }],
        origin: "automation",
        messageOrigin: await registry.continuationMessageOrigin(AUTO_COMPACTION_ORIGIN, { ...identity, turnId: afterTurnId }),
      });
      if (result.status !== "started") throw new Error("The thread was busy; its next turn carries the work on.");
    },
    publish: (event) => registry.publishLocalEvent(event),
    log: params.log,
    ...(params.now ? { now: params.now } : {}),
    ...(params.setTimer ? { setTimer: params.setTimer } : {}),
    ...(params.clearTimer ? { clearTimer: params.clearTimer } : {}),
  });
}
