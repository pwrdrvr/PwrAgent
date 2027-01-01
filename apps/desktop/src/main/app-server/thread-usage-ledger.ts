import type { TurnEventDelivery, TurnEventObserver } from "./turn-event-observer";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { RegistryHostPorts } from "./registry-host-ports";
import type { RegistryContext, RegistryHost } from "./registry-context";
import type { ManagedReviewService } from "./managed-review-service";
import type { SubAgentMonitorService } from "./subagent-monitor-service";
import { logUnpricedThreadUsageLine } from "./unpriced-usage-line-log";
import {
  indexTokenMiserCachedReplays,
  indexTokenMiserPricingLines,
  type TokenMiserCachedReplayIndex,
} from "./token-miser-ledger-index";
import {
  addTokenMiserGateAccountingTotals,
  isTokenMiserAuxiliaryHelper,
  totalTokenMiserGateAccountings,
} from "@pwragent/shared/token-miser-savings-summary";
import { isTokenMiserSubAgent } from "@pwragent/shared/subagent-kind";
import { threadContextWindowReading } from "@pwragent/shared/thread-context-window";
import { readUuidV7Timestamp } from "@pwragent/shared/uuid-v7";
import {
  buildMonitorJobHeuristicPrompt,
  MonitorJobHeuristicDetector,
  MONITOR_JOB_HEURISTIC_SCHEMA,
  MONITOR_JOB_HEURISTIC_SYSTEM,
  MonitorJobSuggestionDetector,
  MONITOR_JOB_SUGGESTION,
  TIGHT_POLLING_SUGGESTION,
  CLAUDE_MONITOR_JOB_SUGGESTION,
  isCiWaitCommand,
  parseMonitorJobHeuristicDecision,
  type MonitorJobHeuristicEvidence,
  type MonitorJobSuggestionKind,
} from "./monitor-job-suggestion";
import { MONITOR_JOB_SUGGESTION_ORIGIN } from "./host-notice-steer-origins";
import { TokenMiserPricingPage } from "./token-miser-pricing-page";
import { LiveGatePricingLines, LivePricingLines, LivePricingMap } from "./live-pricing-lines";
import { isCodexPricingLine, priceLocalModelUsage } from "@pwragent/shared/local-model-pricing";
import {
  type ThreadDisplayCards,
} from "./thread-display";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  type AgentEvent,
  type SteerTurnRequest,
  type SteerTurnResponse,
} from "@pwragent/shared/contracts/agent";
import {
  type AppServerThreadActivityEntry,
  type AppServerThreadMessageOrigin,
  type AppServerThreadReplay,
  type AppServerBackendKind,
  type ThreadToolAccounting,
  type ThreadToolInvocationAlert,
  type ThreadToolInvocationRecord,
  type ThreadTokenMiserSavings,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  type DesktopSpendAlertPolicy,
  type DesktopToolOutputAlertPolicy,
} from "@pwragent/shared/contracts/settings";
import {
  type NavigationSnapshot,
  type ThreadOverlayState,
  type ThreadSubAgentSummary,
  buildThreadIdentityKey,
  isAcpBackendId,
} from "@pwragent/shared/contracts/navigation";
import { type AcpUsageTurnCompletion, type ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import {
  TOOL_OUTPUT_CAP_CHARS,
  toolOutputWarningChars,
} from "@pwragent/shared/contracts/tool-output-incidents";
import { type TokenMiserDiagnosticContext } from "../token-miser/token-miser-diagnostics";
import { type TokenMiserServiceOptions } from "../token-miser/token-miser-service";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import {
  tokenMiserMetadataBackend,
  type TokenMiserCodeModeOutputPayload,
  type TokenMiserObjectMetadata,
} from "../token-miser/token-miser-types";
import {
  type ResolvedAgentToolMcpCallContext,
} from "../agent-tools/agent-tool-mcp-server";
import {
  classifyDeterministicNoisyReason,
  detectLargeToolOutput,
  detectNoisyPolling,
  FileAndImageReadTracker,
  isEmptyPollingOutput,
  mergeLargeToolOutputIncident,
  mergeStreamedToolInvocationDeltas,
  mergeToolInvocationLifecycleWithStreamedOutput,
  normalizeCodeModePollingCommand,
  pollingMetadataFromNotification,
  toolAccountingLookbackSince,
  toolInvocationFromNotification,
  normalizeToolInvocationCommand,
  toolInvocationReviewInputFromNotification,
  type PollingToolInvocationRecord,
  type ToolOutputIncidentAggregate,
} from "./tool-invocation-accounting";
import { detectUsageSpendAlerts, spendThresholdMicros } from "./usage-spend-alerts";
import { getMainLogger } from "../log";
import {
  completedAtFromTerminalNotification,
  normalizeNotificationTimestamp,
  readNotificationItemType,
  textFragmentsFromCodexNotification,
  turnIdFromTerminalNotification,
} from "./backend-registry-notifications";
import {
  type ClaudeTurnTimes,
  type DeferredThreadPricing,
  type DerivedLiveThreadTokenUsage,
  type LiveThreadContextWindowObservation,
  type LiveThreadRequestUsage,
  type LiveThreadUsageAggregate,
  type LiveThreadUsageBatch,
  type LiveThreadUsageEmitWork,
  type ObservedContextReplayCursor,
  type ObservedContextReplayTally,
  type ObservedContextWindowDrop,
  type PendingLiveThreadUsageLine,
  type RecentlyCompletedThreadUsageTurn,
  type ReportedCompactionRequestBoundary,
  type TaskMonitorTokenUsageBreakdown,
  type ThreadPricingLedger,
  type TokenMiserLedgerIndexes,
} from "./backend-registry-types";
import {
  LIVE_THREAD_USAGE_FLUSH_INTERVAL_MS,
  TOOL_INCIDENT_RETRY_INTERVAL_MS,
  USAGE_TURN_REPAIR_BATCH_LIMIT,
  USAGE_TURN_REPAIR_PEER_QUIET_MS,
} from "./backend-registry-runtime-helpers";
import {
  parseActiveTurnKey,
  taskMonitorThreadKey,
} from "./thread-turn-keys";
import {
  readNonEmptyString,
  readOptionalString,
  readRecord,
} from "./backend-registry-notification-values";
import {
  COMPACTION_NOTIFICATION_DEDUP_WINDOW_MS,
  addTaskMonitorTokenUsage,
  buildForkBaselineUsageLine,
  buildLiveThreadUsageLine,
  buildTaskMonitorUsageLine,
  buildTaskMonitorUsageSnapshot,
  buildTaskMonitorUsageTotals,
  buildThreadCompactionIdentity,
  canSubtractTaskMonitorTokenUsage,
  claudeTurnTimes,
  collectThreadUsageLinesFromReplay,
  detectObservedContextWindowDrop,
  foldLiveThreadRequestUsage,
  foldObservedContextReplay,
  formatTaskMonitorNumber,
  isEmptyTaskMonitorTokenUsage,
  mergeThreadPricingLines,
  priceBoundedCommandDelivery,
  readTaskMonitorTokenUsageRecords,
  readThreadCompactionBoundary,
  readUsageBoolean,
  readUsageNumber,
  readUsageString,
  resolveLiveThreadUsageTiming,
  resolveTokenMiserGateAccounting,
  subtractTaskMonitorTokenUsage,
  taskMonitorTokenUsageEqual,
  tokenMiserMonitorId,
  tokenMiserSubAgentProjectionChanged,
  withLegacyTokenMiserReplayAccounting,
  withLiveCodexNativeSubAgentUsage,
  withLiveTaskMonitorUsage,
} from "./thread-usage-math";
import { isDevelopment, logDebug } from "./registry-debug-log";

const backendRegistryLog = getMainLogger("pwragent:backend-registry");
const TOKEN_MISER_LEDGER_BATCH_SIZE = 64;
const TOKEN_MISER_LEGACY_CLEANUP_DELAY_MS = 30_000;

function supportsTokenMiserLedgerBackend(backend: AppServerBackendKind): boolean {
  return (
    backend === "codex"
    || backend === "claude"
    || backend === "acp:antigravity"
    || backend === "acp:opencode"
  );
}

type ReplayGate = Pick<TokenMiserObjectMetadata, "objectId" | "threadId" | "createdAt"
  | "backend" | "captureBackend"
  | "cachedReplayCount" | "lastParentCumulativeInputTokens" | "parentRequestsObservedAfterGate">;

type TokenMiserLedgerWriteOptions = {
  publishPricing?: boolean;
  historical?: boolean;
  chargesOnly?: boolean;
  staleGateCards?: Set<string>;
};

type ToolOutputStream = {
  total: ThreadToolInvocationRecord;
  sinceAlert?: ThreadToolInvocationRecord;
  alerted: boolean;
};

/** Collaborators the composition root builds for this module. */
export interface ThreadUsageLedgerDependencies {
  readonly managedReviewService: ManagedReviewService;
  readonly subAgentMonitorService: SubAgentMonitorService;
}

/**
 * Registry-owned state and turn operations the usage ledger reads. The
 * registry's construction ports satisfy it; this module never imports the
 * registry. The Codex turn-activity set stays registry-owned, and so does
 * the Codex account summary: capturing a turn's usage account can update it.
 */
export interface ThreadUsageLedgerHost extends Pick<RegistryHostPorts,
  "getActiveTurnForThread" | "liveProfileRuntimeInstanceIds"
  | "liveSubAgentMonitorIds"
  | "turnLimitObservation"
> {
  readonly codexBackendSummary: BackendSummary | undefined;
  readonly registrySessionStartedAt: number;
  readonly resolveCodexLocalModelIdsFn: () => string[];
  readonly resolveTokenMiserEnabledFn: () => boolean;
  readonly resolveTokenMiserPollingReviewsEnabledFn: () => boolean;
  readonly runtimeInstanceId: string;
  readonly spendAlertPolicy: DesktopSpendAlertPolicy;
  readonly tokenMiserStore: TokenMiserStore | undefined;
  readonly toolOutputAlertPolicy: DesktopToolOutputAlertPolicy;
  captureUsageAccount(backend: AppServerBackendKind, threadId?: string): Promise<string | undefined>;
  steerTurn(
    params: SteerTurnRequest,
    messageOrigin?: AppServerThreadMessageOrigin,
  ): Promise<SteerTurnResponse>;
}

/**
 * The usage and Token Miser domain of the backend registry: live usage lines
 * and their flush window, the pricing publications they drive, usage-turn
 * accounts and the startup and shutdown repairs of the turn ledger, context
 * replay and compaction boundaries, the Token Miser ledger with its live
 * gates, and tool-invocation accounting with the monitor-job suggestions it
 * raises.
 */
export class ThreadUsageLedger {
  private readonly context: RegistryContext;
  private readonly host: RegistryHost<ThreadUsageLedgerHost>;
  private readonly managedReviewService: ManagedReviewService;
  private readonly subAgentMonitorService: SubAgentMonitorService;

  constructor(
    context: RegistryContext,
    dependencies: ThreadUsageLedgerDependencies,
    host: RegistryHost<ThreadUsageLedgerHost>,
  ) {
    this.context = context;
    this.host = host;
    this.managedReviewService = dependencies.managedReviewService;
    this.subAgentMonitorService = dependencies.subAgentMonitorService;
  }

  turnEventObservers(): Record<"barrier" | "terminal" | "accounting" | "finish", TurnEventObserver> {
    return {
      barrier: { name: "usage-terminal-barrier", onTurnTerminal: async (delivery) => { await delivery.precedingLiveThreadUsageBarrier; } },
      terminal: { name: "usage-terminal", onTurnTerminal: (delivery) => this.observeUsageTerminal(delivery) },
      accounting: { name: "usage-accounting", onEvent: (delivery) => this.observeUsageAccounting(delivery) },
      finish: { name: "usage-finish", onEvent: (delivery) => this.observeUsageFinish(delivery) },
    };
  }

  private async observeUsageTerminal(delivery: TurnEventDelivery): Promise<void> {
    const event = delivery.event as AgentEvent & { notification: Extract<AppServerNotification, { method: "turn/completed" | "turn/failed" | "turn/cancelled" }> };
    const completedTurnId = turnIdFromTerminalNotification(event.notification);
    const completedAt = completedAtFromTerminalNotification(event.notification) ?? Date.now();
    const awaitingAcpResult = event.notification.method === "turn/cancelled"
      && event.notification.params.acpPromptSettling === true;
    let acpCompletion = completedTurnId && isAcpBackendId(event.backend) && !awaitingAcpResult
      ? this.takeAcpUsageCompletion(event, event.backend, completedTurnId, completedAt)
      : undefined;
    let resolvedAccountKey: string | undefined;
    let accountKeyResolved = false;
    const resolveLimitObservation = async () => {
      if (!completedTurnId) return undefined;
      if (!accountKeyResolved) {
        resolvedAccountKey = await this.usageAccountForTurn(
          event.backend,
          event.notification.params.threadId,
          completedTurnId,
        );
        accountKeyResolved = true;
      }
      const limits = this.host().turnLimitObservation(event.backend);
      return resolvedAccountKey && limits?.accountKey === resolvedAccountKey ? limits : undefined;
    };
    if (completedTurnId) {
      const usageKey = [
        event.backend,
        event.notification.params.threadId,
        completedTurnId,
        "live-token-usage",
      ].join(":");
      if (this.pendingLiveThreadUsageLineRecords.has(usageKey)) {
        const limitObservation = await resolveLimitObservation();
        const pending = this.pendingLiveThreadUsageLineRecords.get(usageKey);
        if (pending) {
          this.setPendingLiveThreadUsageLine(usageKey, {
            ...pending,
            ...(acpCompletion ? { acpCompletion } : {}),
            ...(limitObservation ? { limitObservation } : {}),
            line: {
              ...pending.line,
              completedAt,
            },
          });
          // The pending line, limit snapshot, and ACP context share the existing flush.
          acpCompletion = undefined;
        }
      }
    }
    // The final usage line, the turn's end time, and the turn's Token Miser
    // gates each change this thread's pricing. Publish once after all
    // three, before the terminal event reaches listeners.
    const terminalPricingThread = {
      backend: event.backend,
      threadId: event.notification.params.threadId,
    };
    const flushedPricing = await this.flushLiveThreadUsageLines({
      deferPricingFor: terminalPricingThread,
    });
    let terminalPricingChanged = flushedPricing !== undefined;
    const notification = event.notification as {
      params: {
        threadId: string;
        turnId?: string;
        turn?: {
          id?: string;
        };
      };
    };
    const turnId = completedTurnId;
    try {
      // A worker's turn end is where its card takes the usage held live.
      await this.subAgentMonitorService.persistLiveCodexNativeSubAgentUsage(event.notification.params.threadId);
      // Managed review and task monitor usage lines flush before review/monitor
      // terminal handlers write their terminal cards.
      const monitorPricingChanged = await this.subAgentMonitorService.persistLiveTaskMonitorUsage?.({
        backend: event.backend,
        threadId: event.notification.params.threadId,
        turnId: completedTurnId,
        persistCards: false,
        deferPricingFor: terminalPricingThread,
      }) ?? false;
      terminalPricingChanged ||= monitorPricingChanged;
      // The final token snapshot can precede this notification, with no
      // later usage event to carry the end time into the pricing row.
      if (turnId && this.context.stores.usage.completeThreadUsageTurn) {
        const limitObservation = await resolveLimitObservation();
        const completed = await this.context.stores.usage.completeThreadUsageTurn({
          backend: event.backend,
          threadId: notification.params.threadId,
          turnId,
          completedAt,
          limitObservation,
          ...(acpCompletion ? { acpCompletion } : {}),
        });
        terminalPricingChanged ||= completed;
      }
      if (supportsTokenMiserLedgerBackend(event.backend)) {
        const gatesChangedPricing = await this.flushPendingTokenMiserLedger({
          backend: event.backend,
          publishPricing: false,
          threadId: notification.params.threadId,
        });
        terminalPricingChanged ||= gatesChangedPricing;
      }
    } finally {
      // A failed later step must not withhold the pricing already written.
      if (terminalPricingChanged) {
        try {
          await this.emitThreadPricingUpdated({
            ...(flushedPricing?.activeTurnIds.length
              ? { activeTurnIds: flushedPricing.activeTurnIds }
              : {}),
            updatedTurnId: turnId,
            ...terminalPricingThread,
          });
        } catch (error) {
          backendRegistryLog.warn("turn end pricing update failed", {
            backend: event.backend,
            error: error instanceof Error ? error.message : String(error),
            threadId: notification.params.threadId,
          });
        }
      }
    }
  }

  private async observeUsageAccounting(delivery: TurnEventDelivery): Promise<void> {
    const { event, liveThreadUsageWork } = delivery;
    this.observeAcpContextWindow(event);
    const pricingAt = await this.recordLiveThreadUsage(event, liveThreadUsageWork);
    if (liveThreadUsageWork) {
      delivery.event = { ...event, usagePricingAt: pricingAt ?? liveThreadUsageWork.observedAt };
    }
    // Token Miser is a fail-open accounting feature; a filesystem error in it
    // must not abort the pipeline before `emitToListeners`, which would drop
    // the notification the renderer is waiting on.
    // Token Miser is fail-open accounting: a filesystem error in it must not
    // abort the pipeline before `emitToListeners`, which would drop the
    // notification the renderer is waiting on.
    await this.runTokenMiserSideEffect(
      "recordTokenMiserParentModelRequest",
      () => this.recordTokenMiserParentModelRequest(event),
    );
    await this.handleThreadCompactionReplayBoundary(event);
    await this.recordToolInvocationAccounting(event);
    if (
      event.federationTarget?.scope !== "remote"
      && supportsTokenMiserLedgerBackend(event.backend)
      && event.backend !== "codex"
      && (
        event.notification.method === "turn/completed"
        || event.notification.method === "turn/failed"
        || event.notification.method === "turn/cancelled"
      )
    ) {
      const terminalThreadId = event.notification.params.threadId;
      await this.runTokenMiserSideEffect("flushThreadReplayUpdates", async () => {
        await this.host().tokenMiserStore?.flushThread(terminalThreadId);
      });
    }
    this.forgetCompletedTurnReplayObservations(event);
  }

  private observeUsageFinish(delivery: TurnEventDelivery): void {
    const { liveThreadUsageWork } = delivery;
    if (liveThreadUsageWork) {
      this.finishLiveThreadUsageEmitWork(liveThreadUsageWork);
    }
  }

  /** Recently ended turns by thread, for the sub-agent monitor's reads. */
  get recentlyCompletedThreadUsageTurnRecords(): ReadonlyMap<string, RecentlyCompletedThreadUsageTurn> {
    return this.recentlyCompletedThreadUsageTurns;
  }

  /** Each thread's latest observed request cursor, for the Token Miser service's reads. */
  get liveThreadReplayInputCursorRecords(): ReadonlyMap<string, ObservedContextReplayCursor> {
    return this.liveThreadReplayInputCursor;
  }

  /** Live usage lines waiting for the next flush, for the registry's reads. */
  get pendingLiveThreadUsageLineRecords(): ReadonlyMap<string, PendingLiveThreadUsageLine> {
    return this.pendingLiveThreadUsageLines;
  }

  /** Live Token Miser gate cards by parent thread, then monitor id, for the registry's reads. */
  get liveTokenMiserSubAgentRecords(): ReadonlyMap<string, ReadonlyMap<string, ThreadSubAgentSummary>> {
    return this.liveTokenMiserSubAgents;
  }

  /** Replaces a pending live usage line; the hub stamps a terminal turn's end on it. */
  setPendingLiveThreadUsageLine(usageKey: string, line: PendingLiveThreadUsageLine): void {
    const scope = this.pendingPricingScope(line);
    const previous = this.pendingLiveThreadUsageLines.get(usageKey);
    if (previous && this.pendingPricingScope(previous) !== scope) {
      this.removePendingLiveThreadUsageLine(usageKey);
    }
    this.pendingLiveThreadUsageLines.set(usageKey, line);
    const index = this.pendingPricingByScope.get(scope) ?? new LivePricingLines();
    index.set(usageKey, line.line);
    this.pendingPricingByScope.set(scope, index);
  }

  private pendingPricingScope({ backend, line }: PendingLiveThreadUsageLine): string {
    return JSON.stringify([backend, line.parentThreadId ?? line.threadId]);
  }

  private removePendingLiveThreadUsageLine(usageKey: string): void {
    const previous = this.pendingLiveThreadUsageLines.get(usageKey);
    if (!previous) return;
    this.pendingLiveThreadUsageLines.delete(usageKey);
    const scope = this.pendingPricingScope(previous);
    const index = this.pendingPricingByScope.get(scope);
    index?.delete(usageKey);
    if (!index?.size) this.pendingPricingByScope.delete(scope);
  }

  /** Holds a gate's metadata until its usage is recorded; the Token Miser store reports each update. */
  rememberPendingTokenMiserInterception(metadata: TokenMiserObjectMetadata): void {
    this.pendingTokenMiserInterceptions.set(metadata.objectId, metadata);
  }

  private readonly usageTurnAccounts = new Map<string, Promise<string | undefined>>();

  /** Turn start times reported on turn/started, keyed like usageTurnAccounts. */
  private readonly usageTurnStartTimes = new Map<string, number>();
  private readonly acpTurnContexts = new Map<string, NonNullable<AcpUsageTurnCompletion["context"]>>();

  private observeAcpContextWindow(event: AgentEvent): void {
    const { notification, backend } = event;
    const isAcp = isAcpBackendId(backend);
    if (notification.method !== "thread/contextWindow/updated"
      || (!isAcp && backend !== "claude")
      || event.federationTarget?.scope === "remote") return;
    const { source, turnId, threadId, usedTokens, modelContextWindow } = notification.params;
    if (source || typeof threadId !== "string" || !threadId
      || typeof usedTokens !== "number" || !Number.isFinite(usedTokens) || usedTokens < 0
      || typeof modelContextWindow !== "number" || !Number.isFinite(modelContextWindow) || modelContextWindow <= 0) return;
    if (usedTokens > 0) {
      this.host().tokenMiserStore?.recordParentContextTokens({
        backend,
        threadId,
        usedTokens,
      });
    }
    if (!isAcp || typeof turnId !== "string" || !turnId) return;
    const recent = this.recentlyCompletedThreadUsageTurns.get([backend, threadId].join(":"));
    if (recent?.turnId === turnId && !recent.acpPromptSettling) return;
    const key = JSON.stringify([backend, threadId, turnId]);
    const previous = this.acpTurnContexts.get(key);
    this.acpTurnContexts.set(key, {
      firstContextTokens: previous?.firstContextTokens ?? usedTokens,
      firstObservedAt: previous?.firstObservedAt ?? Date.now(),
      finalContextTokens: usedTokens,
      peakContextTokens: Math.max(previous?.peakContextTokens ?? 0, usedTokens),
      modelContextWindow,
    });
    if (this.acpTurnContexts.size > 1_000) {
      this.acpTurnContexts.delete(this.acpTurnContexts.keys().next().value!);
    }
  }

  private takeAcpUsageCompletion(
    event: AgentEvent,
    backend: AcpUsageTurnCompletion["backend"],
    turnId: string,
    completedAt: number,
  ): AcpUsageTurnCompletion | undefined {
    if (event.federationTarget?.scope === "remote") return;
    const threadId = readRecord(event.notification.params)?.threadId;
    if (typeof threadId !== "string") return;
    const key = JSON.stringify([backend, threadId, turnId]);
    const context = this.acpTurnContexts.get(key);
    this.acpTurnContexts.delete(key);
    const compacted = event.notification.method === "turn/completed"
      && event.notification.params.completedAcpCompactionRequest === true;
    return context || compacted
      ? { backend, threadId, turnId, completedAt, context, ...(compacted ? { compacted: true } : {}) }
      : undefined;
  }

  /**
   * Latest context-window fill for a thread across in-flight live observations
   * and persisted `thread_usage_turns`, excluding readings at or before
   * `afterObservedAt` or any recorded or buffered compaction.
   */
  async readLatestThreadContextWindow(params: {
    backend: AppServerBackendKind;
    threadId: string;
    afterObservedAt?: number;
  }): Promise<{ usedTokens: number; modelContextWindow: number } | undefined> {
    let floorObservedAt = params.afterObservedAt;
    let inMemoryBest: { observedAt: number; usedTokens: number; modelContextWindow: number } | undefined;

    // Single pass over pendingLiveThreadUsageLines: track both buffered ACP
    // compaction boundaries and the newest valid buffered reading.
    if (this.pendingLiveThreadUsageLines.size > 0) {
      for (const entry of this.pendingLiveThreadUsageLines.values()) {
        const { line } = entry;
        if (entry.backend !== params.backend || line.threadId !== params.threadId) continue;
        if (entry.acpCompletion?.compacted) {
          const compactedAt = entry.acpCompletion.completedAt ?? line.createdAt;
          if (floorObservedAt === undefined || compactedAt > floorObservedAt) {
            floorObservedAt = compactedAt;
          }
          continue;
        }
        const usedTokens = entry.acpCompletion?.context?.finalContextTokens ?? line.finalContextTokens;
        const modelContextWindow = entry.acpCompletion?.context?.modelContextWindow ?? line.modelContextWindow;
        const observedAt = entry.acpCompletion?.completedAt ?? line.createdAt;
        const reading = threadContextWindowReading(usedTokens, modelContextWindow);
        if (!reading) continue;
        if (!inMemoryBest || observedAt >= inMemoryBest.observedAt) {
          inMemoryBest = {
            observedAt,
            usedTokens: reading.totalTokens,
            modelContextWindow: reading.modelContextWindow,
          };
        }
      }
    }

    if (isAcpBackendId(params.backend) && this.acpTurnContexts.size > 0) {
      const prefix = JSON.stringify([params.backend, params.threadId]).slice(0, -1) + ",";
      for (const [key, context] of this.acpTurnContexts) {
        if (!key.startsWith(prefix)) continue;
        const reading = threadContextWindowReading(context.finalContextTokens, context.modelContextWindow);
        if (!reading) continue;
        if (!inMemoryBest || context.firstObservedAt >= inMemoryBest.observedAt) {
          inMemoryBest = {
            observedAt: context.firstObservedAt,
            usedTokens: reading.totalTokens,
            modelContextWindow: reading.modelContextWindow,
          };
        }
      }
    }

    if (inMemoryBest && (floorObservedAt === undefined || inMemoryBest.observedAt > floorObservedAt)) {
      const latestCompactionAt = await this.context.stores.usage.readLatestThreadCompactionAt?.({
        backend: params.backend,
        threadId: params.threadId,
      });
      if (latestCompactionAt === undefined || inMemoryBest.observedAt > latestCompactionAt) {
        return {
          usedTokens: inMemoryBest.usedTokens,
          modelContextWindow: inMemoryBest.modelContextWindow,
        };
      }
      if (floorObservedAt === undefined || latestCompactionAt > floorObservedAt) {
        floorObservedAt = latestCompactionAt;
      }
    }

    return await this.context.stores.usage.readThreadContextWindow?.({
      ...params,
      ...(floorObservedAt !== undefined ? { afterObservedAt: floorObservedAt } : {}),
    });
  }

  private readonly liveThreadUsageBaselines = new Map<
    string,
    TaskMonitorTokenUsageBreakdown
  >();

  private readonly liveThreadUsageCarriedUsage = new Map<
    string,
    TaskMonitorTokenUsageBreakdown
  >();

  private readonly liveThreadUsageCompactionResetPending = new Set<string>();

  // Pre-reset cumulative intervals [baselineTotal, ceilingTotal] for turns
  // that observed a mid-turn counter reset, so a reordered pre-reset snapshot
  // cannot be misread as a giant jump against the post-reset zero baseline.
  private readonly liveThreadUsagePreResetRanges = new Map<
    string,
    Array<{ baselineTotal: number; ceilingTotal: number }>
  >();

  // Durable cumulative total high-water mark loaded once per cold Codex turn
  // after an owner restart so a stale redelivery cannot seed
  // liveCodexThreadCumulativeUsage below what SQLite already persisted.
  private readonly persistedCodexTurnCumulativeHighWater = new Map<
    string,
    { completed: boolean; cumulativeTotalTokens: number }
  >();

  private readonly hydratedCodexCumulativeThreads = new Set<string>();
  private readonly hydratedCodexPriorHighWaterTotals = new Map<string, number>();

  // Codex `total` usage is cumulative for the thread, while `last` is only the
  // latest upstream model request. Keep the preceding turn's cumulative high-
  // water mark so a snapshot first observed after a long multi-request turn
  // is attributed as `total - preceding total`, not mistaken for `last`.
  private readonly liveCodexThreadCumulativeUsage = new Map<
    string,
    {
      observationSequence: number;
      turnId: string;
      usage: TaskMonitorTokenUsageBreakdown;
    }
  >();

  // Once another turn consumes usage, the preceding cumulative snapshot is
  // the upper bound for the older turn. Keep it across start/completion events
  // so a replay cannot charge a later turn's tokens to an earlier ledger row.
  private readonly liveCodexThreadUsageCeilings = new Map<
    string,
    TaskMonitorTokenUsageBreakdown
  >();

  private readonly liveThreadUsageAggregates = new Map<
    string,
    LiveThreadUsageAggregate
  >();

  private readonly liveThreadRequestUsage = new Map<
    string,
    LiveThreadRequestUsage
  >();

  private readonly recentlyCompletedThreadUsageTurns = new Map<
    string,
    RecentlyCompletedThreadUsageTurn
  >();

  // Per-turn tally of observed context replays (key: backend:threadId:turnId).
  private readonly liveThreadReplayObservations = new Map<
    string,
    ObservedContextReplayTally
  >();

  private readonly liveThreadContextWindowObservations = new Map<
    string,
    LiveThreadContextWindowObservation
  >();

  // Per-thread replay cursor (key: backend:threadId): the high-water mark of
  // cumulative `total.inputTokens` (detects a genuinely new model request, so
  // duplicate re-emissions are no-ops) plus the prior request's context size
  // (caps cold-replay attribution). Kept per-thread, not per-turn, so both
  // signals span turn boundaries; per-turn tallies are dropped at turn end but
  // this cursor intentionally survives so late duplicates still dedup.
  private readonly liveThreadReplayInputCursor = new Map<
    string,
    ObservedContextReplayCursor
  >();

  // Semantic boundary at the latest successfully persisted reported
  // compaction. The cursor lets usage-only inference match the exact boundary;
  // the remaining fields reconcile the item lifecycle event with an adjacent
  // item-less `thread/compacted` notification.
  // A later context drop suppresses inference only when its immediately prior
  // request has this exact cursor; an older unattributed database row is not
  // evidence that the new drop was already marked.
  private readonly reportedCompactionRequestBoundaries = new Map<
    string,
    ReportedCompactionRequestBoundary
  >();

  /**
   * Cumulative live usage waiting for one bulk sqlite transaction. The
   * observation sequence preserves event arrival order even if an older
   * event's overlay lookup resolves after a newer event's lookup.
   */
  private readonly pendingLiveThreadUsageLines = new Map<
    string,
    PendingLiveThreadUsageLine
  >();

  private readonly pendingPricingByScope = new Map<string, LivePricingLines>();

  private readonly pendingTokenMiserInterceptions = new Map<
    string,
    TokenMiserObjectMetadata
  >();

  private readonly activeTokenMiserReplayEntries = new Map<
    string,
    Map<string, ReplayGate>
  >();

  /**
   * Per-thread request boundary for Token Miser (key: backend:threadId): the
   * high-water mark of the thread's cumulative `total.inputTokens`.
   *
   * One cursor per thread, not one per gate. The cumulative total is a property
   * of the thread's request sequence, so deciding "is this a new request?" once
   * keeps every gate on the same answer; per-gate marks made the answer depend
   * on when each gate was created. The process epoch passed to the store lets a
   * resumed session re-anchor below the previous process's persisted watermark.
   */
  private readonly liveTokenMiserRequestCursor = new Map<string, number>();

  private readonly tokenMiserRequestEpoch = randomUUID();

  private readonly tokenMiserRequestEpochByCursor = new Map<string, string>();

  private liveTokenMiserScopeKey(
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): string {
    return backend === "codex" ? threadId : `${backend}:${threadId}`;
  }

  private readonly liveTokenMiserSubAgents = new Map<
    string,
    LivePricingMap<ThreadSubAgentSummary>
  >();

  private readonly liveTokenMiserUsageLines = new Map<
    string,
    LivePricingLines
  >();

  private tokenMiserStoragePreparation?: Promise<void>;
  private tokenMiserStoragePrepared = false;
  private tokenMiserReplayStoragePreparation?: Promise<void>;
  private tokenMiserLegacyCleanupTimer?: ReturnType<typeof setTimeout>;
  private tokenMiserLegacyCleanup?: Promise<void>;

  /**
   * The settlement of the last queued live gate publish. Each publish waits
   * for this, so gate cards update in the order the store reported them.
   */
  private tokenMiserLivePublishChain: Promise<void> = Promise.resolve();
  private savingTokenMiserGates?: Map<string, PendingLiveThreadUsageLine | undefined>;
  private tokenMiserLedgerPersistenceChain: Promise<void> = Promise.resolve();

  private readonly tokenMiserHistoryRepairs = new Map<string | undefined, Promise<void>>();
  private readonly repairedTokenMiserHistory = new Set<string | undefined>();
  private readonly tokenMiserChargeRepairs = new Map<string | undefined, Promise<void>>();
  private readonly repairedTokenMiserCharges = new Set<string | undefined>();
  private readonly tokenMiserReplayRestorations = new Map<string, Promise<void>>();
  private readonly restoredTokenMiserReplayThreads = new Set<string>();
  private readonly tokenMiserLiveCompactionBoundaries = new Map<string, number>();

  private liveThreadUsageObservationSequence = 0;

  /**
   * Usage notifications overlap at the JSON-RPC transport. Register each one
   * before `emit` first yields so a later terminal event or close can capture
   * an exact arrival-ordered durability barrier.
   */
  private readonly liveThreadUsageEmitWork = new Set<LiveThreadUsageEmitWork>();

  // Registered synchronously at notification arrival, before the async event
  // pipeline can reorder overlay reads. Each thread's derivation waits for the
  // preceding arrival to publish its cumulative snapshot, while unrelated
  // threads remain fully concurrent.
  private readonly liveThreadUsageDerivationTails = new Map<
    string,
    Promise<void>
  >();

  private pendingLiveThreadUsageTimer: NodeJS.Timeout | undefined;

  /**
   * Serializes timer, terminal, retry, and shutdown drains. A caller awaiting
   * a flush therefore also waits for any batch that was already in flight.
   */
  private liveThreadUsageFlushChain: Promise<void> = Promise.resolve();

  private liveThreadUsagePricingChain: Promise<void> = Promise.resolve();

  private readonly threadPricingPublications = new Map<string, Promise<void>>();

  /** Only failed incident writes enter the retry queue. */
  private readonly pendingToolInvocationDeltas = new Map<
    string,
    ThreadToolInvocationRecord
  >();

  /** Ref-counted invocation ids queued or running on `toolInvocationDeltaFlushChain`. */
  private readonly inFlightToolInvocationDeltaIds = new Map<string, number>();

  private readonly streamsByTurn = new Map<string, Set<string>>();

  /** Counts for active streams. Only alert boundaries release a delta to SQLite. */
  private readonly streamedToolInvocationOutputTotals = new Map<string, ToolOutputStream>();

  /**
   * Short-lived polling samples used only for replay-amplification detection.
   * Persisting every `wait` / `write_stdin` check would turn the detector into
   * a timer-driven sqlite writer, so only incident boundaries reach sqlite.
   */
  private readonly volatileDeferredCheckInvocations = new Map<
    string,
    PollingToolInvocationRecord[]
  >();

  /**
   * Tracks active command items that produced non-empty output since the last
   * `terminalInteraction` poll, so empty `write_stdin` polls can distinguish
   * idle polling from commands actively streaming output.
   */
  private readonly terminalOutputDeltaSeen = new Set<string>();

  private readonly persistedToolInvocationAlertCounts = new Map<string, number>();

  private readonly liveToolOutputIncidents = new Map<
    string,
    ToolOutputIncidentAggregate
  >();

  private readonly triggeredSpendAlertIds = new Set<string>();

  private pendingToolInvocationDeltaTimer: NodeJS.Timeout | undefined;

  /**
   * Serializes every flush and streamed alert boundary so a timer-driven write
   * can never land after the `item/completed` write it accumulated before. The
   * store keeps the terminal status and stops summing once a row is terminal, so an
   * out-of-order delta flush would silently under-count the command's output.
   */
  private toolInvocationDeltaFlushChain: Promise<void> = Promise.resolve();

  private readonly monitorJobSuggestionDetector = new MonitorJobSuggestionDetector();

  private readonly pendingAcpMonitorJobSuggestions = new Map<
    string,
    { turnId: string; kind: MonitorJobSuggestionKind }
  >();

  private readonly monitorJobHeuristicDetector = new MonitorJobHeuristicDetector();

  private readonly readBloatTracker = new FileAndImageReadTracker();

  /**
   * Repair ledger turn times once per profile. Two bugs left them wrong:
   *
   * - Claude turns were dated by reading their UUIDv4 ids as UUIDv7, which
   *   stored starts in years such as 2042 and 6903.
   * - Every launch rewrote each turn's start to its first usage write and
   *   cleared ends the lines did not carry.
   *
   * A Codex turn id is a UUIDv7 that carries the start. PwrAgent's own Claude
   * transcript has each turn's first entry and its recorded end. The store
   * keeps a recovered time only when it is plausible and better than the
   * stored one, and clears any start that is still implausible.
   */
  async repairThreadUsageTurnTimesOnce(): Promise<void> {
    const read = this.context.stores.usage.readThreadUsageTurnTimeRepairCandidates;
    const repair = this.context.stores.usage.repairThreadUsageTurnTimes;
    if (!read || !repair) {
      return;
    }
    const rows = await read.call(this.context.stores.usage);
    // Nothing recorded yet: leave the marker unwritten rather than commit it
    // for an empty ledger. The next launch's read is as cheap.
    if (!rows || rows.length === 0) {
      return;
    }
    const claudeTurns = new Map<string, Map<string, ClaudeTurnTimes>>();
    for (const threadId of new Set(rows.flatMap((row) => row.backend === "claude" ? [row.threadId] : []))) {
      try {
        claudeTurns.set(threadId, claudeTurnTimes(await this.context.providers.claude.readThread(threadId)));
      } catch {
        // A deleted transcript leaves the turn's stored times in place.
      }
    }
    const repairs = rows.flatMap((row) => {
      const claude = row.backend === "claude" && row.turnId
        ? claudeTurns.get(row.threadId)?.get(row.turnId)
        : undefined;
      const startedAt = claude?.startedAt ?? readUuidV7Timestamp(row.turnId);
      const completedAt = row.completedAt === undefined || row.completedAtInferred
        ? claude?.completedAt
        : undefined;
      return startedAt === undefined && completedAt === undefined
        ? []
        : [{
            usageTurnId: row.usageTurnId,
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(completedAt !== undefined ? { completedAt } : {}),
          }];
    });
    const repaired = await repair.call(this.context.stores.usage, { repairs });
    backendRegistryLog.info("usage-turn-time-repair", {
      candidates: rows.length,
      recovered: repairs.length,
      repaired,
    });
  }

  /**
   * Record an end for pricing-ledger turns that no process will ever finish.
   *
   * Each turn runs in an app-server or ACP agent process that one registry
   * owns, and only that registry receives its events. When this is the
   * profile's only live runtime, no process can still report an end for a
   * turn written before this session started, so every such open turn is
   * over. Another live runtime may be running one of its own, and a turn
   * waiting on an approval writes no usage at all, so then only turns with no
   * usage write for a day qualify. The repair marks each end as inferred, so
   * if such a turn is still live, its terminal event replaces the estimate.
   */
  async repairUnfinishedThreadUsageTurnsAtStartup(): Promise<void> {
    const repair = this.context.stores.usage.repairUnfinishedThreadUsageTurns;
    if (!repair) {
      return;
    }
    const liveRuntimeInstanceIds = this.host().liveProfileRuntimeInstanceIds();
    if (!liveRuntimeInstanceIds) {
      return;
    }
    const soleRuntime = liveRuntimeInstanceIds.every(
      (instanceId) => instanceId === this.host().runtimeInstanceId,
    );
    const result = await repair.call(this.context.stores.usage, {
      lastWriteBefore: soleRuntime
        ? this.host().registrySessionStartedAt
        : Math.min(
            this.host().registrySessionStartedAt,
            Date.now() - USAGE_TURN_REPAIR_PEER_QUIET_MS,
          ),
      limit: USAGE_TURN_REPAIR_BATCH_LIMIT,
    });
    if (result.repaired > 0) {
      backendRegistryLog.info("usage-turn-startup-repair", {
        ...result,
        soleRuntime,
      });
    }
  }

  /**
   * Closing stops the app-server and ACP agent processes, which ends every
   * turn still running in them, and no terminal event will arrive for any of
   * them. Record the stop as their end.
   */
  async completeRunningThreadUsageTurnsAtShutdown(): Promise<void> {
    const complete = this.context.stores.usage.completeThreadUsageTurns;
    if (!complete) {
      return;
    }
    const turns = Array.from(this.context.turnState.registeredTurnKeys()).flatMap((key) => {
      const parsed = parseActiveTurnKey(key);
      return parsed ? [parsed] : [];
    });
    if (turns.length === 0) {
      return;
    }
    try {
      await complete.call(this.context.stores.usage, { completedAt: Date.now(), turns });
    } catch (error) {
      backendRegistryLog.warn("usage-turn-shutdown-completion-failed", {
        message: error instanceof Error ? error.message : String(error),
        turns: turns.length,
      });
    }
  }

  /**
   * Pricing's cards: only those its usage lines name, so a thread's thousands
   * of policy gates with no line are never read. The savings fallback sums
   * every gate, so it gets the stored totals, with each live gate swapped in
   * for its stored version.
   */
  async readPricingSubAgents(params: {
    backend: AppServerBackendKind;
    threadId: string;
    pricing: ThreadPricingLedger | undefined;
  }): Promise<Pick<ThreadDisplayCards, "pricingSubAgents" | "tokenMiserGateTotals">> {
    const { backend, threadId } = params;
    const liveIds = this.host().liveSubAgentMonitorIds(backend, threadId);
    const named = new Set(liveIds);
    for (const line of params.pricing?.lines ?? []) {
      if (line.sourceItemId) named.add(line.sourceItemId);
    }
    const stored = await this.context.stores.subAgents.getThreadSubAgents({ backend, threadId, monitorIds: [...named] });
    const storedTotals = await this.context.stores.usage.readThreadTokenMiserGateTotals({ backend, threadId });
    const hasLiveMonitors = this.subAgentMonitorService.hasLiveTaskMonitorUsageForParent?.(backend, threadId) ?? false;
    if (!supportsTokenMiserLedgerBackend(backend)) {
      return {
        pricingSubAgents: hasLiveMonitors
          ? this.mergeLiveTokenMiserSubAgents(threadId, stored, backend)
          : stored,
        tokenMiserGateTotals: storedTotals,
      };
    }
    const liveGates = this.listLiveTokenMiserSubAgents(threadId, backend)
      .filter((card) => isTokenMiserSubAgent(card));
    const liveGateIds = new Set(liveGates.map((card) => card.monitorId));
    const replaced = stored.filter((card) => liveGateIds.has(card.monitorId) && isTokenMiserSubAgent(card));
    return {
      pricingSubAgents: liveGates.length || hasLiveMonitors
        ? this.mergeLiveTokenMiserSubAgents(threadId, stored, backend)
        : stored,
      tokenMiserGateTotals: addTokenMiserGateAccountingTotals(
        addTokenMiserGateAccountingTotals(
          storedTotals,
          totalTokenMiserGateAccountings(liveGates.map((card) => card.tokenMiserAccounting)),
        ),
        totalTokenMiserGateAccountings(replaced.map((card) => card.tokenMiserAccounting)),
        -1,
      ),
    };
  }

  async usageAccountForTurn(
    backend: AppServerBackendKind,
    threadId: string,
    turnId: string | undefined,
  ): Promise<string | undefined> {
    return turnId ? await this.usageTurnAccounts.get(JSON.stringify([backend, threadId, turnId])) : undefined;
  }

  async persistReplayUsageLines(
    replay: AppServerThreadReplay,
  ): Promise<void> {
    const lines = collectThreadUsageLinesFromReplay(replay);
    if (lines.length === 0) {
      return;
    }
    for (const line of lines) {
      logUnpricedThreadUsageLine(line);
    }
    if (typeof this.context.stores.usage.upsertThreadUsageLines === "function") {
      await this.context.stores.usage.upsertThreadUsageLines({ lines, fromReplay: true });
      return;
    }
    if (typeof this.context.stores.usage.upsertThreadUsageLine !== "function") {
      return;
    }
    for (const line of lines) {
      await this.context.stores.usage.upsertThreadUsageLine({ line, fromReplay: true });
    }
  }

  withLiveTokenMiserNavigationSnapshot(
    snapshot: NavigationSnapshot,
  ): NavigationSnapshot {
    if (
      this.liveTokenMiserSubAgents.size === 0
      && !(this.subAgentMonitorService.hasAnyLiveTaskMonitorUsage?.() ?? false)
    ) {
      return snapshot;
    }
    let changed = false;
    const threads = snapshot.threads.map((thread) => {
      if (thread.federation) {
        return thread;
      }
      const hasLiveGates =
        supportsTokenMiserLedgerBackend(thread.source)
        && (this.liveTokenMiserSubAgents.get(
          this.liveTokenMiserScopeKey(thread.id, thread.source),
        )?.size ?? 0) > 0;
      const hasLiveMonitors =
        this.subAgentMonitorService.hasLiveTaskMonitorUsageForParent?.(
          thread.source,
          thread.id,
        ) ?? false;
      if (!hasLiveGates && !hasLiveMonitors) {
        return thread;
      }
      changed = true;
      return {
        ...thread,
        subAgents: this.mergeLiveTokenMiserSubAgents(
          thread.id,
          thread.subAgents,
          thread.source,
        ),
      };
    });
    return changed ? { ...snapshot, threads, unchanged: false } : snapshot;
  }

  /** Gate cards not yet persisted; at most one turn's worth. */
  listLiveTokenMiserSubAgents(
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): ThreadSubAgentSummary[] {
    return [
      ...this.liveTokenMiserSubAgents.get(this.liveTokenMiserScopeKey(threadId, backend))?.values()
      ?? [],
    ];
  }

  /**
   * Everything `mergeLiveTokenMiserSubAgents` overlays on stored cards, for a
   * revision that changes with live state without hashing stored cards.
   */
  readLiveSubAgentRevisionSource(
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): unknown {
    const liveMonitors = (this.subAgentMonitorService.liveTaskMonitorUsageForParent?.(backend, threadId) ?? [])
      .map((entry) => [entry.monitorId, entry.monitorUsage, entry.updatedAt]);
    return [
      this.listLiveTokenMiserSubAgents(threadId, backend),
      backend === "codex"
        ? [...this.subAgentMonitorService.liveCodexNativeSubAgentUsageRecords.get(threadId) ?? []]
        : [],
      ...(liveMonitors.length > 0 ? [liveMonitors] : []),
    ];
  }

  mergeLiveTokenMiserSubAgents(
    threadId: string,
    persisted: readonly ThreadSubAgentSummary[] | undefined,
    backend: AppServerBackendKind = "codex",
  ): ThreadSubAgentSummary[] {
    const byId = new Map(
      (persisted ?? []).map((subAgent) => [subAgent.monitorId, subAgent]),
    );
    for (const subAgent of this.liveTokenMiserSubAgents.get(
      this.liveTokenMiserScopeKey(threadId, backend),
    )?.values() ?? []) {
      byId.set(subAgent.monitorId, subAgent);
    }
    if (backend === "codex") {
      // Only the usage is live; status, name and task stay the stored card's.
      for (const [monitorId, live] of this.subAgentMonitorService.liveCodexNativeSubAgentUsageRecords.get(threadId)
        ?? []) {
        const card = byId.get(monitorId);
        if (card) {
          byId.set(monitorId, withLiveCodexNativeSubAgentUsage(card, live));
        }
      }
    }
    for (const live of this.subAgentMonitorService.liveTaskMonitorUsageForParent?.(backend, threadId) ?? []) {
      const card = byId.get(live.monitorId);
      if (card) {
        byId.set(live.monitorId, withLiveTaskMonitorUsage(card, live));
      }
    }
    return [...byId.values()].sort((left, right) =>
      right.updatedAt - left.updatedAt
      || right.monitorId.localeCompare(left.monitorId)
    );
  }

  async readThreadPricingWithLiveTokenMiser(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadPricingLedger> {
    const pricing = typeof this.context.stores.usage.readThreadPricing === "function"
      ? await this.context.stores.usage.readThreadPricing(params)
      : { lines: [], summaries: [] };
    // Compactions ride the pricing payload rather than a channel of their own:
    // their whole purpose here is to explain a cold replay already in `lines`,
    // and splitting them would let the two arrive out of step.
    const compactions = await this.context.stores.usage.listThreadCompactions?.(params);
    return this.withLiveThreadPricing(params, compactions?.length
      ? { ...pricing, compactions }
      : pricing);
  }

  async readThreadTurnUsage(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnIds: readonly string[];
  }): Promise<ThreadPricingLedger> {
    if (params.turnIds.length === 0) return { lines: [], summaries: [] };
    const lines = await this.context.stores.usage.readThreadTurnUsageLines?.(params) ?? [];
    if (
      !supportsTokenMiserLedgerBackend(params.backend)
      && !(this.subAgentMonitorService.hasLiveTaskMonitorPricingLines?.(params.backend, params.threadId) ?? false)
    ) {
      return { lines, summaries: [] };
    }
    const turns = new Set(params.turnIds);
    const selected = new Map(lines.map((line) => [line.usageLineId, line]));
    let hasLive = false;
    for (const live of this.livePricingCollections(params.threadId, params.backend)) {
      hasLive ||= live.size > 0;
      live.appendForTurns(turns, selected);
    }
    // Use the full ledger's ordering for competing lines from storage and live sources.
    return this.decorateThreadPricing(params.backend, hasLive
      ? mergeThreadPricingLines({ lines: [], summaries: [] }, [...selected.values()])
      : { lines, summaries: [] });
  }

  private withLiveThreadPricing(
    params: { backend: AppServerBackendKind; threadId: string },
    pricing: ThreadPricingLedger,
  ): ThreadPricingLedger {
    if (
      !supportsTokenMiserLedgerBackend(params.backend)
      && !(this.subAgentMonitorService.hasLiveTaskMonitorPricingLines?.(params.backend, params.threadId) ?? false)
    ) {
      return pricing;
    }
    return this.decorateThreadPricing(params.backend, mergeThreadPricingLines(pricing, this.livePricingLines(params.threadId, params.backend)));
  }

  private decorateThreadPricing(backend: AppServerBackendKind, merged: ThreadPricingLedger): ThreadPricingLedger {
    if (backend !== "codex") return merged;
    const localIds = new Set(this.host().resolveCodexLocalModelIdsFn());
    const models = this.host().codexBackendSummary?.launchpadOptions?.models ?? [];
    const labels = new Map(models.map((model) => [model.id, model.label]));
    let changedPricing = false;
    const lines = merged.lines.map((line) => {
      const isCodexModel = isCodexPricingLine(line);
      const label = isCodexModel && line.model ? labels.get(line.model) : undefined;
      const decorated = label ? { ...line, modelLabel: label } : line;
      // A helper can belong to another backend while sharing this ledger.
      if (isCodexModel && line.model && localIds.has(line.model)) {
        changedPricing = true;
        return priceLocalModelUsage(decorated);
      }
      return decorated;
    });
    return changedPricing ? mergeThreadPricingLines(merged, lines) : { ...merged, lines };
  }

  hasLiveUnpagedPricingLines(threadId: string, backend: AppServerBackendKind = "codex"): boolean {
    return this.subAgentMonitorService.hasLiveTaskMonitorPricingLines?.(backend, threadId) ?? false;
  }

  pricingPageOverlay(threadId: string, backend: AppServerBackendKind = "codex") {
    if (this.hasLiveUnpagedPricingLines(threadId, backend)) return undefined;
    const store = this.host().tokenMiserStore;
    const accounting = {
      accountingOwner: store,
      openAccounting: () => store && TokenMiserPricingPage.open(store, threadId, backend),
      accountingFailed: (error: unknown) => backendRegistryLog.warn("failed to read indexed Token Miser accounting", {
        threadId, error: error instanceof Error ? error.message : String(error),
      }),
    };
    const scopeKey = this.liveTokenMiserScopeKey(threadId, backend);
    if (backend !== "codex") {
      if (!store || !supportsTokenMiserLedgerBackend(backend)) return undefined;
      const lines = this.liveTokenMiserUsageLines.get(scopeKey);
      const cards = this.liveTokenMiserSubAgents.get(scopeKey);
      if ((lines && !lines.watchChanges) || (cards && !cards.watchChanges)) return undefined;
      return {
        ...accounting,
        liveGate: (id: string) => lines?.forSource(id),
        lines,
        cards,
        decorationKey: "",
        decorate: (line: ThreadUsageLineRecord) => line,
        isLocal: () => false,
      };
    }
    // Worker usage can replace arbitrary turns and is reconciled by the full reader.
    if (!this.workerPricingCollections(threadId).next().done
      || this.subAgentMonitorService.liveCodexNativeSubAgentUsageRecords.get(threadId)?.size) return undefined;
    const lines = this.liveTokenMiserUsageLines.get(scopeKey);
    const cards = this.liveTokenMiserSubAgents.get(scopeKey);
    if ((lines && !lines.watchChanges) || (cards && !cards.watchChanges)) return undefined;
    const local = new Set(this.host().resolveCodexLocalModelIdsFn());
    const labels = new Map(this.host().codexBackendSummary?.launchpadOptions?.models?.map((model) => [model.id, model.label]));
    return {
      ...accounting,
      liveGate: (id: string) => lines?.forSource(id),
      lines, cards, decorationKey: JSON.stringify([[...local], [...labels]]),
      decorate(line: ThreadUsageLineRecord) {
        if (!line.model || !isCodexPricingLine(line)) return line;
        const label = labels.get(line.model);
        const decorated = label ? { ...line, modelLabel: label } : line;
        return local.has(line.model) ? priceLocalModelUsage(decorated) : decorated;
      },
      isLocal: (line: ThreadUsageLineRecord) => Boolean(line.model && local.has(line.model) && isCodexPricingLine(line)),
    };
  }

  private *livePricingCollections(threadId: string, backend: AppServerBackendKind = "codex"): Iterable<LivePricingLines> {
    const gates = supportsTokenMiserLedgerBackend(backend)
      ? this.liveTokenMiserUsageLines.get(this.liveTokenMiserScopeKey(threadId, backend))
      : undefined;
    if (gates) yield gates;
    if (backend === "codex") {
      yield* this.workerPricingCollections(threadId);
    }
    if (this.subAgentMonitorService.liveTaskMonitorPricingLines) {
      yield* this.subAgentMonitorService.liveTaskMonitorPricingLines(backend, threadId);
    }
  }

  private *workerPricingCollections(threadId: string): IterableIterator<LivePricingLines> {
    const workers = this.subAgentMonitorService.liveCodexNativeSubAgentUsageRecords;
    if (!workers.size) return;
    for (const worker of workers.get(threadId)?.values() ?? []) yield worker.lines;
    yield* this.subAgentMonitorService.heldWorkerPricingLines(threadId);
  }

  private livePricingLines(threadId: string, backend: AppServerBackendKind = "codex"): ThreadUsageLineRecord[] {
    return [...this.livePricingCollections(threadId, backend)].flatMap((live) => [...live.values()]);
  }

  async emitThreadPricingUpdated(params: {
    activeTurnIds?: readonly string[];
    updatedTurnId?: string;
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<void> {
    const key = buildThreadIdentityKey(params.backend, params.threadId);
    const previous = this.threadPricingPublications.get(key);
    const pending = (previous ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.publishThreadPricingUpdated(params));
    this.threadPricingPublications.set(key, pending);
    try { await pending; }
    finally { if (this.threadPricingPublications.get(key) === pending) this.threadPricingPublications.delete(key); }
  }

  private async publishThreadPricingUpdated(params: {
    activeTurnIds?: readonly string[];
    updatedTurnId?: string;
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<void> {
    const overlay = this.host().spendAlertPolicy.threadSpendEnabled
      ? await this.context.stores.threads.getThreadOverlayState({
          backend: params.backend,
          threadId: params.threadId,
        })
      : undefined;
    const threadSpendAlerted = overlay?.threadSpendAlertedAt !== undefined
      || overlay?.threadSpendAlertPending !== undefined;
    const usage = this.context.stores.usage;
    const changedTurns = new Set(params.activeTurnIds);
    if (params.updatedTurnId) changedTurns.add(params.updatedTurnId);
    const turnIds = [...changedTurns];
    // Older store adapters can still answer with their complete pricing baseline.
    const needsFullRead = (!usage.readThreadTurnUsageLines && turnIds.length > 0)
      || (!usage.readThreadSpendMicros && this.host().spendAlertPolicy.threadSpendEnabled && !threadSpendAlerted);
    const repairs = new Map<string, ThreadUsageLineRecord>();
    const readParams = {
      backend: params.backend,
      threadId: params.threadId,
      onRepriced: (line: ThreadUsageLineRecord) => { repairs.set(line.usageLineId, line); },
    };
    const baseline = needsFullRead
      ? this.withLiveThreadPricing(params, await usage.readThreadPricing?.(readParams) ?? { lines: [], summaries: [] })
      : undefined;
    const turnPricing = baseline ?? this.decorateThreadPricing(params.backend, {
      lines: turnIds.length ? await usage.readThreadTurnUsageLines?.({ ...readParams, turnIds }) ?? [] : [],
      summaries: [],
    });
    let lines = turnPricing.lines.filter((line) => line.scope === "turn" && line.turnId && changedTurns.has(line.turnId));
    const localModelIds = params.backend === "codex" ? this.host().resolveCodexLocalModelIdsFn() : [];
    const threadSpendMicros = !baseline && this.host().spendAlertPolicy.threadSpendEnabled && !threadSpendAlerted
      ? await usage.readThreadSpendMicros?.({
          ...readParams,
          thresholdMicros: spendThresholdMicros(this.host().spendAlertPolicy.threadSpendThresholdUsd),
          liveGates: supportsTokenMiserLedgerBackend(params.backend)
            ? this.liveTokenMiserUsageLines.get(this.liveTokenMiserScopeKey(params.threadId, params.backend))
            : undefined,
          liveLines: [
            ...(params.backend === "codex"
              ? [...this.workerPricingCollections(params.threadId)].flatMap((group) => [...group.values()])
              : []),
            ...(this.subAgentMonitorService.liveTaskMonitorPricingLines
              ? [...this.subAgentMonitorService.liveTaskMonitorPricingLines(params.backend, params.threadId)]
                  .flatMap((group) => [...group.values()])
              : []),
          ],
          localModelIds,
        })
      : undefined;
    if (repairs.size) {
      const byId = new Map(lines.map((line) => [line.usageLineId, line]));
      const repaired = this.decorateThreadPricing(params.backend, { lines: [...repairs.values()], summaries: [] });
      for (const line of repaired.lines) byId.set(line.usageLineId, line);
      lines = [...byId.values()];
    }
    const revision = usage.readPricingHistoryRevision?.();
    const pricingHistoryRevision = revision && (localModelIds.length
      ? createHash("sha256").update(JSON.stringify([revision, localModelIds])).digest("base64url")
      : revision);
    const detectedSpendAlerts = detectUsageSpendAlerts({
      ...(params.activeTurnIds ? { activeTurnIds: params.activeTurnIds } : {}),
      backend: params.backend,
      policy: this.host().spendAlertPolicy,
      pricing: turnPricing,
      threadSpendMicros,
      threadId: params.threadId,
      threadSpendAlerted,
      triggeredAlertIds: this.triggeredSpendAlertIds,
    });
    for (const alert of detectedSpendAlerts) {
      if (alert.kind === "active-turn-spend") {
        this.triggeredSpendAlertIds.add(alert.alertId);
      }
    }
    const detectedThreadSpendAlert = detectedSpendAlerts.find(
      (alert) => alert.kind === "thread-spend",
    );
    const pendingOverlay = detectedThreadSpendAlert
      ? await this.context.stores.toolAccounting.setThreadSpendAlertPending?.({
          alert: detectedThreadSpendAlert,
          backend: params.backend,
          threadId: params.threadId,
        })
      : overlay;
    const pendingThreadSpendAlert =
      pendingOverlay?.threadSpendAlertPending
      ?? detectedThreadSpendAlert;
    const triggeredSpendAlerts = [
      ...detectedSpendAlerts.filter(
        (alert) => alert.kind === "active-turn-spend",
      ),
      ...(pendingThreadSpendAlert ? [pendingThreadSpendAlert] : []),
    ];
    await this.context.emit({
      backend: params.backend,
      notification: {
        method: "thread/pricing/updated",
        params: {
          threadId: params.threadId,
          displayInvalidated: true,
          ...(turnIds.length && pricingHistoryRevision ? { changedTurnIds: turnIds, pricingHistoryRevision } : {}),
          pricing: { lines, summaries: [] },
          ...(triggeredSpendAlerts.length > 0
            ? { triggeredSpendAlerts }
            : {}),
        },
      },
    });
  }

  async emitThreadToolAccountingUpdated(params: {
    backend: AppServerBackendKind;
    threadId: string;
    triggeredAlerts?: ThreadToolInvocationAlert[];
  }): Promise<void> {
    if (typeof this.context.stores.toolAccounting.readThreadToolAccounting !== "function") {
      return;
    }
    // Live displays invalidate and read their own accounting on demand. The
    // incident projection only needs the SQLite invocation/alert records;
    // enriching this event scans Token Miser files only to discard the result.
    const toolAccounting = await this.context.stores.toolAccounting.readThreadToolAccounting({
      backend: params.backend,
      threadId: params.threadId,
    });
    /* The operator's dismissal/mute for this thread, so a freshly launched
       renderer honors a decision made in an earlier session. */
    const overlay = await this.context.stores.threads.getThreadOverlayState({
      backend: params.backend,
      threadId: params.threadId,
    });
    const subAgentOwner = this.subAgentMonitorService.resolveSubAgentThreadOwner(params);
    /* A child is expected to spend its own turn budget. Keep the raw
       accounting record for diagnostics, but do not turn that expected cost
       into an operator-facing incident. */
    const triggeredAlerts =
      params.backend === "codex" && subAgentOwner.isSubAgent
        ? undefined
        : params.triggeredAlerts;
    await this.context.emit({
      backend: params.backend,
      notification: {
        method: "thread/toolAccounting/updated",
        params: {
          threadId: params.threadId,
          toolAccounting,
          ...(overlay?.toolIncidentNotice
            ? { incidentNotice: overlay.toolIncidentNotice }
            : {}),
          ...(triggeredAlerts?.length
            ? { triggeredAlerts }
            : {}),
        },
      },
    });
  }

  async withTokenMiserAccounting(params: {
    accounting: ThreadToolAccounting;
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadToolAccounting> {
    const host = this.host();
    if (!host.tokenMiserStore || !["codex", "claude", "acp:antigravity", "acp:opencode"].includes(params.backend)) {
      return params.accounting;
    }
    try {
      await this.prepareTokenMiserStorage();
      const metadata = (await host.tokenMiserStore.listMetadata(params.threadId))
        .filter((entry) => tokenMiserMetadataBackend(entry) === params.backend);
      if (params.backend !== "codex" && !metadata.length) return params.accounting;
      const tokenMiser = await host.tokenMiserStore.summarizeThreadUsage(
        params.threadId,
        metadata,
        params.backend === "codex",
      );
      // One replay index serves the interception rows and the savings total.
      const replays = indexTokenMiserCachedReplays(
        params.accounting.invocations,
      );
      const withReplays = withLegacyTokenMiserReplayAccounting(
        tokenMiser,
        replays,
      );
      const savings = await this.buildTokenMiserThreadSavings({
        backend: params.backend,
        entries: metadata,
        replays,
        threadId: params.threadId,
      });
      return {
        ...params.accounting,
        tokenMiser: savings === null ? { ...withReplays, suppressSavings: true }
          : savings ? { ...withReplays, savings } : withReplays,
      };
    } catch (error) {
      backendRegistryLog.warn("failed to read Token Miser thread accounting", {
        error: error instanceof Error ? error.message : String(error),
        threadId: params.threadId,
      });
      return params.accounting;
    }
  }

  deriveLiveThreadTokenUsage(params: {
    appendLatestUsage?: boolean;
    backend: AppServerBackendKind;
    observationSequence?: number;
    threadId: string;
    tokenUsage: unknown;
    turnId?: string;
  }): DerivedLiveThreadTokenUsage {
    const records = readTaskMonitorTokenUsageRecords(params.tokenUsage);
    if (!records) {
      return { attributed: false, turnTokenUsage: params.tokenUsage };
    }

    if (!params.turnId) {
      return {
        // A "last" snapshot is this request's own usage; anything else here is
        // a bare/whole payload we can't attribute to the turn.
        attributed: Boolean(records.latestUsage),
        ...(records.totalUsage ? { cumulativeTokenUsage: records.totalUsage } : {}),
        turnTokenUsage:
          records.latestUsage ?? records.currentUsage ?? params.tokenUsage,
      };
    }

    const key = [
      params.backend,
      params.threadId,
      params.turnId,
      "live-token-usage",
    ].join(":");
    if (!records.totalUsage) {
      const currentUsage = records.latestUsage ?? records.currentUsage;
      if (!currentUsage) {
        return { attributed: false, turnTokenUsage: params.tokenUsage };
      }
      const previousAggregate = this.liveThreadUsageAggregates.get(key);
      const turnTokenUsage =
        params.appendLatestUsage
        && records.latestUsage
        && previousAggregate
          ? taskMonitorTokenUsageEqual(
              previousAggregate.latestUsage,
              records.latestUsage,
            )
            ? previousAggregate.usage
            : addTaskMonitorTokenUsage(
                previousAggregate.usage,
                records.latestUsage,
              ) ?? records.latestUsage
          : currentUsage;
      this.liveThreadUsageAggregates.set(key, {
        ...(records.latestUsage ? { latestUsage: records.latestUsage } : {}),
        usage: turnTokenUsage,
      });
      return {
        attributed: Boolean(records.latestUsage),
        turnTokenUsage,
      };
    }

    let baseline = this.liveThreadUsageBaselines.get(key);
    let seededBaselineTokenUsage: TaskMonitorTokenUsageBreakdown | undefined;
    const cumulativeKey = [params.backend, params.threadId].join(":");
    const observationSequence = params.observationSequence;
    const priorCumulative =
      params.backend === "codex" && observationSequence !== undefined
        ? this.liveCodexThreadCumulativeUsage.get(cumulativeKey)
        : undefined;
    const nonEmptyLatestUsage =
      records.latestUsage && !isEmptyTaskMonitorTokenUsage(records.latestUsage)
        ? records.latestUsage
        : undefined;
    let counterResetObserved = false;

    // A mid-turn cumulative counter reset (for example after compaction or a
    // runtime reconnect) drops totalUsage below this turn's baseline. Preserve
    // the already-accumulated turn work in liveThreadUsageCarriedUsage and
    // re-anchor the baseline so subsequent requests stay additive instead of
    // clamping to zero.
    const baselineNonZero = baseline !== undefined && !isEmptyTaskMonitorTokenUsage(baseline);
    const existingAggregateBeforeDerive = this.liveThreadUsageAggregates.get(key)?.usage;
    const compactionResetPending = this.liveThreadUsageCompactionResetPending.has(key);
    if (
      baseline
      && (
        !canSubtractTaskMonitorTokenUsage(records.totalUsage, baseline)
        || (
          nonEmptyLatestUsage !== undefined
          && taskMonitorTokenUsageEqual(records.totalUsage, nonEmptyLatestUsage)
          && (
            baselineNonZero
            || (
              compactionResetPending
              && existingAggregateBeforeDerive !== undefined
              && !isEmptyTaskMonitorTokenUsage(existingAggregateBeforeDerive)
            )
          )
        )
      )
    ) {
      this.liveThreadUsageCompactionResetPending.delete(key);
      counterResetObserved = true;
      const priorAggregate = this.liveThreadUsageAggregates.get(key)?.usage;
      const preResetBaselineTotal = baseline.totalTokens ?? 0;
      const preResetCeilingTotal = Math.max(
        priorCumulative?.usage.totalTokens ?? 0,
        preResetBaselineTotal + (priorAggregate?.totalTokens ?? 0),
      );
      if (preResetCeilingTotal > 0) {
        const ranges = this.liveThreadUsagePreResetRanges.get(key) ?? [];
        ranges.push({
          baselineTotal: preResetBaselineTotal,
          ceilingTotal: preResetCeilingTotal,
        });
        this.liveThreadUsagePreResetRanges.set(key, ranges);
      }
      if (priorAggregate && !isEmptyTaskMonitorTokenUsage(priorAggregate)) {
        this.liveThreadUsageCarriedUsage.set(key, priorAggregate);
      }
      const resetBaseline =
        nonEmptyLatestUsage
        && canSubtractTaskMonitorTokenUsage(records.totalUsage, nonEmptyLatestUsage)
          ? subtractTaskMonitorTokenUsage(records.totalUsage, nonEmptyLatestUsage)
          : undefined;
      baseline = resetBaseline ?? {
        cacheWriteInputTokens: 0,
        cachedInputTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
        uncachedInputTokens: 0,
      };
      this.liveThreadUsageBaselines.set(key, baseline);
    } else if (compactionResetPending && nonEmptyLatestUsage !== undefined) {
      // The first post-compaction request advanced monotonically without
      // resetting the cumulative counter; consume the pending reset flag so a
      // later stale redelivery cannot trigger a false counter reset.
      this.liveThreadUsageCompactionResetPending.delete(key);
    }

    if (
      !baseline
      && priorCumulative
      && priorCumulative.turnId !== params.turnId
      && observationSequence !== undefined
      && priorCumulative.observationSequence < observationSequence
    ) {
      const hydratedPriorOnly = priorCumulative.observationSequence === 0;
      const latestImpliedBaseline =
        nonEmptyLatestUsage && canSubtractTaskMonitorTokenUsage(records.totalUsage, nonEmptyLatestUsage)
          ? subtractTaskMonitorTokenUsage(records.totalUsage, nonEmptyLatestUsage)
          : undefined;
      const impliedBaselineBelowPrior =
        latestImpliedBaseline !== undefined
        && (records.totalUsage.totalTokens ?? 0) > (priorCumulative.usage.totalTokens ?? 0)
        && !canSubtractTaskMonitorTokenUsage(latestImpliedBaseline, priorCumulative.usage);
      const hydratedHasUnobservedGap =
        hydratedPriorOnly
        && latestImpliedBaseline !== undefined
        && (latestImpliedBaseline.totalTokens ?? 0) > (priorCumulative.usage.totalTokens ?? 0);
      if (
        !canSubtractTaskMonitorTokenUsage(records.totalUsage, priorCumulative.usage)
        || impliedBaselineBelowPrior
      ) {
        // Cumulative counter reset between turns (including when the new turn's
        // total already crossed the old priorCumulative watermark while
        // total - last sits below priorCumulative): re-anchor the thread cursor
        // and let baseline seed from total - last below.
        counterResetObserved = true;
      } else if (hydratedHasUnobservedGap) {
        // After a cold restart, the hydrated turn row may be missing a late
        // pre-compaction request that belongs to that earlier turn. Let the
        // new turn seed from total - last so the earlier turn's protected gap
        // remains claimable when its late snapshot arrives.
      } else {
        baseline = priorCumulative.usage;
        this.liveThreadUsageBaselines.set(key, baseline);
      }
    }
    if (!baseline && nonEmptyLatestUsage) {
      baseline = subtractTaskMonitorTokenUsage(
        records.totalUsage,
        nonEmptyLatestUsage,
      );
      if (baseline) {
        this.liveThreadUsageBaselines.set(key, baseline);
        seededBaselineTokenUsage = baseline;
      }
    }

    if (
      params.backend === "codex"
      && params.turnId
      && observationSequence !== undefined
      // A superseded turn may refresh its own bounded usage, but it can never
      // own the thread cursor again, even when cumulative totals are equal.
      && !this.liveCodexThreadUsageCeilings.has(key)
      && (
        !priorCumulative
        || (
          observationSequence > priorCumulative.observationSequence
          && (
            counterResetObserved
            || canSubtractTaskMonitorTokenUsage(
              records.totalUsage,
              priorCumulative.usage,
            )
          )
        )
      )
    ) {
      if (priorCumulative && priorCumulative.turnId !== params.turnId) {
        const priorTurnKey = [
          params.backend,
          params.threadId,
          priorCumulative.turnId,
          "live-token-usage",
        ].join(":");
        if (!this.liveCodexThreadUsageCeilings.has(priorTurnKey)) {
          const priorCeiling =
            baseline
            && canSubtractTaskMonitorTokenUsage(baseline, priorCumulative.usage)
              ? baseline
              : priorCumulative.usage;
          this.liveCodexThreadUsageCeilings.set(priorTurnKey, priorCeiling);
        }
      }
      this.liveCodexThreadCumulativeUsage.set(cumulativeKey, {
        observationSequence,
        turnId: params.turnId,
        usage: records.totalUsage,
      });
    }

    const rawDerivedTurnUsage = baseline
      ? subtractTaskMonitorTokenUsage(records.totalUsage, baseline)
      : undefined;
    const carriedUsage = this.liveThreadUsageCarriedUsage.get(key);
    const derivedTurnUsage =
      rawDerivedTurnUsage && carriedUsage
        ? addTaskMonitorTokenUsage(carriedUsage, rawDerivedTurnUsage)
        : rawDerivedTurnUsage;
    const nonEmptyCurrentUsage =
      records.currentUsage && !isEmptyTaskMonitorTokenUsage(records.currentUsage)
        ? records.currentUsage
        : undefined;
    let turnTokenUsage =
      derivedTurnUsage
      ?? nonEmptyLatestUsage
      ?? nonEmptyCurrentUsage
      ?? records.totalUsage;
    const priorAggregate = this.liveThreadUsageAggregates.get(key)?.usage;
    let effectiveCumulativeUsage = records.totalUsage;
    if (
      !counterResetObserved
      && priorCumulative
      && priorCumulative.turnId === params.turnId
      && !canSubtractTaskMonitorTokenUsage(records.totalUsage, priorCumulative.usage)
    ) {
      effectiveCumulativeUsage = priorCumulative.usage;
    }
    if (
      priorAggregate
      && (turnTokenUsage.totalTokens ?? 0) < (priorAggregate.totalTokens ?? 0)
    ) {
      turnTokenUsage = priorAggregate;
    }
    this.liveThreadUsageAggregates.set(key, {
      ...(nonEmptyLatestUsage ? { latestUsage: nonEmptyLatestUsage } : {}),
      usage: turnTokenUsage,
    });
    return {
      // Attributed when we computed a per-turn delta or have this request's
      // "last" snapshot; not when we fall back to the whole cumulative total.
      attributed: Boolean(derivedTurnUsage) || Boolean(nonEmptyLatestUsage),
      cumulativeTokenUsage: effectiveCumulativeUsage,
      turnTokenUsage,
      ...(seededBaselineTokenUsage ? { seededBaselineTokenUsage } : {}),
    };
  }

  private observeLiveThreadRequestUsage(params: {
    backend: AppServerBackendKind;
    observedAt: number;
    threadId: string;
    tokenUsage: unknown;
    turnId?: string;
  }): LiveThreadRequestUsage | undefined {
    if (!params.turnId) {
      return undefined;
    }
    const key = [
      params.backend,
      params.threadId,
      params.turnId,
      "live-token-usage",
    ].join(":");
    const folded = foldLiveThreadRequestUsage({
      current: this.liveThreadRequestUsage.get(key),
      observedAt: params.observedAt,
      tokenUsage: params.tokenUsage,
    });
    if (!folded) {
      return undefined;
    }
    this.liveThreadRequestUsage.set(key, folded);
    return folded;
  }

  // Observe one `thread/tokenUsage/updated` and fold any newly-completed model
  // request into the turn's context-replay tally. Returns the current tally for
  // the turn (unchanged on duplicate/sub-threshold updates) so the usage line
  // keeps its frozen counts across re-emissions. Counts nothing for the
  // inherited baseline of a forked thread: the cursor is seeded from
  // `total.inputTokens - last.inputTokens`, so only the observed request counts,
  // never the unobserved history already in `total`.
  observeLiveThreadContextReplay(params: {
    backend: AppServerBackendKind;
    threadId: string;
    tokenUsage: unknown;
    turnId?: string;
  }): ObservedContextReplayTally | undefined {
    if (!params.turnId) {
      return undefined;
    }
    const threadKey = [params.backend, params.threadId].join(":");
    const turnKey = [params.backend, params.threadId, params.turnId].join(":");
    const priorCursor = this.liveThreadReplayInputCursor.get(threadKey);
    const priorTally = this.liveThreadReplayObservations.get(turnKey);
    const { cursor, tally } = foldObservedContextReplay({
      cursor: priorCursor,
      tally: priorTally,
      tokenUsage: params.tokenUsage,
    });
    if (cursor) {
      this.liveThreadReplayInputCursor.set(threadKey, cursor);
    }
    if (tally) {
      this.liveThreadReplayObservations.set(turnKey, tally);
    }
    this.logObservedContextReplayDecision({
      backend: params.backend,
      cursor,
      priorCursor,
      priorTally,
      tally,
      threadId: params.threadId,
      tokenUsage: params.tokenUsage,
      turnId: params.turnId,
    });
    return tally;
  }

  private observeLiveThreadContextWindow(params: {
    backend: AppServerBackendKind;
    threadId: string;
    tokenUsage: unknown;
    turnId?: string;
  }): LiveThreadContextWindowObservation | undefined {
    if (!params.turnId) {
      return undefined;
    }
    const latest = readTaskMonitorTokenUsageRecords(
      params.tokenUsage,
    )?.latestUsage;
    const finalContextTokens = latest?.totalTokens;
    const modelContextWindow = readUsageNumber(
      params.tokenUsage,
      ["modelContextWindow", "model_context_window"],
    );
    if (
      typeof finalContextTokens !== "number"
      || finalContextTokens < 0
      || typeof modelContextWindow !== "number"
      || modelContextWindow <= 0
    ) {
      return undefined;
    }
    const key = [params.backend, params.threadId, params.turnId].join(":");
    const prior = this.liveThreadContextWindowObservations.get(key);
    const observation = {
      finalContextTokens,
      modelContextWindow,
      peakContextTokens: Math.max(
        finalContextTokens,
        prior?.peakContextTokens ?? 0,
      ),
    };
    this.liveThreadContextWindowObservations.set(key, observation);
    return observation;
  }

  // Dev-only diagnostic: one line per genuinely new model request explaining how
  // it was classified (hot/cold/not-counted) and the numbers behind the
  // decision — the observed `last.input`/`cached`, the prior-context snapshot,
  // the replayed portion, and the tokens attributed. Pure duplicate/no-op
  // re-emissions are not logged. Reconstructs the decision from the tally delta
  // rather than re-running classification, so the pure fold stays untouched.
  // Gated on isDevelopment, so it does no parsing work in packaged builds.
  private logObservedContextReplayDecision(params: {
    backend: AppServerBackendKind;
    cursor?: ObservedContextReplayCursor;
    priorCursor?: ObservedContextReplayCursor;
    priorTally?: ObservedContextReplayTally;
    tally?: ObservedContextReplayTally;
    threadId: string;
    tokenUsage: unknown;
    turnId: string;
  }): void {
    if (!isDevelopment) {
      return;
    }
    const coldDelta =
      (params.tally?.coldReplayCount ?? 0) - (params.priorTally?.coldReplayCount ?? 0);
    const hotDelta =
      (params.tally?.hotReplayCount ?? 0) - (params.priorTally?.hotReplayCount ?? 0);
    const priorCumulative = params.priorCursor?.cumulativeInputTokens;
    const nextCumulative = params.cursor?.cumulativeInputTokens;
    const advanced =
      typeof nextCumulative === "number" &&
      (priorCumulative === undefined || nextCumulative > priorCumulative);
    // Only a genuinely new request (cumulative input grew) or a counted replay
    // is worth a line; skip duplicate re-emissions and no-ops.
    if (!advanced && coldDelta === 0 && hotDelta === 0) {
      return;
    }
    const last = readTaskMonitorTokenUsageRecords(params.tokenUsage)?.latestUsage;
    const lastInput = typeof last?.inputTokens === "number" ? last.inputTokens : undefined;
    const cached =
      typeof last?.cachedInputTokens === "number" ? last.cachedInputTokens : undefined;
    const priorContext = params.priorCursor?.lastContextTokens;
    const replayed =
      typeof lastInput === "number"
        ? typeof priorContext === "number" && priorContext > 0
          ? Math.min(lastInput, priorContext)
          : lastInput
        : undefined;
    const classification =
      coldDelta > 0 ? "cold" : hotDelta > 0 ? "hot" : "not-counted";
    const attributed =
      coldDelta > 0
        ? (params.tally?.coldReplayUncachedTokens ?? 0) -
          (params.priorTally?.coldReplayUncachedTokens ?? 0)
        : hotDelta > 0
          ? (params.tally?.hotReplayCachedTokens ?? 0) -
            (params.priorTally?.hotReplayCachedTokens ?? 0)
          : 0;
    logDebug("contextReplay:classify", {
      attributed,
      backend: params.backend,
      cached,
      classification,
      coldCount: params.tally?.coldReplayCount ?? 0,
      hotCount: params.tally?.hotReplayCount ?? 0,
      lastInput,
      priorContext,
      replayed,
      threadId: params.threadId,
      turnId: params.turnId,
    });
  }

  // Drop a turn's in-memory replay tally once the turn ends. The final counts
  // are already frozen on the persisted usage line, so this only bounds the
  // per-turn map's growth over a long session. The per-thread input cursor is
  // deliberately kept: it lets any late duplicate re-emission for this turn
  // dedup (its cumulative input does not grow, so it is a no-op) instead of
  // re-seeding and re-counting from scratch.
  forgetCompletedTurnReplayObservations(event: AgentEvent): void {
    const method = event.notification.method;
    if (method !== "turn/completed" && method !== "turn/failed") {
      return;
    }
    const threadId = event.notification.params.threadId;
    const turnId = turnIdFromTerminalNotification(event.notification);
    if (!threadId || !turnId) {
      return;
    }
    this.liveThreadReplayObservations.delete(
      [event.backend, threadId, turnId].join(":"),
    );
    this.liveThreadContextWindowObservations.delete(
      [event.backend, threadId, turnId].join(":"),
    );
  }

  registerLiveThreadUsageEmitWork(
    backend: AppServerBackendKind,
    threadId: string,
  ): LiveThreadUsageEmitWork {
    const derivationKey = [backend, threadId].join(":");
    const precedingDerivation =
      this.liveThreadUsageDerivationTails.get(derivationKey)
      ?? Promise.resolve();
    let settleDerivation!: () => void;
    const derivationSettled = new Promise<void>((resolve) => {
      settleDerivation = resolve;
    });
    const derivationTail = precedingDerivation.then(() => derivationSettled);
    this.liveThreadUsageDerivationTails.set(derivationKey, derivationTail);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const work = {
      backend,
      derivationFinished: false,
      derivationKey,
      derivationTail,
      observationSequence: ++this.liveThreadUsageObservationSequence,
      observedAt: Date.now(),
      precedingDerivation,
      settleDerivation,
      settled,
      settle,
      threadId,
    };
    this.liveThreadUsageEmitWork.add(work);
    return work;
  }

  private finishLiveThreadUsageDerivation(
    work: LiveThreadUsageEmitWork,
  ): void {
    if (work.derivationFinished) {
      return;
    }
    work.derivationFinished = true;
    work.settleDerivation();
    void work.derivationTail.then(() => {
      if (
        this.liveThreadUsageDerivationTails.get(work.derivationKey)
        === work.derivationTail
      ) {
        this.liveThreadUsageDerivationTails.delete(work.derivationKey);
      }
    });
  }

  finishLiveThreadUsageEmitWork(
    work: LiveThreadUsageEmitWork,
  ): void {
    // If an earlier pipeline stage failed before recordLiveThreadUsage, release
    // this arrival's derivation slot so later usage cannot deadlock behind it.
    this.finishLiveThreadUsageDerivation(work);
    if (!this.liveThreadUsageEmitWork.delete(work)) {
      return;
    }
    work.settle();
  }

  async waitForLiveThreadUsageEmitWork(params?: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<void> {
    const pending = [...this.liveThreadUsageEmitWork]
      .filter(
        (work) =>
          !params
          || (work.backend === params.backend && work.threadId === params.threadId),
      )
      .map((work) => work.settled);
    await Promise.all(pending);
  }

  /** Usage activities live in their own table, not the overlay row. */
  async readThreadUsageActivities(
    backend: AppServerBackendKind,
    threadIds: readonly string[],
  ): Promise<Record<string, AppServerThreadActivityEntry[]>> {
    if (threadIds.length === 0 || !this.context.stores.usage.readThreadUsageActivities) return {};
    return await this.context.stores.usage.readThreadUsageActivities({ backend, threadIds: [...threadIds] });
  }

  async recordLiveThreadUsage(
    event: AgentEvent,
    work?: LiveThreadUsageEmitWork,
  ): Promise<number | undefined> {
    const notification = event.notification;
    if (
      notification.method !== "thread/tokenUsage/updated"
      || !work
    ) {
      return;
    }
    const threadId = notification.params.threadId;
    if (!threadId) {
      this.finishLiveThreadUsageDerivation(work);
      return;
    }
    const explicitTurnId = notification.params.turnId?.trim() || undefined;
    const rawActiveTurnId = !explicitTurnId
      ? this.findActiveTurnIdForThread(event.backend, threadId)
      : undefined;
    const activeTurnId =
      rawActiveTurnId && !rawActiveTurnId.startsWith("pending:")
        ? rawActiveTurnId
        : undefined;
    const rememberedCompletedTurn = this.recentlyCompletedThreadUsageTurns.get(
      [event.backend, threadId].join(":"),
    );
    const recentlyCompletedTurn =
      !activeTurnId
      && rememberedCompletedTurn
      && (!explicitTurnId || explicitTurnId === rememberedCompletedTurn.turnId)
      ? rememberedCompletedTurn
      : undefined;
    const resumedCodexTurnId =
      !explicitTurnId && !activeTurnId && !recentlyCompletedTurn
        ? this.resumedCodexTurnIdForThread(event.backend, threadId)
        : undefined;
    const turnId =
      explicitTurnId
      ?? activeTurnId
      ?? recentlyCompletedTurn?.turnId
      ?? resumedCodexTurnId;
    await work.precedingDerivation;
    let derivedUsage: DerivedLiveThreadTokenUsage | undefined;
    let contextDrop: ObservedContextWindowDrop | undefined;
    let observedReplays: ObservedContextReplayTally | undefined;
    let contextWindow: LiveThreadContextWindowObservation | undefined;
    let requestUsage: LiveThreadRequestUsage | undefined;
    let requestObservedAt: number | undefined;
    try {
      if (
        event.backend === "codex"
        && (
          this.subAgentMonitorService.codexNativeSubAgentParentRecords.has(threadId)
          || this.subAgentMonitorService.isCodexInternalSubAgentThread?.(threadId) === true
        )
      ) {
        return;
      }
      if (this.subAgentMonitorService.isTaskMonitorThread({ backend: event.backend, threadId })) {
        return;
      }
      if (
        this.managedReviewService.findReviewSubAgentForUsage?.({
          backend: event.backend,
          threadId,
          turnId,
        })
      ) {
        return;
      }

      const tokenUsage = notification.params.tokenUsage;
      const turnUsageKey = event.backend === "codex" && turnId
        ? [event.backend, threadId, turnId, "live-token-usage"].join(":")
        : undefined;
      const usageCeiling = turnUsageKey
        ? this.liveCodexThreadUsageCeilings.get(turnUsageKey)
        : undefined;
      const usageRecords = readTaskMonitorTokenUsageRecords(tokenUsage);
      const cumulativeUsage = usageRecords?.totalUsage;
      if (
        usageCeiling
        && cumulativeUsage
        && (cumulativeUsage.totalTokens ?? 0) > (usageCeiling.totalTokens ?? 0)
      ) {
        // A stale turn id (including the turnless completion fallback) cannot
        // own a thread snapshot that already includes a subsequent turn.
        // Reject before advancing pricing, request, and replay cursors.
        return;
      }
      if (
        event.backend === "codex"
        && cumulativeUsage
      ) {
        const cumulativeKey = [event.backend, threadId].join(":");
        if (!this.hydratedCodexCumulativeThreads.has(cumulativeKey)) {
          if (this.hydratedCodexCumulativeThreads.size >= 4096) {
            this.hydratedCodexCumulativeThreads.clear();
          }
          this.hydratedCodexCumulativeThreads.add(cumulativeKey);
          if (
            !this.liveCodexThreadCumulativeUsage.has(cumulativeKey)
            && typeof this.context.stores.usage.readThreadLatestCumulativeUsage === "function"
          ) {
            try {
              const latest = await this.context.stores.usage.readThreadLatestCumulativeUsage({
                backend: event.backend,
                threadId,
              });
              if (latest) {
                if (latest.priorHighWaterTotal !== undefined) {
                  if (this.hydratedCodexPriorHighWaterTotals.size >= 4096) {
                    this.hydratedCodexPriorHighWaterTotals.clear();
                  }
                  this.hydratedCodexPriorHighWaterTotals.set(
                    cumulativeKey,
                    latest.priorHighWaterTotal,
                  );
                }
                this.liveCodexThreadCumulativeUsage.set(cumulativeKey, {
                  observationSequence: 0,
                  turnId: latest.turnId,
                  usage: {
                    cachedInputTokens: latest.cachedInputTokens,
                    inputTokens: latest.inputTokens,
                    outputTokens: latest.outputTokens,
                    reasoningOutputTokens: latest.reasoningOutputTokens,
                    totalTokens: latest.totalTokens,
                    uncachedInputTokens: latest.uncachedInputTokens,
                  },
                });
              }
            } catch {
              // Fail open if store lookup is unavailable.
            }
          }
        }
      }
      if (
        turnUsageKey
        && turnId
        && cumulativeUsage
        && !this.liveThreadUsageBaselines.has(turnUsageKey)
      ) {
        let persistedMeta = this.persistedCodexTurnCumulativeHighWater.get(turnUsageKey);
        let hydratedPersistedLine: ThreadUsageLineRecord | undefined;
        if (
          persistedMeta === undefined
          && typeof this.context.stores.usage.readThreadTurnUsageLines === "function"
        ) {
          try {
            const persistedRows = await this.context.stores.usage.readThreadTurnUsageLines({
              backend: event.backend,
              threadId,
              turnIds: [turnId],
            });
            let maxCumulative = 0;
            let completed = false;
            for (const row of persistedRows) {
              if (
                row.threadId === threadId
                && row.parentThreadId === undefined
                && row.scope === "turn"
                && row.turnId === turnId
                && row.cumulativeTotalTokens !== undefined
                && row.cumulativeTotalTokens > maxCumulative
              ) {
                maxCumulative = row.cumulativeTotalTokens;
                completed = row.completedAt !== undefined;
                hydratedPersistedLine = row;
              }
            }
            persistedMeta = { completed, cumulativeTotalTokens: maxCumulative };
            if (this.persistedCodexTurnCumulativeHighWater.size >= 4096) {
              this.persistedCodexTurnCumulativeHighWater.clear();
            }
            this.persistedCodexTurnCumulativeHighWater.set(turnUsageKey, persistedMeta);
          } catch {
            persistedMeta = undefined;
          }
        }
        const persistedCumulative = persistedMeta?.cumulativeTotalTokens;
        const cumulativeKey = [event.backend, threadId].join(":");
        const threadHighWater = this.liveCodexThreadCumulativeUsage.get(cumulativeKey);
        const incomingTotalForGuard = cumulativeUsage.totalTokens ?? 0;
        const incomingLastForGuard =
          usageRecords?.latestUsage && !isEmptyTaskMonitorTokenUsage(usageRecords.latestUsage)
            ? usageRecords.latestUsage.totalTokens ?? 0
            : undefined;
        const contiguousGapTailBelowSuccessor =
          persistedCumulative !== undefined
          && threadHighWater !== undefined
          && incomingLastForGuard !== undefined
          && incomingTotalForGuard > persistedCumulative
          && incomingTotalForGuard < (threadHighWater.usage.totalTokens ?? 0)
          && incomingTotalForGuard - incomingLastForGuard === persistedCumulative;
        if (
          threadHighWater
          && threadHighWater.turnId !== turnId
          && persistedCumulative !== undefined
          && persistedCumulative > 0
          && (
            (
              persistedMeta?.completed === true
              && threadHighWater.observationSequence > 0
              && !contiguousGapTailBelowSuccessor
            )
            || (
              persistedCumulative <= (threadHighWater.usage.totalTokens ?? 0)
              && incomingTotalForGuard <= persistedCumulative
            )
          )
        ) {
          // A post-restart stale redelivery for an already-completed or
          // already-superseded prior turn must not overwrite the thread's
          // newer cumulative high-water mark or over-charge turns.
          return;
        }
        if (
          hydratedPersistedLine
          && hydratedPersistedLine.totalTokens > 0
          && hydratedPersistedLine.cumulativeTotalTokens !== undefined
          && hydratedPersistedLine.cumulativeInputTokens !== undefined
        ) {
          const persistedTurn: TaskMonitorTokenUsageBreakdown = {
            cachedInputTokens: hydratedPersistedLine.cachedInputTokens,
            inputTokens: hydratedPersistedLine.inputTokens,
            outputTokens: hydratedPersistedLine.outputTokens,
            reasoningOutputTokens: hydratedPersistedLine.reasoningOutputTokens,
            totalTokens: hydratedPersistedLine.totalTokens,
            uncachedInputTokens: hydratedPersistedLine.uncachedInputTokens,
          };
          const persistedCum: TaskMonitorTokenUsageBreakdown = {
            cachedInputTokens: hydratedPersistedLine.cumulativeCachedInputTokens ?? 0,
            inputTokens: hydratedPersistedLine.cumulativeInputTokens,
            outputTokens: hydratedPersistedLine.cumulativeOutputTokens ?? 0,
            reasoningOutputTokens: hydratedPersistedLine.cumulativeReasoningOutputTokens ?? 0,
            totalTokens: hydratedPersistedLine.cumulativeTotalTokens,
            uncachedInputTokens: hydratedPersistedLine.cumulativeUncachedInputTokens
              ?? Math.max(
                0,
                hydratedPersistedLine.cumulativeInputTokens
                  - (hydratedPersistedLine.cumulativeCachedInputTokens ?? 0),
              ),
          };
          const persistedBaseline = canSubtractTaskMonitorTokenUsage(persistedCum, persistedTurn)
            ? subtractTaskMonitorTokenUsage(persistedCum, persistedTurn)
            : undefined;
          const existingCumulative = this.liveCodexThreadCumulativeUsage.get(cumulativeKey);
          if (
            !existingCumulative
            || canSubtractTaskMonitorTokenUsage(persistedCum, existingCumulative.usage)
            || (
              !persistedBaseline
              && (cumulativeUsage.totalTokens ?? 0) > hydratedPersistedLine.cumulativeTotalTokens
            )
          ) {
            this.liveCodexThreadCumulativeUsage.set(cumulativeKey, {
              observationSequence: 0,
              turnId,
              usage: persistedCum,
            });
          }
          this.liveThreadUsageAggregates.set(turnUsageKey, { usage: persistedTurn });
          if (persistedBaseline) {
            this.liveThreadUsageBaselines.set(turnUsageKey, persistedBaseline);
          } else {
            const persistedCarried = subtractTaskMonitorTokenUsage(persistedTurn, persistedCum);
            if (persistedCarried) {
              this.liveThreadUsageCarriedUsage.set(turnUsageKey, persistedCarried);
            }
            if (persistedCarried && (persistedCarried.totalTokens ?? 0) > 0) {
              const ranges = this.liveThreadUsagePreResetRanges.get(turnUsageKey) ?? [];
              ranges.push({
                baselineTotal: 0,
                ceilingTotal: persistedCarried.totalTokens ?? 0,
              });
              if (
                existingCumulative
                && (existingCumulative.usage.totalTokens ?? 0) >= (persistedCum.totalTokens ?? 0)
              ) {
                const preResetBase = existingCumulative.usage.totalTokens ?? 0;
                ranges.push({
                  baselineTotal: preResetBase,
                  ceilingTotal: preResetBase + (persistedCarried.totalTokens ?? 0),
                });
                this.liveCodexThreadCumulativeUsage.set(cumulativeKey, {
                  observationSequence: 0,
                  turnId,
                  usage: persistedCum,
                });
              }
              const hydratedPriorHighWater =
                this.hydratedCodexPriorHighWaterTotals.get(cumulativeKey);
              if (
                hydratedPriorHighWater !== undefined
                && hydratedPriorHighWater >= (persistedCum.totalTokens ?? 0)
              ) {
                ranges.push({
                  baselineTotal: hydratedPriorHighWater,
                  ceilingTotal: hydratedPriorHighWater + (persistedCarried.totalTokens ?? 0),
                });
              }
              this.liveThreadUsagePreResetRanges.set(turnUsageKey, ranges);
            }
            this.liveThreadUsageBaselines.set(turnUsageKey, {
              cachedInputTokens: 0,
              inputTokens: 0,
              outputTokens: 0,
              reasoningOutputTokens: 0,
              totalTokens: 0,
              uncachedInputTokens: 0,
            });
          }
        }
        if (
          persistedMeta?.completed === true
          && persistedCumulative !== undefined
          && (cumulativeUsage.totalTokens ?? 0) > persistedCumulative
        ) {
          // This turn advanced past its shutdown-completed watermark, so it is
          // actively running in the resumed session.
          persistedMeta = {
            completed: false,
            cumulativeTotalTokens: persistedMeta.cumulativeTotalTokens,
          };
          this.persistedCodexTurnCumulativeHighWater.set(turnUsageKey, persistedMeta);
        }
        const hydratedBaselineTotal =
          this.liveThreadUsageBaselines.get(turnUsageKey)?.totalTokens ?? 0;
        if (
          !this.liveThreadUsageCompactionResetPending.has(turnUsageKey)
          && persistedCumulative !== undefined
          && persistedCumulative > 0
          && (
            (
              (cumulativeUsage.totalTokens ?? 0) >= hydratedBaselineTotal
              && (cumulativeUsage.totalTokens ?? 0) < persistedCumulative
            )
            || (
              persistedMeta?.completed === true
              && (cumulativeUsage.totalTokens ?? 0) === persistedCumulative
            )
          )
        ) {
          // A post-restart stale redelivery of an earlier snapshot within this
          // turn's pre-reset range (or an exact duplicate of an already-
          // completed persisted turn) must not regress or overwrite live state.
          return;
        }
      }
      if (
        turnUsageKey
        && cumulativeUsage
        && usageRecords?.latestUsage
        && !isEmptyTaskMonitorTokenUsage(usageRecords.latestUsage)
      ) {
        const preResetRanges = this.liveThreadUsagePreResetRanges.get(turnUsageKey);
        if (preResetRanges && preResetRanges.length > 0) {
          const priorCum = this.liveCodexThreadCumulativeUsage.get(
            [event.backend, threadId].join(":"),
          )?.usage;
          const incomingTotal = cumulativeUsage.totalTokens ?? 0;
          const incomingBase = incomingTotal - (usageRecords.latestUsage.totalTokens ?? 0);
          const incomingBaseBreakdown = canSubtractTaskMonitorTokenUsage(
            cumulativeUsage,
            usageRecords.latestUsage,
          )
            ? subtractTaskMonitorTokenUsage(cumulativeUsage, usageRecords.latestUsage)
            : undefined;
          const isCompactionResetToZero =
            incomingBase === 0
            && this.liveThreadUsageCompactionResetPending.has(turnUsageKey);
          const contiguousPostResetAdvance =
            priorCum !== undefined
            && incomingBaseBreakdown !== undefined
            && (incomingBaseBreakdown.inputTokens ?? 0) === (priorCum.inputTokens ?? 0)
            && (incomingBaseBreakdown.cachedInputTokens ?? 0) === (priorCum.cachedInputTokens ?? 0)
            && (incomingBaseBreakdown.outputTokens ?? 0) === (priorCum.outputTokens ?? 0)
            && (incomingBaseBreakdown.reasoningOutputTokens ?? 0)
              === (priorCum.reasoningOutputTokens ?? 0)
            && (incomingBaseBreakdown.totalTokens ?? 0) === (priorCum.totalTokens ?? 0);
          const nonMonotonicOverPostResetCum =
            this.liveThreadUsageCarriedUsage.has(turnUsageKey)
            && priorCum !== undefined
            && incomingTotal > (priorCum.totalTokens ?? 0)
            && !canSubtractTaskMonitorTokenUsage(cumulativeUsage, priorCum);
          if (
            !isCompactionResetToZero
            && !contiguousPostResetAdvance
            && (
              nonMonotonicOverPostResetCum
              || preResetRanges.some(
                (range) =>
                  incomingBase >= range.baselineTotal
                  && incomingTotal <= range.ceilingTotal,
              )
            )
          ) {
            return;
          }
        }
      }
      derivedUsage = this.deriveLiveThreadTokenUsage({
        appendLatestUsage: Boolean(recentlyCompletedTurn),
        backend: event.backend,
        observationSequence: work.observationSequence,
        threadId,
        tokenUsage,
        turnId,
      });
      requestUsage = this.observeLiveThreadRequestUsage({
        backend: event.backend,
        observedAt: work.observedAt,
        threadId,
        tokenUsage,
        turnId,
      });
      if (usageRecords?.latestUsage) {
        const lastRequest = requestUsage?.cumulativeInputTokens === cumulativeUsage?.inputTokens
          ? requestUsage?.latestRequest
          : undefined;
        requestObservedAt = lastRequest?.observedAt ?? work.observedAt;
      }
      contextDrop = detectObservedContextWindowDrop({
        cursor: this.liveThreadReplayInputCursor.get(
          [event.backend, threadId].join(":"),
        ),
        tokenUsage,
      });
      observedReplays = this.observeLiveThreadContextReplay({
        backend: event.backend,
        threadId,
        tokenUsage,
        turnId,
      });
      if (!isAcpBackendId(event.backend)) {
        contextWindow = this.observeLiveThreadContextWindow({
          backend: event.backend,
          threadId,
          tokenUsage,
          turnId,
        });
      }
    } finally {
      // Publish the cumulative cursor before any overlay or sqlite await lets
      // a later arrival overtake this derivation.
      this.finishLiveThreadUsageDerivation(work);
    }
    if (!derivedUsage) {
      return;
    }
    if (contextDrop) {
      await this.handleInferredThreadCompaction({
        backend: event.backend,
        contextDrop,
        threadId,
        turnId,
      });
    }

    // Six scalars and this turn's usage row, never the whole overlay: this
    // runs on every token-usage event.
    const overlay = this.context.stores.usage.readThreadUsageSettings
      ? await this.context.stores.usage.readThreadUsageSettings({ backend: event.backend, threadId })
      : await this.context.stores.threads.getThreadOverlayState({ backend: event.backend, threadId });
    const turnUsageActivity = turnId && this.context.stores.usage.readThreadUsageActivityForTurn
      ? await this.context.stores.usage.readThreadUsageActivityForTurn({ backend: event.backend, threadId, turnId })
      : undefined;
    const tokenUsage = notification.params.tokenUsage;
    const model =
      (typeof notification.params.model === "string" && notification.params.model.trim()
        ? notification.params.model.trim()
        : undefined) ??
      readUsageString(tokenUsage, ["model", "modelId", "model_id"]) ??
      overlay?.model;
    const serviceTier = (
      readUsageString(tokenUsage, ["serviceTier", "service_tier"]) ??
      overlay?.serviceTier
    ) || undefined;
    const fastMode =
      readUsageBoolean(tokenUsage, ["fastMode", "fast_mode"]) ??
      overlay?.fastMode;
    const reasoningEffort =
      readUsageString(tokenUsage, [
        "reasoningEffort",
        "reasoning_effort",
        "effort",
      ]) ??
      overlay?.reasoningEffort;
    const resolvedUsageTiming = resolveLiveThreadUsageTiming({
      activity: turnUsageActivity,
      reportedStartedAt: turnId
        ? this.usageTurnStartTimes.get(JSON.stringify([event.backend, threadId, turnId]))
        : undefined,
      turnId,
    });
    const usageTiming = {
      ...resolvedUsageTiming,
      ...(recentlyCompletedTurn?.completedAt !== undefined
        && resolvedUsageTiming.completedAt === undefined
          ? { completedAt: recentlyCompletedTurn.completedAt }
          : {}),
      ...(recentlyCompletedTurn?.startedAt !== undefined
        && resolvedUsageTiming.startedAt === undefined
          ? { startedAt: recentlyCompletedTurn.startedAt }
          : {}),
    };
    const createdAt = usageTiming.createdAt ?? usageTiming.completedAt ?? work.observedAt;
    // The renderer displays this notification's latest request when present.
    const pricingAt = requestObservedAt ?? createdAt;
    const line = buildLiveThreadUsageLine({
      attributed: derivedUsage.attributed,
      backend: event.backend,
      cumulativeTokenUsage: derivedUsage.cumulativeTokenUsage,
      ...usageTiming,
      createdAt,
      fastMode,
      contextWindow,
      model,
      observedReplays,
      reasoningEffort,
      requestUsage,
      serviceTier,
      threadId,
      tokenUsage: derivedUsage.turnTokenUsage,
      turnId,
    });
    if (!line) {
      return pricingAt;
    }
    if (event.backend === "claude") {
      const reported = readRecord(tokenUsage)?.claudeCostUSD;
      if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
        // The runtime accounts for cache creation, model routing, compaction,
        // and subagents. Its estimate outranks a catalog guess. Component
        // prices are unavailable; never fabricate their allocation.
        line.totalCostMicros = Math.round(reported * 1_000_000);
        line.priceStatus = "priced";
        line.provider = "anthropic";
        line.pricingBasis = "provider-reported";
        line.pricingCatalogId = undefined;
        line.pricingCatalogVersion = undefined;
        line.pricingRateId = undefined;
        line.requestPricing = undefined;
        line.priceUnavailableReason = undefined;
        line.uncachedInputCostMicros = 0;
        line.cachedInputCostMicros = 0;
        line.cacheWriteInputCostMicros = 0;
        line.outputCostMicros = 0;
        line.settingsSource = "event";
        line.settingsConfidence = "exact";
      }
    }
    const accountKey = await this.usageAccountForTurn(event.backend, threadId, turnId);
    if (accountKey) line.accountKey = accountKey;
    if (typeof this.context.stores.usage.upsertThreadUsageLine === "function") {
      const batchesLiveUsage =
        typeof this.context.stores.usage.upsertThreadUsageLines === "function";
      if (!batchesLiveUsage) {
        await this.context.stores.usage.upsertThreadUsageLine({ line });
        logUnpricedThreadUsageLine(line);
      }
      // Best-effort: a failure here must never block the load-bearing pricing
      // write/notification path. The bulk path prepares the rare fork baseline
      // before arming its timer, so the later pricing event includes both.
      try {
        await this.captureForkBaselineUsageLine({
          backend: event.backend,
          fastMode,
          inheritedTokenUsage: derivedUsage.seededBaselineTokenUsage,
          model,
          overlay,
          serviceTier,
          threadId,
          turnId,
          usageTiming,
        });
      } catch (error) {
        backendRegistryLog.warn("fork-baseline usage capture failed", {
          backend: event.backend,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (batchesLiveUsage) {
        this.bufferLiveThreadUsageLine({
          backend: event.backend,
          line,
          observationSequence: work.observationSequence,
        });
        return pricingAt;
      }
      await this.emitThreadPricingUpdated({
        ...(line.parentThreadId === undefined && line.turnId
          ? { activeTurnIds: [line.turnId] }
          : {}),
        backend: event.backend,
        threadId: line.parentThreadId ?? line.threadId,
      });
    }
    return pricingAt;
  }

  discardPendingLiveUsageForThreadTurn(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId?: string;
  }): void {
    for (const [usageLineId, pending] of this.pendingLiveThreadUsageLines) {
      if (
        pending.backend === params.backend
        && pending.line.threadId === params.threadId
        && (params.turnId === undefined || pending.line.turnId === params.turnId)
      ) {
        this.removePendingLiveThreadUsageLine(usageLineId);
      }
    }
  }

  private bufferLiveThreadUsageLine(
    pending: PendingLiveThreadUsageLine,
  ): void {
    const existing = this.pendingLiveThreadUsageLines.get(
      pending.line.usageLineId,
    );
    if (
      !existing
      || pending.observationSequence > existing.observationSequence
    ) {
      this.setPendingLiveThreadUsageLine(pending.line.usageLineId, pending);
    }
    this.scheduleLiveThreadUsageFlush();
  }

  private scheduleLiveThreadUsageFlush(): void {
    if (this.pendingLiveThreadUsageTimer || this.context.lifecycle.closed) {
      return;
    }
    this.pendingLiveThreadUsageTimer = setTimeout(() => {
      this.pendingLiveThreadUsageTimer = undefined;
      void this.flushLiveThreadUsageLines();
    }, LIVE_THREAD_USAGE_FLUSH_INTERVAL_MS);
    this.pendingLiveThreadUsageTimer.unref?.();
  }

  /**
   * Write buffered usage lines, then publish pricing for each thread they
   * touched. `deferPricingFor` holds back that one thread's publish and
   * returns what it would have carried, so a turn end can publish once after
   * its later writes.
   */
  flushLiveThreadUsageLines(
    options: {
      deferPricingFor?: { backend: AppServerBackendKind; threadId: string };
      durabilityOnly?: boolean;
      filterThread?: { backend: AppServerBackendKind; threadId: string };
      force?: boolean;
    } = {},
  ): Promise<DeferredThreadPricing | undefined> {
    const flushed = this.liveThreadUsageFlushChain.then(() =>
      this.writePendingLiveThreadUsageLines(options),
    );
    this.liveThreadUsageFlushChain = flushed.then(() => undefined, () => undefined);
    return flushed.then(async (batch) => {
      const published = this.liveThreadUsagePricingChain.then(async () => {
        for (const target of batch?.pricingTargets ?? []) {
          try {
            await this.emitThreadPricingUpdated({
              ...(target.activeTurnIds.size > 0 ? { activeTurnIds: [...target.activeTurnIds] } : {}),
              backend: target.backend, threadId: target.threadId,
            });
          } catch (error) {
            backendRegistryLog.warn("live thread pricing update failed", {
              backend: target.backend, threadId: target.threadId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      });
      this.liveThreadUsagePricingChain = published.catch(() => undefined);
      if (!options.durabilityOnly) await published;
      return batch?.deferredPricing;
    }).catch(async (error: unknown) => {
      // Hydration must not supersede rows whose delayed insert could still
      // land afterward. Timer/terminal callers retain their retry behavior.
      if (options.durabilityOnly) throw error;
      await this.liveThreadUsagePricingChain;
      return undefined;
    });
  }

  private async writePendingLiveThreadUsageLines(
    options: {
      deferPricingFor?: { backend: AppServerBackendKind; threadId: string };
      filterThread?: { backend: AppServerBackendKind; threadId: string };
      force?: boolean;
    } = {},
  ): Promise<LiveThreadUsageBatch | undefined> {
    if (this.pendingLiveThreadUsageTimer) {
      clearTimeout(this.pendingLiveThreadUsageTimer);
      this.pendingLiveThreadUsageTimer = undefined;
    }
    if (
      this.pendingLiveThreadUsageLines.size === 0
      || typeof this.context.stores.usage.upsertThreadUsageLines !== "function"
    ) {
      return undefined;
    }

    const deferEarlyReviewCandidates =
      !options.force && this.managedReviewService.hasPendingReviewStart?.() === true;
    const pending: PendingLiveThreadUsageLine[] = [];
    for (const [usageLineId, entry] of this.pendingLiveThreadUsageLines) {
      if (
        options.filterThread
        && (
          entry.backend !== options.filterThread.backend
          || (
            entry.line.threadId !== options.filterThread.threadId
            && entry.line.parentThreadId !== options.filterThread.threadId
          )
        )
      ) {
        continue;
      }
      if (
        deferEarlyReviewCandidates
        && this.subAgentMonitorService.hasBufferedEarlyReviewUsage?.(
          entry.backend,
          entry.line.threadId,
        ) === true
      ) {
        continue;
      }
      pending.push(entry);
      this.removePendingLiveThreadUsageLine(usageLineId);
    }
    if (this.pendingLiveThreadUsageLines.size > 0) {
      this.scheduleLiveThreadUsageFlush();
    }
    if (pending.length === 0) {
      return undefined;
    }
    try {
      const acpCompletions = pending.flatMap(({ acpCompletion }) => acpCompletion ? [acpCompletion] : []);
      const limitObservationEntries = pending.flatMap((entry) =>
        entry.limitObservation ? [[entry.line.usageLineId, entry.limitObservation] as const] : [],
      );
      await this.context.stores.usage.upsertThreadUsageLines({
        lines: pending.map((entry) => entry.line),
        ...(acpCompletions.length > 0 ? { acpCompletions } : {}),
        ...(limitObservationEntries.length > 0
          ? { limitObservations: Object.fromEntries(limitObservationEntries) }
          : {}),
      });
      for (const { line } of pending) {
        logUnpricedThreadUsageLine(line);
      }
    } catch (error) {
      for (const entry of pending) {
        this.requeueFailedLiveThreadUsageLine(entry);
      }
      backendRegistryLog.warn("live thread usage batch write failed", {
        error: error instanceof Error ? error.message : String(error),
        lineCount: pending.length,
        usageLineIds: pending
          .slice(0, 10)
          .map((entry) => entry.line.usageLineId),
      });
      throw error;
    }

    const pricingTargets = new Map<
      string,
      {
        activeTurnIds: Set<string>;
        backend: AppServerBackendKind;
        threadId: string;
      }
    >();
    for (const { backend, line } of pending) {
      const threadId = line.parentThreadId ?? line.threadId;
      const key = JSON.stringify([backend, threadId]);
      const target = pricingTargets.get(key) ?? {
        activeTurnIds: new Set<string>(),
        backend,
        threadId,
      };
      if (line.parentThreadId === undefined && line.turnId) {
        target.activeTurnIds.add(line.turnId);
      }
      pricingTargets.set(key, target);
    }
    const deferred = options.deferPricingFor;
    let deferredPricing: DeferredThreadPricing | undefined;
    const publishTargets: LiveThreadUsageBatch["pricingTargets"] = [];
    for (const target of pricingTargets.values()) {
      if (
        deferred
        && target.backend === deferred.backend
        && target.threadId === deferred.threadId
      ) {
        deferredPricing = { activeTurnIds: [...target.activeTurnIds] };
        continue;
      }
      publishTargets.push(target);
    }
    return { deferredPricing, pricingTargets: publishTargets };
  }

  private requeueFailedLiveThreadUsageLine(
    pending: PendingLiveThreadUsageLine,
  ): void {
    if (this.context.lifecycle.closed) {
      // Shutdown already made its one durability attempt. Re-arming here would
      // let a timer write against a store after the registry has closed.
      return;
    }
    const newer = this.pendingLiveThreadUsageLines.get(
      pending.line.usageLineId,
    );
    if (
      !newer
      || pending.observationSequence > newer.observationSequence
    ) {
      this.setPendingLiveThreadUsageLine(pending.line.usageLineId, pending);
    }
    this.scheduleLiveThreadUsageFlush();
  }

  /**
   * On a fork's first observed turn, persist the context copied in at the fork
   * point as a zero-cost `scope: "fork-baseline"` usage line. That inherited
   * history was already billed on the parent thread; recording it as a real
   * (but $0) line stops the renderer from inventing a priced "Historical usage
   * estimate" gap for it and gives it an explicit "Fork point" card instead.
   *
   * Guarded to run at most once per fork via `forkBaselineCaptured`, and only
   * for threads with a recorded `forkSourceThreadId` — non-fork threads (whose
   * cumulative-vs-observed gaps are genuinely their own unobserved usage) are
   * left untouched.
   */
  private async captureForkBaselineUsageLine(params: {
    backend: AppServerBackendKind;
    fastMode?: boolean;
    inheritedTokenUsage?: TaskMonitorTokenUsageBreakdown;
    model?: string;
    overlay?: Pick<ThreadOverlayState, "forkSourceThreadId" | "forkBaselineCaptured">;
    serviceTier?: string;
    threadId: string;
    turnId?: string;
    usageTiming: { completedAt?: number; createdAt?: number; startedAt?: number };
  }): Promise<void> {
    if (
      !params.overlay?.forkSourceThreadId ||
      params.overlay.forkBaselineCaptured ||
      !params.inheritedTokenUsage ||
      typeof this.context.stores.usage.upsertThreadUsageLine !== "function"
    ) {
      return;
    }

    // The seeded baseline (`total − latest`) only equals the inherited fork
    // context on the fork's FIRST observed turn. If this thread already has an
    // observed turn line for a different turn, the baseline has folded this
    // thread's own earlier usage into the "inherited" amount — capturing it
    // would under-bill. Skip and latch (capturing on a later turn would be
    // wrong too). This catches the observed-earlier-turn window; a fork whose
    // first turn was never seen live still mis-attributes (known limitation).
    if (
      params.turnId &&
      (await this.threadHasObservedTurnBefore({
        backend: params.backend,
        threadId: params.threadId,
        turnId: params.turnId,
      }))
    ) {
      await this.latchForkBaselineCaptured(params.backend, params.threadId);
      return;
    }

    const forkLine = buildForkBaselineUsageLine({
      backend: params.backend,
      fastMode: params.fastMode,
      inheritedTokenUsage: params.inheritedTokenUsage,
      model: params.model,
      serviceTier: params.serviceTier,
      threadId: params.threadId,
      usageTiming: params.usageTiming,
    });
    // Persist the fork-baseline line when there are inherited tokens to
    // attribute; a fork of an empty-context parent has none, but we still latch
    // the guard below so we don't re-check every subsequent turn.
    if (forkLine) {
      await this.context.stores.usage.upsertThreadUsageLine({ line: forkLine });
    }
    await this.latchForkBaselineCaptured(params.backend, params.threadId);
  }

  private async latchForkBaselineCaptured(
    backend: AppServerBackendKind,
    threadId: string,
  ): Promise<void> {
    await this.context.stores.threads.setThreadForkOrigin?.({
      backend,
      threadId,
      forkBaselineCaptured: true,
    });
  }

  /**
   * True when this thread already has a persisted turn usage line for a turn
   * OTHER than `turnId`. Used to detect that a fork's first turn is not the one
   * being observed now, so its inherited-context baseline can't be trusted.
   * Only the thread's own lines count — rolled-up child/monitor lines
   * (different `threadId`) are ignored.
   */
  private async threadHasObservedTurnBefore(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
  }): Promise<boolean> {
    if (typeof this.context.stores.usage.readThreadPricing !== "function") {
      return false;
    }
    const { lines } = await this.context.stores.usage.readThreadPricing({
      backend: params.backend,
      threadId: params.threadId,
    });
    return lines.some(
      (line) =>
        line.threadId === params.threadId &&
        line.scope === "turn" &&
        Boolean(line.turnId) &&
        line.turnId !== params.turnId,
    );
  }

  private async suggestMonitorJob(
    invocation: ThreadToolInvocationRecord,
    kind: MonitorJobSuggestionKind = "sustained-poll",
  ): Promise<void> {
    const { backend, threadId, turnId } = invocation;
    if (isAcpBackendId(backend) && turnId) {
      this.pendingAcpMonitorJobSuggestions.set(
        taskMonitorThreadKey(backend, threadId),
        { turnId, kind },
      );
      return;
    }
    // Only Codex uses native active-turn steering. ACP reminders ride an
    // existing MCP response, because ACP steering may queue a new turn.
    if (backend !== "codex" || !turnId) return;
    if (!await this.claimEligibleMonitorJobSuggestion({ backend, threadId, turnId })) return;
    const text = kind === "tight-poll"
      ? TIGHT_POLLING_SUGGESTION
      : MONITOR_JOB_SUGGESTION;
    await this.host().steerTurn({
      backend,
      threadId,
      expectedTurnId: turnId,
      requestId: `monitor-job-suggestion:${backend}:${threadId}:${turnId}`,
      input: [{ type: "text", text }],
    }, MONITOR_JOB_SUGGESTION_ORIGIN);
  }

  async takeAcpMonitorJobSuggestion(
    context: ResolvedAgentToolMcpCallContext,
  ): Promise<string | undefined> {
    const { backend, threadId, turnId } = context;
    const key = taskMonitorThreadKey(backend, threadId);
    const pending = this.pendingAcpMonitorJobSuggestions.get(key);
    if (!isAcpBackendId(backend) || pending?.turnId !== turnId) return;
    if (!await this.claimEligibleMonitorJobSuggestion(context)) return;
    this.pendingAcpMonitorJobSuggestions.delete(key);
    return pending.kind === "tight-poll"
      ? TIGHT_POLLING_SUGGESTION
      : MONITOR_JOB_SUGGESTION;
  }

  private async claimEligibleMonitorJobSuggestion(
    { backend, threadId, turnId }: ResolvedAgentToolMcpCallContext,
  ): Promise<boolean> {
    if (this.subAgentMonitorService.resolveSubAgentThreadOwner({ backend, threadId }).isSubAgent) return false;
    if (this.subAgentMonitorService.isTaskMonitorThread({ backend, threadId })) return false;
    if (!await this.monitorJobSuggestionEnabledForThread(backend, threadId)) return false;
    if (this.host().getActiveTurnForThread({ backend, threadId })?.turnId !== turnId) return false;
    return this.context.stores.toolAccounting.claimMonitorJobSuggestion({ backend, threadId, turnId });
  }

  /**
   * The Claude form of the monitor suggestion, appended to the Bash or Monitor
   * result that earned it. Claude waits on CI in one background shell or one
   * Monitor watcher, so a single CI wait qualifies; repeated foreground checks
   * qualify through the same detector Codex uses. At most once per turn.
   */
  async suggestClaudeMonitorJob(params: {
    threadId: string;
    turnId: string;
    toolName: string;
    command: string;
    toolUseId?: string;
  }): Promise<string | undefined> {
    const backend = "claude";
    const { threadId, turnId } = params;
    const normalized = normalizeToolInvocationCommand({
      toolName: params.toolName,
      command: params.command,
    });
    const repeated = this.monitorJobSuggestionDetector.observe({
      backend,
      threadId,
      turnId,
      invocationId: params.toolUseId ?? randomUUID(),
      toolName: params.toolName,
      category: normalized.category,
      normalizedCommand: normalized.normalizedCommand,
      observedAt: Date.now(),
    });
    if (!repeated && !isCiWaitCommand(params.command)) return undefined;
    if (this.subAgentMonitorService.resolveSubAgentThreadOwner({ backend, threadId }).isSubAgent) return undefined;
    if (this.subAgentMonitorService.isTaskMonitorThread({ backend, threadId })) return undefined;
    if (!await this.monitorJobSuggestionEnabledForThread(backend, threadId)) return undefined;
    if (!this.context.stores.toolAccounting.claimMonitorJobSuggestion({ backend, threadId, turnId })) return undefined;
    backendRegistryLog.info("monitor job suggestion appended to Claude tool result", {
      threadId,
      turnId,
      toolName: params.toolName,
      reason: repeated ? "repeated-check" : "ci-wait",
    });
    return CLAUDE_MONITOR_JOB_SUGGESTION;
  }

  private async monitorJobSuggestionEnabledForThread(
    backend: AppServerBackendKind,
    threadId: string,
  ): Promise<boolean> {
    const overlay = await this.context.stores.threads.getThreadOverlayState({ backend, threadId });
    if (overlay?.jobMonitorCreationEnabled === false) return false;
    return overlay?.monitorJobSuggestionsEnabled
      ?? this.host().toolOutputAlertPolicy.monitorJobSuggestionsEnabled
      ?? true;
  }

  private monitorJobHeuristicEnabled(): boolean {
    return this.host().resolveTokenMiserEnabledFn()
      && this.host().resolveTokenMiserPollingReviewsEnabledFn();
  }

  private rememberMonitorJobHeuristicMessage(event: AgentEvent): void {
    if (
      !this.monitorJobHeuristicEnabled()
      || event.backend !== "codex"
      || event.notification.method !== "item/completed"
      || readNotificationItemType(event.notification) !== "agentMessage"
    ) return;
    const params = readRecord(event.notification.params);
    const threadId = readNonEmptyString(params?.threadId);
    const turnId = readNonEmptyString(params?.turnId);
    const text = textFragmentsFromCodexNotification(event.notification)
      .join("\n")
      .trim();
    if (!threadId || !turnId || !text) return;
    this.monitorJobHeuristicDetector.observeAssistantMessage({
      backend: event.backend,
      threadId,
      turnId,
      observedAt: Date.now(),
      text,
    });
  }

  private async reviewMonitorJobHeuristic(
    evidence: MonitorJobHeuristicEvidence,
    invocation: ThreadToolInvocationRecord,
  ): Promise<void> {
    if (
      !this.monitorJobHeuristicEnabled()
      || evidence.backend !== "codex"
      || this.host().getActiveTurnForThread({
        backend: evidence.backend,
        threadId: evidence.threadId,
      })?.turnId !== evidence.turnId
      || !this.context.providers.codex.generateStructuredObject
    ) return;
    if (
      this.subAgentMonitorService.resolveSubAgentThreadOwner({
        backend: evidence.backend,
        threadId: evidence.threadId,
      }).isSubAgent
      || this.subAgentMonitorService.isTaskMonitorThread({
        backend: evidence.backend,
        threadId: evidence.threadId,
      })
      || !await this.monitorJobSuggestionEnabledForThread(
        evidence.backend,
        evidence.threadId,
      )
    ) return;
    const result = await this.context.providers.codex.generateStructuredObject({
      system: MONITOR_JOB_HEURISTIC_SYSTEM,
      prompt: buildMonitorJobHeuristicPrompt(evidence),
      schema: MONITOR_JOB_HEURISTIC_SCHEMA,
      helper: "token_miser_polling_reviews",
      disableExecution: true,
      isMatch: (record) => Boolean(parseMonitorJobHeuristicDecision(record)),
      timeoutMs: 45_000,
      turnTimeoutMs: 45_000,
    });
    if (result.status !== "ok") {
      backendRegistryLog.warn("monitor job heuristic review failed open", {
        threadId: evidence.threadId,
        turnId: evidence.turnId,
        reason: result.reason,
      });
      return;
    }
    const decision = parseMonitorJobHeuristicDecision(result.object);
    if (!decision) return;
    backendRegistryLog.info("monitor job heuristic review completed", {
      threadId: evidence.threadId,
      turnId: evidence.turnId,
      decision: decision.decision,
      model: result.model,
    });
    if (decision.decision === "suggest_monitor") {
      await this.suggestMonitorJob(invocation);
    }
  }

  /**
   * Observe a Code Mode cell directly from the Token Miser reducer boundary so
   * nested `write_stdin` / `wait` scripts are detected even when Codex omits
   * script arguments on `item/completed` `functionCallOutput` notifications.
   * Deduplication by `call_id` prevents double-counting when both paths fire.
   */
  observeCodexCodeModeOutput(payload: TokenMiserCodeModeOutputPayload): void {
    if (!payload.thread_id || !payload.turn_id || !payload.call_id) return;
    const outputText = payload.content_items.map((item) => item.text).join("\n");
    const unwrapped = normalizeCodeModePollingCommand(payload.script, outputText);
    const hasRunningEmptyOutput =
      isEmptyPollingOutput(outputText)
      && (/\bProcess running with session ID\s+\S+/i.test(outputText)
        || /\bScript running with cell ID\s+\S+/i.test(outputText));
    if (!unwrapped && !hasRunningEmptyOutput) return;
    const syntheticEvent = {
      backend: "codex" as const,
      notification: {
        method: "item/completed" as const,
        params: {
          threadId: payload.thread_id,
          turnId: payload.turn_id,
          item: {
            id: payload.call_id,
            type: "functionCall",
            name: "exec",
            status: "completed",
            ...(payload.script ? { arguments: { input: payload.script } } : {}),
            functionCallOutput: outputText,
          },
        },
      },
    } as AgentEvent;
    void this.recordToolInvocationAccounting(syntheticEvent).catch(() => undefined);
  }

  async recordToolInvocationAccounting(event: AgentEvent): Promise<void> {
    this.rememberMonitorJobHeuristicMessage(event);
    const now = Date.now();
    if (event.notification.method === "item/commandExecution/outputDelta") {
      const deltaParams = event.notification.params as {
        delta?: string;
        itemId?: string;
        threadId?: string;
      };
      if (deltaParams.threadId && deltaParams.itemId && deltaParams.delta && deltaParams.delta.length > 0) {
        const deltaKey = `${event.backend}:${deltaParams.threadId}:${deltaParams.itemId}`;
        this.terminalOutputDeltaSeen.add(deltaKey);
        if (this.terminalOutputDeltaSeen.size > 256) {
          this.terminalOutputDeltaSeen.delete(this.terminalOutputDeltaSeen.values().next().value!);
        }
      }
    }
    let hadOutputDeltaSinceLastPoll: boolean | undefined;
    if (event.notification.method === "item/commandExecution/terminalInteraction") {
      const interactionParams = event.notification.params as {
        itemId?: string;
        stdin?: string;
        threadId?: string;
      };
      if (
        interactionParams.threadId
        && interactionParams.itemId
        && (!interactionParams.stdin || interactionParams.stdin.length === 0)
      ) {
        const deltaKey = `${event.backend}:${interactionParams.threadId}:${interactionParams.itemId}`;
        hadOutputDeltaSinceLastPoll = this.terminalOutputDeltaSeen.delete(deltaKey);
      }
    }
    const pollingMetadata = pollingMetadataFromNotification({
      notification: event.notification,
      hadOutputDeltaSinceLastPoll,
    });
    let observedForAccounting: ThreadToolInvocationRecord | undefined;
    if (
      (event.notification.method === "item/completed"
        || event.notification.method === "item/commandExecution/terminalInteraction")
      && (event.backend === "codex" || isAcpBackendId(event.backend))
    ) {
      if (event.notification.method === "item/completed") {
        const completedParams = readRecord(event.notification.params);
        const completedThreadId = readNonEmptyString(completedParams?.threadId);
        const completedItem = readRecord(completedParams?.item);
        const completedItemId = readNonEmptyString(completedItem?.id);
        if (completedThreadId && completedItemId) {
          this.terminalOutputDeltaSeen.delete(
            `${event.backend}:${completedThreadId}:${completedItemId}`,
          );
        }
      }
      const observed = toolInvocationFromNotification({
        backend: event.backend,
        notification: event.notification,
        includeSmallTools: true,
        now,
      });
      observedForAccounting = observed;
      if (observed) {
        const suggestionKind = this.monitorJobSuggestionDetector.observeWithReason({
          ...observed,
          ...pollingMetadata,
        });
        if (suggestionKind) {
          this.monitorJobHeuristicDetector.clear(observed.backend, observed.threadId);
          void this.suggestMonitorJob(observed, suggestionKind).catch((error) => {
            backendRegistryLog.warn("monitor job suggestion was not delivered", {
              threadId: observed.threadId,
              turnId: observed.turnId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } else if (
          event.backend === "codex"
          && event.notification.method === "item/completed"
          && this.monitorJobHeuristicEnabled()
        ) {
          const evidence = this.monitorJobHeuristicDetector.observeInvocation({
            invocation: observed,
            inputPreview: toolInvocationReviewInputFromNotification(
              event.notification,
            ),
            ...(pollingMetadata ?? {}),
          });
          if (evidence) {
            void this.reviewMonitorJobHeuristic(evidence, observed).catch((error) => {
              backendRegistryLog.warn("monitor job heuristic review failed open", {
                threadId: observed.threadId,
                turnId: observed.turnId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          }
        }
      }
    }
    if (
      event.notification.method === "turn/completed"
      || event.notification.method === "turn/failed"
      || event.notification.method === "turn/cancelled"
      || event.notification.method === "turn/interrupted"
    ) {
      const params = readRecord(event.notification.params);
      const threadId = readNonEmptyString(params?.threadId);
      const turnId = readNonEmptyString(params?.turnId) ?? readNonEmptyString(readRecord(params?.turn)?.id);
      if (threadId && turnId) {
        const scope = JSON.stringify([event.backend, threadId, turnId]);
        this.clearToolStreams(scope);
        this.context.stores.toolAccounting.finishToolTurn?.(event.backend, threadId, turnId);
        const key = taskMonitorThreadKey(event.backend, threadId);
        if (this.pendingAcpMonitorJobSuggestions.get(key)?.turnId === turnId) {
          this.pendingAcpMonitorJobSuggestions.delete(key);
        }
        const deltaPrefix = `${event.backend}:${threadId}:`;
        for (const deltaKey of this.terminalOutputDeltaSeen) {
          if (deltaKey.startsWith(deltaPrefix)) {
            this.terminalOutputDeltaSeen.delete(deltaKey);
          }
        }
        this.monitorJobSuggestionDetector.clear(event.backend, threadId);
        this.monitorJobHeuristicDetector.clear(event.backend, threadId);
        this.liveToolOutputIncidents.delete(
          `large-output:${event.backend}:${threadId}:${turnId}`,
        );
        this.liveToolOutputIncidents.delete(
          `noisy-polling:${event.backend}:${threadId}:${turnId}`,
        );
      }
    }
    if (typeof this.context.stores.toolAccounting.upsertThreadToolInvocation !== "function") {
      return;
    }
    const toolOutputAlertPolicy = this.host().toolOutputAlertPolicy;
    const largeOutputThresholdChars = toolOutputWarningChars(
      toolOutputAlertPolicy.repeatedLargeOutputMinimumPercent,
    );
    const readBloatDetection = this.readBloatTracker.observeNotification({
      backend: event.backend,
      largeOutputThresholdChars,
      notification: event.notification,
      now,
    });
    const observedItemType = event.notification.method === "item/completed"
      ? readNotificationItemType(event.notification)
      : undefined;
    let invocation =
      readBloatDetection?.invocation
      ?? (observedForAccounting
        ? (
            (
              observedItemType === "commandExecution"
              || (event.notification.method === "item/commandExecution/terminalInteraction"
                && observedForAccounting.category === "polling")
              || observedForAccounting.toolName === "wait"
              || (observedForAccounting.toolName === "write_stdin"
                && event.notification.method !== "item/commandExecution/terminalInteraction")
              || observedForAccounting.category === "polling"
              || observedForAccounting.outputChars >= largeOutputThresholdChars
            )
              ? observedForAccounting
              : undefined
          )
        : toolInvocationFromNotification({
            backend: event.backend,
            largeOutputThresholdChars,
            notification: event.notification,
            now,
          }));
    if (!invocation) {
      if (observedForAccounting && event.notification.method === "item/completed") {
        this.context.stores.toolAccounting.observeToolCompletion?.(observedForAccounting, false);
      }
      return;
    }

    const stream = this.streamedToolInvocationOutputTotals.get(invocation.invocationId);
    const method = event.notification.method;
    if (method === "item/started" || method === "item/commandExecution/outputDelta") {
      if (!stream && invocation.turnId) {
        const scope = JSON.stringify([invocation.backend, invocation.threadId, invocation.turnId]);
        if (!this.streamsByTurn.has(scope) && this.streamsByTurn.size >= 1024) {
          this.clearToolStreams(this.streamsByTurn.keys().next().value!);
        }
        const ids = this.streamsByTurn.get(scope) ?? new Set<string>();
        ids.add(invocation.invocationId);
        this.streamsByTurn.set(scope, ids);
      }
      if (method === "item/started") {
        // Starts provide attribution but no durable history or polling sample.
        if (!stream) this.streamedToolInvocationOutputTotals.set(invocation.invocationId, { total: invocation, alerted: false });
        return;
      }
    }
    if (stream) {
      const start = stream.total;
      const sparse = !invocation.normalizedCommand || invocation.normalizedCommand === invocation.toolName;
      invocation = {
        ...invocation,
        ...(sparse ? { normalizedCommand: start.normalizedCommand, category: start.category } : {}),
        startedAt: start.startedAt ?? start.observedAt,
        processId: invocation.processId ?? start.processId,
        sessionId: invocation.sessionId ?? start.sessionId,
      };
    }
    if (event.notification.method === "item/commandExecution/outputDelta") {
      // Accumulate counters in memory, including across timer and shutdown flushes.
      const buffered = this.bufferStreamedToolInvocationDelta(invocation);
      const crossedLargeOutputBoundary =
        (
          buffered.previousOutputChars < largeOutputThresholdChars
          && buffered.current.outputChars >= largeOutputThresholdChars
        )
        || (
          buffered.previousOutputChars < TOOL_OUTPUT_CAP_CHARS
          && buffered.current.outputChars >= TOOL_OUTPUT_CAP_CHARS
        );
      const detection = crossedLargeOutputBoundary
        ? detectLargeToolOutput({
            current: buffered.current,
            now,
            policy: toolOutputAlertPolicy,
            previousOutputChars: buffered.previousOutputChars,
          })
        : undefined;
      if (detection) {
        const incident = mergeLargeToolOutputIncident({
          current: this.liveToolOutputIncidents.get(detection.alert.alertId),
          detection,
          minimumWarningInvocationCount:
            toolOutputAlertPolicy.repeatedLargeOutputMinimumCalls,
        });
        this.liveToolOutputIncidents.set(
          incident.aggregate.alert.alertId,
          incident.aggregate,
        );
        if (!incident.shouldNotify) {
          return;
        }
        buffered.stream.alerted = true;
        buffered.stream.sinceAlert = undefined;
        const stored = await this.persistStreamedToolInvocationAlertBoundary({
          alert: incident.aggregate.alert,
          delta: buffered.delta,
        });
        await this.emitThreadToolAccountingUpdated({
          backend: stored.backend,
          threadId: stored.threadId,
          triggeredAlerts: [incident.aggregate.alert],
        });
      }
      return;
    }

    const invocationWithStreamedOutput =
      mergeToolInvocationLifecycleWithStreamedOutput(
        invocation,
        stream?.total,
      );
    if (event.notification.method === "item/completed") {
      this.streamedToolInvocationOutputTotals.delete(invocation.invocationId);
      if (invocation.turnId) {
        const scope = JSON.stringify([invocation.backend, invocation.threadId, invocation.turnId]);
        const ids = this.streamsByTurn.get(scope);
        ids?.delete(invocation.invocationId);
        if (!ids?.size) this.streamsByTurn.delete(scope);
      }
    }
    let shouldNotify = event.notification.method === "item/completed";
    const triggeredAlerts: ThreadToolInvocationAlert[] = [];
    const readBloatAlertEnabled = readBloatDetection
      ? readBloatDetection.noisyReason === "repeat-file-read-polling"
        ? toolOutputAlertPolicy.repeatedQueuedChecksEnabled
        : toolOutputAlertPolicy.outputCapHitsEnabled
          || toolOutputAlertPolicy.repeatedLargeOutputsEnabled
      : false;
    // Snapshot prior incident state before largeOutputIncident mutates
    // liveToolOutputIncidents so an un-notified 20k-39k large-output match
    // cannot pre-mark the invocation as already seen for read-bloat alerts.
    const rawPreviousReadBloatIncident = readBloatDetection && readBloatAlertEnabled
      ? this.liveToolOutputIncidents.get(readBloatDetection.alert.alertId)
      : undefined;
    const previousReadBloatIncident = rawPreviousReadBloatIncident
      ? {
          ...rawPreviousReadBloatIncident,
          ...(rawPreviousReadBloatIncident.trackedCases
            ? { trackedCases: new Map(rawPreviousReadBloatIncident.trackedCases) }
            : {}),
        }
      : undefined;
    const rawLargeOutputDetection = detectLargeToolOutput({
      current: invocationWithStreamedOutput,
      now,
      policy: toolOutputAlertPolicy,
    });
    const largeOutputIncident = rawLargeOutputDetection
      ? mergeLargeToolOutputIncident({
          current: this.liveToolOutputIncidents.get(
            rawLargeOutputDetection.alert.alertId,
          ),
          detection: rawLargeOutputDetection,
          minimumWarningInvocationCount:
            toolOutputAlertPolicy.repeatedLargeOutputMinimumCalls,
        })
      : undefined;
    if (largeOutputIncident) {
      this.liveToolOutputIncidents.set(
        largeOutputIncident.aggregate.alert.alertId,
        largeOutputIncident.aggregate,
      );
    }
    const largeOutputDetection = largeOutputIncident
      ? {
          alert: largeOutputIncident.aggregate.alert,
          cases: rawLargeOutputDetection!.cases,
          invocationIds: rawLargeOutputDetection!.invocationIds,
        }
      : undefined;
    const isVolatileDeferredCheck = invocationWithStreamedOutput.category === "polling";
    const pollingRecord: PollingToolInvocationRecord = {
      ...invocationWithStreamedOutput,
      ...pollingMetadata,
    };
    const volatileRecent = isVolatileDeferredCheck
      ? this.readVolatileDeferredChecks(invocationWithStreamedOutput, now)
      : [];
    const existingVolatile = volatileRecent.find(
      (record) => record.invocationId === pollingRecord.invocationId,
    );
    const mergedPollingRecord: PollingToolInvocationRecord = existingVolatile
      ? {
          ...pollingRecord,
          emptyPollOutput:
            pollingRecord.emptyPollOutput ?? existingVolatile.emptyPollOutput,
          yieldTimeMs:
            pollingRecord.yieldTimeMs ?? existingVolatile.yieldTimeMs,
        }
      : pollingRecord;
    const rawPollingDetection = isVolatileDeferredCheck && toolOutputAlertPolicy.repeatedQueuedChecksEnabled
      ? detectNoisyPolling({ current: mergedPollingRecord, now, recent: volatileRecent })
      : undefined;
    const pollingIncident = rawPollingDetection
      ? mergeLargeToolOutputIncident({
          current: this.liveToolOutputIncidents.get(
            rawPollingDetection.alert.alertId,
          ),
          detection: rawPollingDetection,
        })
      : undefined;
    if (pollingIncident) {
      this.liveToolOutputIncidents.set(
        pollingIncident.aggregate.alert.alertId,
        pollingIncident.aggregate,
      );
    }
    const pollingDetection = pollingIncident
      ? {
          alert: pollingIncident.aggregate.alert,
          cases: rawPollingDetection!.cases,
          invocationIds: pollingIncident.aggregate.alert.invocationIds ?? [],
          lookbackSince: rawPollingDetection!.lookbackSince,
        }
      : undefined;
    if (isVolatileDeferredCheck) {
      this.rememberVolatileDeferredCheck(mergedPollingRecord, now);
    }
    const largeOutputNotifying = Boolean(
      largeOutputDetection && largeOutputIncident?.shouldNotify,
    );
    const pollingNotifying = Boolean(
      pollingDetection && pollingIncident?.shouldNotify,
    );
    const readBloatCoveredByNotifyingAlert = Boolean(
      readBloatDetection
      && (
        (largeOutputNotifying && largeOutputDetection!.alert.alertId === readBloatDetection.alert.alertId)
        || (pollingNotifying && pollingDetection!.alert.alertId === readBloatDetection.alert.alertId)
      ),
    );
    const readBloatIncident =
      readBloatDetection && readBloatAlertEnabled && !readBloatCoveredByNotifyingAlert
        ? mergeLargeToolOutputIncident({
            current: previousReadBloatIncident,
            detection: readBloatDetection,
          })
        : undefined;
    if (readBloatIncident) {
      this.liveToolOutputIncidents.set(
        readBloatIncident.aggregate.alert.alertId,
        readBloatIncident.aggregate,
      );
    }
    const deterministicNoisyReason =
      event.notification.method === "item/completed"
        ? classifyDeterministicNoisyReason({
            category: invocationWithStreamedOutput.category,
            isImageRead:
              invocationWithStreamedOutput.normalizedCommand === "view_image"
              || invocationWithStreamedOutput.normalizedCommand?.startsWith("view_image ") === true,
            largeOutputThresholdChars,
            outputChars: invocationWithStreamedOutput.outputChars,
            outputState: invocationWithStreamedOutput.outputTruncated ? "truncated" : "available",
          })
        : undefined;
    const noisyReason = pollingDetection
      ? "repeat-polling-output"
      : readBloatDetection
        ? readBloatDetection.noisyReason
        : largeOutputDetection
          ? "large-output"
          : deterministicNoisyReason;

    if (event.notification.method === "item/completed") {
      this.context.stores.toolAccounting.observeToolCompletion?.(invocationWithStreamedOutput, Boolean(stream?.alerted));
    }

    // The incident explorer needs flagged cases. Routine calls should never
    // cause a write, a history summary scan or a viewer notification.
    if (!noisyReason && !stream?.alerted) return;

    // An alert on this stream must land before its terminal update.
    while ((this.inFlightToolInvocationDeltaIds.get(invocation.invocationId) ?? 0) > 0) {
      await this.toolInvocationDeltaFlushChain;
    }

    const previousPersistedPollingCount = pollingDetection
      ? this.persistedToolInvocationAlertCounts.get(
          pollingDetection.alert.alertId,
        )
      : undefined;
    const shouldPersistPollingAlert = Boolean(
      pollingDetection
      && (
        previousPersistedPollingCount === undefined
        || pollingDetection.alert.invocationCount
          >= previousPersistedPollingCount * 2
      ),
    );
    const alertsToPersist = [
      ...(largeOutputNotifying
        ? [largeOutputDetection!.alert]
        : []),
      ...(pollingDetection && shouldPersistPollingAlert
        ? [pollingDetection.alert]
        : []),
      ...(readBloatIncident?.shouldNotify
        ? [readBloatIncident.aggregate.alert]
        : []),
    ];
    const shellPollBoundary = shouldPersistPollingAlert && invocation.toolName === "commandExecution"
      && event.notification.method === "item/completed";
    if (!shellPollBoundary && isVolatileDeferredCheck && !largeOutputDetection && !readBloatDetection && !deterministicNoisyReason) {
      if (
        pollingDetection
        && shouldPersistPollingAlert
        && typeof this.context.stores.toolAccounting.upsertThreadToolInvocationAlert === "function"
      ) {
        await this.context.stores.toolAccounting.upsertThreadToolInvocationAlert({
          alert: pollingDetection.alert,
        });
        this.persistedToolInvocationAlertCounts.set(
          pollingDetection.alert.alertId,
          pollingDetection.alert.invocationCount,
        );
      }
      if (pollingDetection && shouldPersistPollingAlert && pollingIncident?.shouldNotify) {
        await this.emitThreadToolAccountingUpdated({
          backend: invocationWithStreamedOutput.backend,
          threadId: invocationWithStreamedOutput.threadId,
          triggeredAlerts: [pollingDetection.alert],
        });
      }
      return;
    }
    const pendingDeltaForInvocation = this.pendingToolInvocationDeltas.get(
      invocation.invocationId,
    );
    if (pendingDeltaForInvocation) {
      this.pendingToolInvocationDeltas.delete(invocation.invocationId);
    }
    // SQLite takes the maximum for terminal totals but sums in-progress
    // writes. Only include failed deltas in an in-progress update.
    const invocationWithUnflushedDelta =
      event.notification.method === "item/completed"
        ? invocationWithStreamedOutput
        : pendingDeltaForInvocation
          ? mergeToolInvocationLifecycleWithStreamedOutput(
              invocation,
              pendingDeltaForInvocation,
            )
          : invocation;
    const previousNoisyInvocationIds =
      pollingDetection && !shellPollBoundary && previousPersistedPollingCount === undefined
        ? pollingDetection.invocationIds.filter(
            (invocationId) => invocationId !== invocation.invocationId,
          )
        : [];
    const suggestedPrompt = pollingDetection?.alert.suggestedPrompt
      ?? readBloatDetection?.alert.suggestedPrompt
      ?? largeOutputDetection?.alert.suggestedPrompt;
    const invocationToPersist = {
      ...invocationWithUnflushedDelta,
      outputState: invocationWithUnflushedDelta.outputTruncated ? "truncated" as const : "available" as const,
      source: "live" as const,
      ...(noisyReason
        ? {
            noisy: true,
            noisyReason,
          }
        : {}),
      ...(suggestedPrompt ? { suggestedPrompt } : {}),
    };
    const peers = this.reserveIncidentStreams(largeOutputNotifying ? largeOutputDetection?.alert : undefined, invocation.invocationId);
    const evidence = [...peers];
    if (shellPollBoundary && rawPollingDetection) {
      const ids = new Set(rawPollingDetection.invocationIds);
      for (const prior of volatileRecent) {
        if (prior.invocationId !== invocation.invocationId && ids.has(prior.invocationId)) {
          evidence.push({ ...prior, noisy: true, noisyReason: "repeat-polling-output", source: "live" });
        }
      }
    }
    // A completion can trigger the aggregate while its peers are streaming.
    // Give their terminal handlers the same barrier as a delta-triggered alert.
    const peerWrite = peers.length ? Promise.withResolvers<void>() : undefined;
    if (peerWrite) this.toolInvocationDeltaFlushChain = this.toolInvocationDeltaFlushChain.then(() => peerWrite.promise);
    let stored: ThreadToolInvocationRecord;
    try {
      if (
        typeof this.context.stores.toolAccounting.persistThreadToolInvocationBoundary === "function"
      ) {
        stored = await this.context.stores.toolAccounting.persistThreadToolInvocationBoundary({
          alerts: alertsToPersist,
          ...(evidence.length ? { evidence } : {}),
          invocation: invocationToPersist,
          noisyInvocationIds: previousNoisyInvocationIds,
          ...(previousNoisyInvocationIds.length
            ? { noisyReason: "repeat-polling-output" }
            : {}),
        });
      } else {
        for (const row of evidence) await this.context.stores.toolAccounting.upsertThreadToolInvocation({ invocation: row });
        stored = await this.context.stores.toolAccounting.upsertThreadToolInvocation({
          invocation: invocationToPersist,
        });
        if (previousNoisyInvocationIds.length > 0) {
          if (
            typeof this.context.stores.toolAccounting.markThreadToolInvocationsNoisy === "function"
          ) {
            await this.context.stores.toolAccounting.markThreadToolInvocationsNoisy({
              invocationIds: previousNoisyInvocationIds,
              reason: "repeat-polling-output",
            });
          } else if (
            typeof this.context.stores.toolAccounting.markThreadToolInvocationNoisy === "function"
          ) {
            for (const invocationId of previousNoisyInvocationIds) {
              await this.context.stores.toolAccounting.markThreadToolInvocationNoisy({
                invocationId,
                reason: "repeat-polling-output",
              });
            }
          }
        }
        if (typeof this.context.stores.toolAccounting.upsertThreadToolInvocationAlert === "function") {
          for (const alert of alertsToPersist) {
            await this.context.stores.toolAccounting.upsertThreadToolInvocationAlert({ alert });
          }
        }
      }
    } catch (error) {
      if (pendingDeltaForInvocation) {
        this.requeueFailedToolInvocationDelta(pendingDeltaForInvocation);
      }
      for (const row of peers) this.requeueFailedToolInvocationDelta(row);
      throw error;
    } finally {
      for (const row of peers) this.unmarkToolInvocationDeltaInFlight(row.invocationId);
      peerWrite?.resolve();
    }
    if (pollingDetection && shouldPersistPollingAlert) {
      this.persistedToolInvocationAlertCounts.set(
        pollingDetection.alert.alertId,
        pollingDetection.alert.invocationCount,
      );
    }
    if (largeOutputNotifying) {
      triggeredAlerts.push(largeOutputDetection!.alert);
      shouldNotify = true;
    }
    if (pollingNotifying) {
      triggeredAlerts.push(pollingDetection!.alert);
      shouldNotify = true;
    }
    if (readBloatIncident?.shouldNotify) {
      triggeredAlerts.push(readBloatIncident.aggregate.alert);
      shouldNotify = true;
    }

    if (shouldNotify) {
      await this.emitThreadToolAccountingUpdated({
        backend: stored.backend,
        threadId: stored.threadId,
        triggeredAlerts,
      });
    }
  }

  private clearToolStreams(scope: string): void {
    for (const id of this.streamsByTurn.get(scope) ?? []) this.streamedToolInvocationOutputTotals.delete(id);
    this.streamsByTurn.delete(scope);
  }

  private bufferStreamedToolInvocationDelta(invocation: ThreadToolInvocationRecord) {
    const id = invocation.invocationId;
    const previous = this.streamedToolInvocationOutputTotals.get(id);
    const current = previous ? mergeStreamedToolInvocationDeltas(previous.total, invocation) : invocation;
    // The first alert can use the running total. Subsequent escalations must
    // add only the bytes since the previous alert to the in-progress row.
    const delta = !previous?.alerted
      ? current
      : previous.sinceAlert
        ? mergeStreamedToolInvocationDeltas(previous.sinceAlert, invocation)
        : invocation;
    const stream: ToolOutputStream = {
      total: current,
      sinceAlert: delta,
      alerted: previous?.alerted ?? false,
    };
    this.streamedToolInvocationOutputTotals.set(id, stream);
    return { current, previousOutputChars: previous?.total.outputChars ?? 0, delta, stream };
  }

  /** Only the bounded alert membership can contribute earlier streams. Reserve
   * their counters before yielding so an escalation cannot charge them twice. */
  private reserveIncidentStreams(alert: ThreadToolInvocationAlert | undefined, trigger: string) {
    const evidence: ThreadToolInvocationRecord[] = [];
    for (const id of alert?.invocationIds ?? []) {
      const stream = this.streamedToolInvocationOutputTotals.get(id);
      if (id === trigger || !stream || stream.alerted) continue;
      stream.alerted = true;
      stream.sinceAlert = undefined;
      this.markToolInvocationDeltaInFlight(id);
      evidence.push({
        ...stream.total, noisy: true, noisyReason: "large-output", source: "live",
        outputState: stream.total.outputTruncated ? "truncated" : "available",
      });
    }
    return evidence;
  }

  private persistStreamedToolInvocationAlertBoundary(params: {
    alert: ThreadToolInvocationAlert;
    delta: ThreadToolInvocationRecord;
  }): Promise<ThreadToolInvocationRecord> {
    const { invocationId } = params.delta;
    const evidence = this.reserveIncidentStreams(params.alert, invocationId);
    const retry = this.pendingToolInvocationDeltas.get(invocationId);
    this.pendingToolInvocationDeltas.delete(invocationId);
    const pending = retry ? mergeStreamedToolInvocationDeltas(retry, params.delta) : params.delta;
    this.markToolInvocationDeltaInFlight(invocationId);
    const invocation = {
      ...pending,
      noisy: true,
      noisyReason: "large-output",
      outputState: pending.outputTruncated ? "truncated" as const : "available" as const,
      source: "live" as const,
      suggestedPrompt: params.alert.suggestedPrompt,
    };
    const persisted = this.toolInvocationDeltaFlushChain.then(async () => {
      try {
        if (
          typeof this.context.stores.toolAccounting.persistThreadToolInvocationBoundary === "function"
        ) {
          return await this.context.stores.toolAccounting.persistThreadToolInvocationBoundary({
            alerts: [params.alert],
            ...(evidence.length ? { evidence } : {}),
            invocation,
          });
        }
        for (const row of evidence) await this.context.stores.toolAccounting.upsertThreadToolInvocation({ invocation: row });
        const stored = await this.context.stores.toolAccounting.upsertThreadToolInvocation({
          invocation,
        });
        if (
          typeof this.context.stores.toolAccounting.upsertThreadToolInvocationAlert === "function"
        ) {
          await this.context.stores.toolAccounting.upsertThreadToolInvocationAlert({
            alert: params.alert,
          });
        }
        return stored;
      } catch (error) {
        this.requeueFailedToolInvocationDelta(invocation);
        for (const row of evidence) this.requeueFailedToolInvocationDelta(row);
        throw error;
      } finally {
        this.unmarkToolInvocationDeltaInFlight(invocationId);
        for (const row of evidence) this.unmarkToolInvocationDeltaInFlight(row.invocationId);
      }
    });
    this.toolInvocationDeltaFlushChain = persisted.then(
      () => undefined,
      () => undefined,
    );
    return persisted;
  }

  private readVolatileDeferredChecks(
    invocation: ThreadToolInvocationRecord,
    now: number,
  ): PollingToolInvocationRecord[] {
    const key = [invocation.backend, invocation.threadId].join(":");
    const recent = (
      this.volatileDeferredCheckInvocations.get(key) ?? []
    ).filter((record) => record.observedAt >= toolAccountingLookbackSince(now));
    if (recent.length > 0) {
      this.volatileDeferredCheckInvocations.delete(key);
      this.volatileDeferredCheckInvocations.set(key, recent);
    } else {
      this.volatileDeferredCheckInvocations.delete(key);
    }
    return recent;
  }

  private rememberVolatileDeferredCheck(
    invocation: PollingToolInvocationRecord,
    now: number,
  ): void {
    const key = [invocation.backend, invocation.threadId].join(":");
    const recent = this.readVolatileDeferredChecks(invocation, now);
    const existing = recent.find(
      (record) => record.invocationId === invocation.invocationId,
    );
    const merged: PollingToolInvocationRecord = existing
      ? {
          ...invocation,
          emptyPollOutput: invocation.emptyPollOutput ?? existing.emptyPollOutput,
          yieldTimeMs: invocation.yieldTimeMs ?? existing.yieldTimeMs,
        }
      : invocation;
    const filtered = recent.filter(
      (record) => record.invocationId !== invocation.invocationId,
    );
    const next = [...filtered, merged].slice(-64);
    this.volatileDeferredCheckInvocations.delete(key);
    this.volatileDeferredCheckInvocations.set(key, next);
    if (this.volatileDeferredCheckInvocations.size > 128) {
      this.volatileDeferredCheckInvocations.delete(
        this.volatileDeferredCheckInvocations.keys().next().value!,
      );
    }
  }

  private scheduleStreamedToolInvocationFlush(): void {
    if (this.pendingToolInvocationDeltaTimer || this.context.lifecycle.closed) {
      return;
    }
    this.pendingToolInvocationDeltaTimer = setTimeout(() => {
      this.pendingToolInvocationDeltaTimer = undefined;
      void this.flushStreamedToolInvocationDeltas();
    }, TOOL_INCIDENT_RETRY_INTERVAL_MS);
    this.pendingToolInvocationDeltaTimer.unref?.();
  }

  /**
   * Drain failed incident writes after earlier boundaries on the same chain.
   * Routine live counters never enter this queue, including at shutdown.
   */
  flushStreamedToolInvocationDeltas(): Promise<void> {
    const flushed = this.toolInvocationDeltaFlushChain.then(() =>
      this.writePendingToolInvocationDeltas(),
    );
    this.toolInvocationDeltaFlushChain = flushed.catch(() => undefined);
    return flushed;
  }

  private async writePendingToolInvocationDeltas(): Promise<void> {
    // Whoever reached here is draining now, so a timer armed for this batch has
    // nothing left to do.
    if (this.pendingToolInvocationDeltaTimer) {
      clearTimeout(this.pendingToolInvocationDeltaTimer);
      this.pendingToolInvocationDeltaTimer = undefined;
    }
    if (
      this.pendingToolInvocationDeltas.size === 0
      || typeof this.context.stores.toolAccounting.upsertThreadToolInvocation !== "function"
    ) {
      return;
    }
    const pending = [...this.pendingToolInvocationDeltas.values()];
    this.pendingToolInvocationDeltas.clear();
    for (const invocation of pending) {
      this.markToolInvocationDeltaInFlight(invocation.invocationId);
    }
    try {
      if (
        pending.length > 1
        && typeof this.context.stores.toolAccounting.upsertThreadToolInvocations === "function"
      ) {
        try {
          await this.context.stores.toolAccounting.upsertThreadToolInvocations({
            invocations: pending,
          });
          return;
        } catch (error) {
          for (const invocation of pending) {
            this.requeueFailedToolInvocationDelta(invocation);
          }
          backendRegistryLog.warn("batched tool invocation output accounting write failed", {
            count: pending.length,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
      }
      for (const invocation of pending) {
        try {
          await this.context.stores.toolAccounting.upsertThreadToolInvocation({ invocation });
        } catch (error) {
          // Unlike the lifecycle write in `recordToolInvocationAccounting`, this
          // one has no caller to reject: most flushes run from a timer, where
          // throwing would only produce an unhandled rejection. Put the record
          // back instead, so a transient store failure costs a retry rather than
          // the whole accumulated window, and let the next flush carry it.
          this.requeueFailedToolInvocationDelta(invocation);
          backendRegistryLog.warn("tool invocation output accounting write failed", {
            backend: invocation.backend,
            error: error instanceof Error ? error.message : String(error),
            invocationId: invocation.invocationId,
            threadId: invocation.threadId,
          });
        }
      }
    } finally {
      for (const invocation of pending) {
        this.unmarkToolInvocationDeltaInFlight(invocation.invocationId);
      }
    }
  }

  private markToolInvocationDeltaInFlight(invocationId: string): void {
    this.inFlightToolInvocationDeltaIds.set(
      invocationId,
      (this.inFlightToolInvocationDeltaIds.get(invocationId) ?? 0) + 1,
    );
  }

  private unmarkToolInvocationDeltaInFlight(invocationId: string): void {
    const remaining = (this.inFlightToolInvocationDeltaIds.get(invocationId) ?? 0) - 1;
    if (remaining > 0) {
      this.inFlightToolInvocationDeltaIds.set(invocationId, remaining);
    } else {
      this.inFlightToolInvocationDeltaIds.delete(invocationId);
    }
  }

  private requeueFailedToolInvocationDelta(
    invocation: ThreadToolInvocationRecord,
  ): void {
    if (this.context.lifecycle.closed) {
      // Shutdown already took its one flush attempt; retrying would only queue
      // work against a store that is going away.
      return;
    }
    const newer = this.pendingToolInvocationDeltas.get(invocation.invocationId);
    this.pendingToolInvocationDeltas.set(
      invocation.invocationId,
      newer
        ? mergeStreamedToolInvocationDeltas(invocation, newer)
        : invocation,
    );
    this.scheduleStreamedToolInvocationFlush();
  }

  async recordTokenMiserHelperInference(
    params: Parameters<NonNullable<TokenMiserServiceOptions["onFocusedInference"]>>[0],
    boundedCaptureBackend?: AppServerBackendKind,
    helperBackend?: AppServerBackendKind,
  ): Promise<void> {
    const { threadId, turnId, inferenceId, usage: result } = params;
    if (!result.tokenUsage) return;
    const reportedCost = readRecord(result.tokenUsage)?.claudeCostUSD;
    const usage = buildTaskMonitorUsageSnapshot({
      providerCostUsd: typeof reportedCost === "number" ? reportedCost : undefined,
      model: result.model,
      serviceTier: result.serviceTier,
      tokenUsage: result.tokenUsage,
    });
    if (!usage) return;
    const line = buildTaskMonitorUsageLine({
      backend: boundedCaptureBackend ?? "codex",
      helperBackend: helperBackend ?? "codex",
      parentThreadId: threadId,
      accountKey: result.accountKey,
      monitorId: `system:token-miser-${boundedCaptureBackend ? "capture" : "focused"}:${inferenceId}`,
      monitorThreadId: result.helperThreadId ?? `token-miser-${boundedCaptureBackend ? "capture" : "focused"}:${inferenceId}`,
      monitorTurnId: result.helperTurnId ?? turnId,
      model: result.model, reasoningEffort: result.reasoningEffort,
      serviceTier: result.serviceTier, source: "monitor", usage,
    });
    logUnpricedThreadUsageLine(line);
    await this.context.stores.usage.upsertThreadUsageLine!({ line });
    await this.emitThreadPricingUpdated({ backend: boundedCaptureBackend ?? "codex", threadId });
  }

  /** Explicit readers can join or start the import even with Token Miser off. */
  prepareTokenMiserStorage(): Promise<void> {
    const store = this.host().tokenMiserStore;
    if (!store || this.context.lifecycle.closed) return Promise.resolve();
    return this.tokenMiserStoragePreparation ??= store.prune({
      maxAgeMs: 7 * 24 * 60 * 60 * 1_000,
      maxBytes: 512 * 1024 * 1024,
    }).then(() => this.markTokenMiserStoragePrepared()).catch((error) => {
      this.tokenMiserStoragePreparation = undefined;
      throw error;
    });
  }

  private markTokenMiserStoragePrepared(): void {
    if (this.tokenMiserStoragePrepared) return;
    this.tokenMiserStoragePrepared = true;
    // A previous replay restore may have read SQLite after a failed import.
    // The next request for that thread also needs to see any imported gates.
    this.restoredTokenMiserReplayThreads.clear();
  }

  scheduleTokenMiserLegacyCleanup(): void {
    const store = this.host().tokenMiserStore;
    if (!store || this.tokenMiserLegacyCleanupTimer || this.tokenMiserLegacyCleanup) return;
    // Remove old raw payloads even when nobody opens accounting. A fresh
    // profile has no legacy directory and needs no SQLite migration write.
    this.tokenMiserLegacyCleanupTimer = setTimeout(() => {
      this.tokenMiserLegacyCleanupTimer = undefined;
      this.tokenMiserLegacyCleanup = this.runTokenMiserSideEffect("legacyCleanup", async () => {
        if (!this.tokenMiserStoragePrepared && await store.hasLegacyFiles()) {
          await this.prepareTokenMiserStorage();
        }
      });
    }, TOKEN_MISER_LEGACY_CLEANUP_DELAY_MS);
    this.tokenMiserLegacyCleanupTimer.unref();
  }

  async drainTokenMiserLedgerWork(): Promise<void> {
    clearTimeout(this.tokenMiserLegacyCleanupTimer);
    this.tokenMiserLegacyCleanupTimer = undefined;
    await Promise.allSettled([
      this.tokenMiserLegacyCleanup,
      this.tokenMiserStoragePreparation,
      ...this.tokenMiserHistoryRepairs.values(),
      ...this.tokenMiserChargeRepairs.values(),
      ...this.tokenMiserReplayRestorations.values(),
    ]);
  }

  /** Backfill derived pricing and cards only when their historical view is
   * requested. Replay observations have their own thread-scoped restore. */
  repairTokenMiserHistory(threadId?: string, { chargesOnly = false } = {}): Promise<void> {
    const store = this.host().tokenMiserStore;
    if (!store || this.context.lifecycle.closed || this.repairedTokenMiserHistory.has(threadId)
      || this.repairedTokenMiserHistory.has(undefined)) return Promise.resolve();
    const repairs = chargesOnly ? this.tokenMiserChargeRepairs : this.tokenMiserHistoryRepairs;
    const repaired = chargesOnly ? this.repairedTokenMiserCharges : this.repairedTokenMiserHistory;
    if (repaired.has(threadId)) return Promise.resolve();
    const pending = repairs.get(threadId)
      ?? (chargesOnly ? this.tokenMiserHistoryRepairs.get(threadId) : undefined);
    if (pending) return pending;
    const repair = this.repairTokenMiserLedgerPages(store, threadId, chargesOnly).then((complete) => {
      if (complete) repaired.add(threadId);
    }).catch((error) => {
      backendRegistryLog.warn("Token Miser ledger reconciliation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => { repairs.delete(threadId); });
    repairs.set(threadId, repair);
    return repair;
  }

  private async repairTokenMiserLedgerPages(store: TokenMiserStore, threadId: string | undefined, chargesOnly: boolean): Promise<boolean> {
    await this.prepareTokenMiserStorage();
    const pricingChanged = new Map<string, { backend: AppServerBackendKind; threadId: string }>();
    let complete = true;
    await yieldToEventLoop();
    for (const page of store.listMetadataPages(TOKEN_MISER_LEDGER_BATCH_SIZE, threadId, true)) {
      if (this.context.lifecycle.closed) return false;
      try {
        const staleGateCards = new Set<string>();
        const options = { historical: true, publishPricing: false, chargesOnly, staleGateCards };
        const changed = await this.persistTokenMiserLedgerEntries(page, options);
        for (const item of changed) pricingChanged.set(JSON.stringify([item.backend, item.threadId]), item);
        if (staleGateCards.size > 0) {
          const fresh = [...staleGateCards].flatMap((id) => store.readPersistedMetadata(id) ?? []);
          staleGateCards.clear();
          for (const item of await this.persistTokenMiserLedgerEntries(fresh, options)) {
            pricingChanged.set(JSON.stringify([item.backend, item.threadId]), item);
          }
          // A gate that keeps changing remains eligible on the next read.
          if (staleGateCards.size > 0) complete = false;
        }
      } catch (error) {
        complete = false;
        backendRegistryLog.warn("Token Miser ledger page persistence failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await yieldToEventLoop();
    }
    for (const { backend, threadId: changedThreadId } of pricingChanged.values()) {
      if (this.context.lifecycle.closed) return false;
      await this.emitThreadPricingUpdated({ backend, threadId: changedThreadId });
      await yieldToEventLoop();
    }
    return complete;
  }

  restoreTokenMiserReplayForThread(
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): Promise<void> {
    const store = this.host().tokenMiserStore;
    if (!store || this.context.lifecycle.closed) return Promise.resolve();
    // Settings or another owner can complete the import. In the degraded
    // path, check the indexed marker instead of retrying filesystem work.
    if (!this.tokenMiserStoragePrepared && this.tokenMiserReplayStoragePreparation && store.hasCompletedLegacyImport()) {
      this.markTokenMiserStoragePrepared();
    }
    const scopeKey = backend === "codex" ? threadId : `${backend}:${threadId}`;
    if (this.restoredTokenMiserReplayThreads.has(scopeKey)) return Promise.resolve();
    const pending = this.tokenMiserReplayRestorations.get(scopeKey);
    if (pending) return pending;
    const restore = this.restoreTokenMiserReplayPages(store, threadId, backend).then((complete) => {
      if (complete) {
        this.restoredTokenMiserReplayThreads.add(scopeKey);
        if (this.tokenMiserStoragePrepared) this.tokenMiserLiveCompactionBoundaries.delete(scopeKey);
      }
    }).finally(() => { this.tokenMiserReplayRestorations.delete(scopeKey); });
    this.tokenMiserReplayRestorations.set(scopeKey, restore);
    return restore;
  }

  private async restoreTokenMiserReplayPages(
    store: TokenMiserStore,
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): Promise<boolean> {
    // Live usage can continue from SQLite if legacy files cannot be imported.
    // A stream attempts the import once. Explicit accounting reads can retry.
    await (this.tokenMiserReplayStoragePreparation ??= this.runTokenMiserSideEffect(
      "prepareReplayStorage", () => this.prepareTokenMiserStorage(),
    ));
    const preparedAtStart = this.tokenMiserStoragePrepared;
    // The request cursor belongs to this session. Only the gate
    // records survive a restart.
    const scopeKey = backend === "codex" ? threadId : `${backend}:${threadId}`;
    let persistedBoundary: Promise<number> | undefined;
    for (const open of store.listOpenReplayPages(TOKEN_MISER_LEDGER_BATCH_SIZE, threadId)) {
      if (this.context.lifecycle.closed) return false;
      if (open.length > 0) {
        const usage = this.context.stores.usage;
        const thread = { backend, threadId };
        persistedBoundary ??= (usage.readLatestThreadCompactionAt
          ? Promise.resolve(usage.readLatestThreadCompactionAt(thread))
          : Promise.resolve(usage.listThreadCompactions?.(thread)).then((compactions) => compactions?.at(-1)?.observedAt))
          .then((observedAt) => observedAt ?? -Infinity);
        const compactedAt = Math.max(await persistedBoundary, this.tokenMiserLiveCompactionBoundaries.get(scopeKey) ?? -Infinity);
        const objectIds: string[] = [];
        for (const entry of open) {
          const entryBackend = (entry.backend ?? entry.captureBackend ?? "codex") as AppServerBackendKind;
          if (entryBackend !== backend) continue;
          if (compactedAt > entry.createdAt) objectIds.push(entry.objectId);
          else this.rememberActiveTokenMiserReplayEntry({
            objectId: entry.objectId,
            threadId: entry.threadId,
            createdAt: entry.createdAt,
            backend: entryBackend,
            ...(entry.captureBackend
              ? { captureBackend: entry.captureBackend as AppServerBackendKind }
              : {}),
            replayTrackingVersion: 2,
          });
        }
        if (objectIds.length > 0) {
          const restored = await store.restoreReplayTracking({
            objectIds, stoppedAt: compactedAt, threadId,
          });
          for (const entry of restored) this.rememberActiveTokenMiserReplayEntry(entry);
        }
      }
      await yieldToEventLoop();
    }
    // An import can land between pages. A later request must revisit the
    // thread if an imported gate could have landed behind this page cursor.
    return preparedAtStart === this.tokenMiserStoragePrepared;
  }

  rememberActiveTokenMiserReplayEntry(
    metadata: ReplayGate & Pick<TokenMiserObjectMetadata, "replayTrackingVersion" | "replayTrackingStoppedAt">,
  ): void {
    const active = this.activeTokenMiserReplayEntries.get(metadata.threadId);
    if (
      metadata.replayTrackingVersion !== 2
      || metadata.replayTrackingStoppedAt !== undefined
    ) {
      active?.delete(metadata.objectId);
      if (active?.size === 0) {
        this.activeTokenMiserReplayEntries.delete(metadata.threadId);
      }
      return;
    }
    const entries = active ?? new Map<string, ReplayGate>();
    entries.set(metadata.objectId, metadata);
    this.activeTokenMiserReplayEntries.set(metadata.threadId, entries);
  }

  async runTokenMiserSideEffect(
    stage: string,
    run: () => Promise<void>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      backendRegistryLog.warn("Token Miser side effect failed open", {
        error: error instanceof Error ? error.message : String(error),
        stage,
      });
    }
  }

  /**
   * The model whose context a new gate is protecting.
   *
   * A native review runs on the parent thread under its own inner turn id —
   * the hook reports one id, `review/start` returned another — and produces no
   * usage line, so a gate created during one has no line to price against. The
   * review record knows the reviewer's model, and while it is active it is the
   * only thing making requests on that thread. Otherwise the newest eligible
   * usage line is the parent's current model, regardless of price availability.
   */
  async resolveTokenMiserParentModel(
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): Promise<TokenMiserDiagnosticContext | undefined> {
    if (backend === "codex") {
      for (const record of this.managedReviewService.activeReviewSubAgentRecords.values()) {
        if (
          record.mode === "native"
          && record.reviewThreadId === threadId
          && record.model
        ) {
          return {
            model: record.model,
            reasoningEffort: record.reasoningEffort,
            ...(record.serviceTier ? { serviceTier: record.serviceTier } : {}),
          };
        }
      }
    }
    if (typeof this.context.stores.usage.readLatestThreadUsageModel !== "function") {
      if (isAcpBackendId(backend)) {
        const runtime = this.context.providers.acp.getSession(backend, threadId)?.acpRuntime;
        const sessionModel = runtime?.currentModelId?.trim();
        if (sessionModel) {
          return {
            model: sessionModel,
            ...(runtime?.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
          };
        }
      } else if (backend === "claude") {
        const sessionModel = this.context.providers.claude?.liveResolvedModel?.(threadId);
        if (sessionModel) return { model: sessionModel };
      }
      return undefined;
    }
    if (!isAcpBackendId(backend)) {
      const latest = await this.context.stores.usage.readLatestThreadUsageModel({
        backend,
        threadId,
      });
      if (backend === "claude") {
        const resolved = this.context.providers.claude?.resolveKnownModel?.(latest?.model)
          ?? latest?.model
          ?? this.context.providers.claude?.liveResolvedModel?.(threadId);
        if (resolved) {
          return {
            ...(latest ?? {}),
            model: resolved,
          };
        }
      }
      return latest;
    }
    const latest = await this.context.stores.usage.readLatestThreadUsageModel({
      backend,
      threadId,
    });
    if (latest?.model) {
      return latest;
    }
    const runtime = this.context.providers.acp.getSession(backend, threadId)?.acpRuntime;
    const sessionModel = runtime?.currentModelId?.trim();
    if (sessionModel) {
      return {
        model: sessionModel,
        ...(runtime?.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
      };
    }
    return latest;
  }

  async recordTokenMiserParentModelRequest(
    event: AgentEvent,
  ): Promise<void> {
    if (!supportsTokenMiserLedgerBackend(event.backend)) {
      return;
    }
    if (isAcpBackendId(event.backend) || event.backend === "claude") {
      await this.recordAcpContextWindowParentModelRequest(event);
      return;
    }
    if (event.notification.method !== "thread/tokenUsage/updated") {
      return;
    }
    const threadId = event.notification.params.threadId;
    // Past this point every observation is logged in development, either as a
    // skip reason or as a per-gate decision, so a live run can tell "the
    // handler never ran" apart from "it ran and declined".
    const host = this.host();
    if (!host.tokenMiserStore) {
      this.logTokenMiserReplaySkip("no-store", threadId);
      return;
    }
    const requestUsage = readTaskMonitorTokenUsageRecords(
      event.notification.params.tokenUsage,
    );
    const cumulativeInputTokens = requestUsage?.totalUsage?.inputTokens;
    if (typeof cumulativeInputTokens !== "number") {
      this.logTokenMiserReplaySkip("no-cumulative-input", threadId);
      return;
    }
    await this.restoreTokenMiserReplayForThread(threadId, event.backend);
    // One request boundary per thread, decided here.
    //
    // Each gate used to compare this cumulative high-water mark against its own
    // copy, which made the answer depend on when the gate was created: an
    // out-of-order or replayed usage event can sit above an older gate's mark
    // and below a newer one's, so the same event advanced some gates and not
    // others and their replay counts drifted apart. The thread has exactly one
    // request sequence, so it gets exactly one cursor.
    const latest = requestUsage?.latestUsage;
    const latestUncachedInputTokens = latest?.inputTokens !== undefined
      ? Math.max(0, latest.inputTokens - (latest.cachedInputTokens ?? 0))
      : undefined;
    const cursorKey = [event.backend, threadId].join(":");
    const priorCursor = this.liveTokenMiserRequestCursor.get(cursorKey);
    if (priorCursor !== undefined && cumulativeInputTokens <= priorCursor) {
      // A large drop means the session restarted and its cumulative total reset,
      // not that this is a duplicate. Re-anchor instead of declining forever;
      // treating it as a duplicate is what makes a thread stop counting.
      if (cumulativeInputTokens * 2 < priorCursor) {
        this.liveTokenMiserRequestCursor.set(cursorKey, cumulativeInputTokens);
        // A Codex app-server restart can reset cumulative usage without
        // recreating this registry. Rotate only this thread's epoch so stored
        // gates accept the new lower sequence while other live threads retain
        // their own monotonic request histories.
        this.tokenMiserRequestEpochByCursor.set(cursorKey, randomUUID());
        host.tokenMiserStore.recordParentRequestUsage({
          backend: event.backend,
          threadId,
          cumulativeInputTokens,
          cachedInputTokens: latest?.cachedInputTokens,
          uncachedInputTokens: latestUncachedInputTokens,
          outputTokens: latest?.outputTokens,
          requestEpoch: this.tokenMiserRequestEpochByCursor.get(cursorKey)!,
        });
        this.logTokenMiserReplaySkip("session-reset", threadId);
        return;
      }
      this.logTokenMiserReplaySkip("no-advance", threadId);
      return;
    }
    this.liveTokenMiserRequestCursor.set(cursorKey, cumulativeInputTokens);
    // Compaction stops replay tracking, but the originals stay retrievable
    // until the next turn. Their requesting rounds still need fresh usage.
    host.tokenMiserStore.recordParentRequestUsage({
      backend: event.backend,
      threadId,
      cumulativeInputTokens,
      cachedInputTokens: latest?.cachedInputTokens,
      uncachedInputTokens: latestUncachedInputTokens,
      outputTokens: latest?.outputTokens,
      requestEpoch: this.tokenMiserRequestEpochByCursor.get(cursorKey)
        ?? this.tokenMiserRequestEpoch,
    });
    const entries = this.activeTokenMiserReplayEntries.get(threadId);
    const matching = entries
      ? [...entries.entries()].filter(([, entry]) => (entry.backend ?? entry.captureBackend ?? "codex") === event.backend)
      : [];
    if (matching.length === 0) {
      this.logTokenMiserReplaySkip("no-active-gates", threadId);
      return;
    }
    const observed = matching;
    const request = {
      cumulativeInputTokens,
      requestEpoch: this.tokenMiserRequestEpochByCursor.get(cursorKey) ?? this.tokenMiserRequestEpoch,
    };
    const pages = [];
    for (let start = 0; start < observed.length; start += TOKEN_MISER_LEDGER_BATCH_SIZE) {
      const ids = observed.slice(start, start + TOKEN_MISER_LEDGER_BATCH_SIZE).map(([id]) => id);
      pages.push(host.tokenMiserStore.recordParentModelRequests(request, ids, isDevelopment
        ? (index, before) => { observed[start + index] = [ids[index]!, before]; }
        : undefined));
    }
    const updated = (await Promise.all(pages)).flat();
    this.logTokenMiserReplayDecision({
      cumulativeInputTokens,
      observed,
      threadId,
      tokenUsage: event.notification.params.tokenUsage,
      updated,
    });
    if (!updated.some(Boolean)) {
      return;
    }
    await this.publishLiveTokenMiserReplayEntries(
      updated.filter(
        (entry): entry is TokenMiserObjectMetadata => entry !== undefined,
      ),
    );
    await this.emitThreadToolAccountingUpdated({
      backend: event.backend,
      threadId,
    });
  }

  /**
   * Backends whose `thread/tokenUsage/updated` does not carry a monotonically
   * growing session-cumulative `total` (ACP backends like Antigravity and
   * Claude Code) emit live mid-turn `thread/contextWindow/updated` (`usedTokens`)
   * as each model step grows the active context window. Use monotonic increases
   * in `usedTokens` as the thread's parent model request boundary for cached
   * payload replay accounting, and treat sharp (>50%) drops as compaction /
   * context resets that freeze older gates and rotate the epoch for new ones.
   */
  private async recordAcpContextWindowParentModelRequest(
    event: AgentEvent,
  ): Promise<void> {
    if (
      event.notification.method !== "thread/contextWindow/updated"
      || event.federationTarget?.scope === "remote"
    ) {
      return;
    }
    const { source, threadId, usedTokens } = event.notification.params;
    if (
      source
      || typeof threadId !== "string"
      || !threadId
      || typeof usedTokens !== "number"
      || !Number.isFinite(usedTokens)
      || usedTokens <= 0
    ) {
      return;
    }
    const host = this.host();
    if (!host.tokenMiserStore) {
      this.logTokenMiserReplaySkip("no-store", threadId);
      return;
    }
    await this.restoreTokenMiserReplayForThread(threadId, event.backend);
    const roundedTokens = Math.round(usedTokens);
    const cursorKey = [event.backend, threadId].join(":");
    const priorCursor = this.liveTokenMiserRequestCursor.get(cursorKey);
    if (priorCursor !== undefined && roundedTokens <= priorCursor) {
      if (roundedTokens * 2 < priorCursor) {
        await this.stopTokenMiserReplayTrackingAtBoundary({
          backend: event.backend,
          observedAt: Date.now(),
          threadId,
        });
        this.liveTokenMiserRequestCursor.set(cursorKey, roundedTokens);
        this.tokenMiserRequestEpochByCursor.set(cursorKey, randomUUID());
        this.logTokenMiserReplaySkip("acp-context-reset", threadId);
        return;
      }
      this.logTokenMiserReplaySkip("no-advance", threadId);
      return;
    }
    this.liveTokenMiserRequestCursor.set(cursorKey, roundedTokens);
    const entries = this.activeTokenMiserReplayEntries.get(threadId);
    const observed = entries
      ? [...entries.entries()].filter(([, entry]) => (entry.backend ?? entry.captureBackend ?? "codex") === event.backend)
      : [];
    if (observed.length === 0) {
      this.logTokenMiserReplaySkip("no-active-gates", threadId);
      return;
    }
    const request = {
      cumulativeInputTokens: roundedTokens,
      requestEpoch: this.tokenMiserRequestEpochByCursor.get(cursorKey) ?? this.tokenMiserRequestEpoch,
    };
    const pages = [];
    for (let start = 0; start < observed.length; start += TOKEN_MISER_LEDGER_BATCH_SIZE) {
      const ids = observed.slice(start, start + TOKEN_MISER_LEDGER_BATCH_SIZE).map(([id]) => id);
      pages.push(host.tokenMiserStore.recordParentModelRequests(request, ids, isDevelopment
        ? (index, before) => { observed[start + index] = [ids[index]!, before]; }
        : undefined));
    }
    const updated = (await Promise.all(pages)).flat();
    if (!updated.some(Boolean)) {
      return;
    }
    await this.publishLiveTokenMiserReplayEntries(
      updated.filter(
        (entry): entry is TokenMiserObjectMetadata => entry !== undefined,
      ),
    );
    await this.emitThreadToolAccountingUpdated({
      backend: event.backend,
      threadId,
    });
  }

  private logTokenMiserReplaySkip(reason: string, threadId: string): void {
    if (!isDevelopment) {
      return;
    }
    logDebug("tokenMiser:replay", { decision: `skip:${reason}`, threadId });
  }

  // Dev-only diagnostic for the Token Miser replay heuristic: one line per
  // active gate per observed `thread/tokenUsage/updated`, recording the
  // warm-up state machine's decision beside what the thread-level observed
  // context-replay fold made of the same event. The two derive request
  // boundaries independently — the gate from its own per-object cumulative
  // high-water mark, the fold from the per-thread cursor — so logging them
  // together is what lets a live run prove or disprove the two-observation
  // assumption instead of inspecting end-state metadata that cannot show
  // ordering. Runs after `recordLiveThreadUsage`, so the fold has already
  // folded this event: an unadvanced cursor means the fold rejected it.
  // Gated on isDevelopment, so packaged builds do no parsing work here.
  private logTokenMiserReplayDecision(params: {
    cumulativeInputTokens: number;
    observed: readonly (readonly [string, ReplayGate])[];
    threadId: string;
    tokenUsage: unknown;
    updated: readonly (TokenMiserObjectMetadata | undefined)[];
  }): void {
    if (!isDevelopment) {
      return;
    }
    const last = readTaskMonitorTokenUsageRecords(params.tokenUsage)?.latestUsage;
    const cursor = this.liveThreadReplayInputCursor.get(
      ["codex", params.threadId].join(":"),
    );
    const turnPrefix = ["codex", params.threadId, ""].join(":");
    const fold = [...this.liveThreadReplayObservations.entries()]
      .filter(([key]) => key.startsWith(turnPrefix))
      .reduce(
        (totals, [, tally]) => ({
          cold: totals.cold + tally.coldReplayCount,
          hot: totals.hot + tally.hotReplayCount,
        }),
        { cold: 0, hot: 0 },
      );
    params.observed.forEach(([objectId, before], index) => {
      const after = params.updated[index];
      const decision = !after
        ? "no-advance"
        : (after.cachedReplayCount ?? 0) > (before.cachedReplayCount ?? 0)
          ? "counted"
          : "warmup-skipped";
      logDebug("tokenMiser:replay", {
        cachedReplayCount: after?.cachedReplayCount ?? before.cachedReplayCount ?? 0,
        cumulativeInput: params.cumulativeInputTokens,
        decision,
        // The fold's per-thread high-water mark after this same event. Equal to
        // `cumulativeInput` means both mechanisms accepted this as a new
        // request; a lower value means only the gate did.
        foldCursorInput: cursor?.cumulativeInputTokens,
        foldColdCount: fold.cold,
        foldHotCount: fold.hot,
        lastCached: last?.cachedInputTokens,
        lastInput: last?.inputTokens,
        objectId,
        observationIndex: after?.parentRequestsObservedAfterGate
          ?? before.parentRequestsObservedAfterGate
          ?? 0,
        priorCumulativeInput: before.lastParentCumulativeInputTokens,
        threadId: params.threadId,
      });
    });
  }

  /**
   * Persist one observed compaction.
   *
   * Compaction bounds how long a preserved payload can still be replayed, and
   * it used to be live-only: a compaction seen while the app was closed stopped
   * nothing, and historical accounting had no boundary at all. The marker is
   * keyed on the backend's own item id when it reports one, so a re-emitted
   * notification — or a `ContextCompaction` item plus `thread/compacted` for
   * the same item — does not become a second compaction.
   */
  private async recordThreadCompaction(event: AgentEvent): Promise<number | undefined> {
    const boundary = readThreadCompactionBoundary(event);
    if (!boundary) {
      return undefined;
    }
    const threadId = boundary.threadId;
    const itemId = boundary.itemId;
    const observedAt = Date.now();
    const turnId = boundary.turnId
      ?? this.findActiveTurnIdForThread(event.backend, threadId);
    const threadKey = [event.backend, threadId].join(":");
    const cumulativeInputTokens = this.liveThreadReplayInputCursor.get(
      threadKey,
    )?.cumulativeInputTokens;
    const reportedBoundary = this.reportedCompactionRequestBoundaries.get(
      threadKey,
    );
    const isRecentBoundary =
      reportedBoundary !== undefined
      && observedAt - reportedBoundary.observedAt
        <= COMPACTION_NOTIFICATION_DEDUP_WINDOW_MS
      && reportedBoundary.cumulativeInputTokens === cumulativeInputTokens
      && (
        reportedBoundary.turnId === undefined
        || turnId === undefined
        || reportedBoundary.turnId === turnId
      );
    const isSameItem =
      itemId !== undefined
      && itemId === reportedBoundary?.itemId;
    const isDuplicateReportedBoundary =
      isRecentBoundary
      && (
        isSameItem
        || (reportedBoundary.itemId === undefined) !== (itemId === undefined)
      );
    if (isDuplicateReportedBoundary) {
      this.reportedCompactionRequestBoundaries.set(threadKey, {
        cumulativeInputTokens,
        itemId: reportedBoundary.itemId ?? itemId,
        observedAt,
        turnId: reportedBoundary.turnId ?? turnId,
      });
      return undefined;
    }
    const compactionId = buildThreadCompactionIdentity({
      backend: event.backend,
      cumulativeInputTokens,
      itemId,
      threadId,
      turnId,
    });
    try {
      const recorded = await this.context.stores.usage.recordThreadCompaction?.({
        compaction: {
          backend: event.backend,
          compactionId,
          observedAt,
          threadId,
          updatedAt: observedAt,
          ...(itemId ? { itemId } : {}),
          ...(turnId ? { turnId } : {}),
        },
      }) ?? true;
      if (recorded) {
        this.reportedCompactionRequestBoundaries.set(threadKey, {
          cumulativeInputTokens,
          itemId,
          observedAt,
          turnId,
        });
      }
      return recorded ? observedAt : undefined;
    } catch (error) {
      backendRegistryLog.warn("compaction marker write failed", {
        backend: event.backend,
        error: error instanceof Error ? error.message : String(error),
        threadId,
      });
      // The notification is still authoritative even when durable accounting
      // is unavailable. Stop the pre-compaction replay window conservatively.
      return observedAt;
    }
  }

  /**
   * Persist the usage-only safety boundary unless a reported compaction is
   * already waiting for this same post-boundary request.
   *
   * Match the reported marker's in-memory request cursor, not the database's
   * attribution state. An old marker can remain unattributed when its next
   * request was small or cache-served; treating every such row as current made
   * it suppress a later genuinely unreported compaction.
   */
  private async handleInferredThreadCompaction(params: {
    backend: AppServerBackendKind;
    contextDrop: ObservedContextWindowDrop;
    threadId: string;
    turnId?: string;
  }): Promise<void> {
    const threadKey = [params.backend, params.threadId].join(":");
    const reportedBoundary = this.reportedCompactionRequestBoundaries.get(
      threadKey,
    );
    if (
      reportedBoundary?.cumulativeInputTokens
      === params.contextDrop.previousCumulativeInputTokens
    ) {
      this.reportedCompactionRequestBoundaries.delete(threadKey);
      return;
    }
    if (
      reportedBoundary?.cumulativeInputTokens !== undefined
      && reportedBoundary.cumulativeInputTokens
        < params.contextDrop.previousCumulativeInputTokens
    ) {
      this.reportedCompactionRequestBoundaries.delete(threadKey);
    }
    const observedAt = Date.now();
    try {
      const recorded = await this.context.stores.usage.recordThreadCompaction?.({
        compaction: {
          backend: params.backend,
          compactionId: buildThreadCompactionIdentity({
            backend: params.backend,
            cumulativeInputTokens: params.contextDrop.cumulativeInputTokens,
            threadId: params.threadId,
            turnId: params.turnId,
          }),
          observedAt,
          threadId: params.threadId,
          updatedAt: observedAt,
          ...(params.turnId ? { turnId: params.turnId } : {}),
        },
      }) ?? true;
      if (!recorded) {
        return;
      }
      backendRegistryLog.warn("compaction inferred from context-window drop", {
        backend: params.backend,
        currentContextTokens: params.contextDrop.currentContextTokens,
        previousContextTokens: params.contextDrop.previousContextTokens,
        threadId: params.threadId,
        turnId: params.turnId,
      });
      await this.stopTokenMiserReplayTrackingAtBoundary({
        backend: params.backend,
        observedAt,
        threadId: params.threadId,
      });
    } catch (error) {
      backendRegistryLog.warn("inferred compaction marker write failed", {
        backend: params.backend,
        error: error instanceof Error ? error.message : String(error),
        threadId: params.threadId,
      });
      // The observed context drop is still authoritative enough to end replay
      // accounting even when durable marker storage is unavailable.
      await this.stopTokenMiserReplayTrackingAtBoundary({
        backend: params.backend,
        observedAt,
        threadId: params.threadId,
      });
    }
  }

  // The compaction notification carries no turn id, so recover it from the
  // active-turn set: compaction happens inside a turn, and attributing the
  // marker to that turn is what lets the pricing view group it under the work
  // that caused it.
  private findActiveTurnIdForThread(
    backend: AppServerBackendKind,
    threadId: string,
  ): string | undefined {
    const prefix = `${backend}:${threadId}:`;
    for (const key of this.context.turnState.registeredTurnKeys()) {
      if (key.startsWith(prefix)) {
        return key.slice(prefix.length);
      }
    }
    return undefined;
  }

  private resumedCodexTurnIdForThread(
    backend: AppServerBackendKind,
    threadId: string,
  ): string | undefined {
    if (backend !== "codex") {
      return undefined;
    }
    const threadKey = [backend, threadId].join(":");
    if (this.recentlyCompletedThreadUsageTurns.has(threadKey)) {
      return undefined;
    }
    const entry = this.liveCodexThreadCumulativeUsage.get(threadKey);
    const candidate = entry?.turnId;
    if (
      !entry
      || entry.observationSequence <= 0
      || !candidate
      || candidate.startsWith("pending:")
      || this.liveCodexThreadUsageCeilings.has(
        [backend, threadId, candidate, "live-token-usage"].join(":"),
      )
      || this.persistedCodexTurnCumulativeHighWater.get(
        [backend, threadId, candidate, "live-token-usage"].join(":"),
      )?.completed === true
      || this.managedReviewService.findReviewSubAgentForUsage?.({
        backend,
        threadId,
        turnId: candidate,
      }) !== undefined
    ) {
      return undefined;
    }
    return candidate;
  }

  private async stopTokenMiserReplayTrackingAtCompaction(
    event: AgentEvent,
    observedAt: number,
  ): Promise<void> {
    const boundary = readThreadCompactionBoundary(event);
    if (!boundary) {
      return;
    }
    await this.stopTokenMiserReplayTrackingAtBoundary({
      backend: event.backend,
      observedAt,
      threadId: boundary.threadId,
    });
  }

  private async stopTokenMiserReplayTrackingAtBoundary(params: {
    backend: AppServerBackendKind;
    observedAt: number;
    threadId: string;
  }): Promise<void> {
    if (!supportsTokenMiserLedgerBackend(params.backend) || !this.host().tokenMiserStore) {
      return;
    }
    const scopeKey = params.backend === "codex"
      ? params.threadId
      : `${params.backend}:${params.threadId}`;
    if (isAcpBackendId(params.backend) || params.backend === "claude") {
      // Context-window replay backends track active context fill rather than a
      // session-cumulative counter. Compaction shrinks the active window, so
      // clear the cursor and rotate the epoch so post-compaction gates advance
      // even when the compacted context stays below the pre-compaction peak
      // (and never trip the >50% drop reset against a new post-compaction gate).
      const cursorKey = [params.backend, params.threadId].join(":");
      this.liveTokenMiserRequestCursor.delete(cursorKey);
      this.tokenMiserRequestEpochByCursor.set(cursorKey, randomUUID());
    }
    const needsRestore = !this.restoredTokenMiserReplayThreads.has(scopeKey);
    // Retain the observed boundary while legacy gates may still be imported.
    // The marker write can fail even after the SQLite gates were restored.
    if (needsRestore || !this.tokenMiserStoragePrepared) {
      const previous = this.tokenMiserLiveCompactionBoundaries.get(scopeKey) ?? -Infinity;
      this.tokenMiserLiveCompactionBoundaries.set(scopeKey, Math.max(previous, params.observedAt));
    }
    const entries = this.activeTokenMiserReplayEntries.get(params.threadId) ?? [];
    const matchingObjectIds = [...entries]
      .filter(([, entry]) => (
        (entry.backend ?? entry.captureBackend ?? "codex") === params.backend
        && entry.createdAt <= params.observedAt
      ))
      .map(([objectId]) => objectId);
    const tokenMiserStore = this.host().tokenMiserStore!;
    const stopped = matchingObjectIds.length === 0
      ? []
      : typeof tokenMiserStore.stopReplayTrackingBatch === "function"
        ? await tokenMiserStore.stopReplayTrackingBatch({
            objectIds: matchingObjectIds,
            stoppedAt: params.observedAt,
          })
        : await Promise.all(
            matchingObjectIds.map((objectId) =>
              tokenMiserStore.stopReplayTracking({ objectId, stoppedAt: params.observedAt }),
            ),
          );
    // A restore already in flight will see this boundary on its next
    // continuation. A cold thread can apply it without pricing its history.
    if (needsRestore && !this.tokenMiserReplayRestorations.has(scopeKey)) {
      await this.runTokenMiserSideEffect("restoreReplayAtCompaction", () =>
        this.restoreTokenMiserReplayForThread(params.threadId, params.backend));
    }
    if (stopped.some(Boolean)) {
      await this.emitThreadToolAccountingUpdated({ backend: params.backend, threadId: params.threadId });
    }
  }

  async handleThreadCompactionReplayBoundary(
    event: AgentEvent,
  ): Promise<void> {
    const boundary = readThreadCompactionBoundary(event);
    if (boundary) {
      let hasPendingThreadUsage = false;
      for (const pending of this.pendingLiveThreadUsageLines.values()) {
        if (
          pending.backend === event.backend
          && pending.line.threadId === boundary.threadId
        ) {
          hasPendingThreadUsage = true;
          break;
        }
      }
      if (hasPendingThreadUsage) {
        await this.flushLiveThreadUsageLines({
          filterThread: {
            backend: event.backend,
            threadId: boundary.threadId,
          },
        });
      }
    }
    const observedAt = await this.recordThreadCompaction(event);
    if (observedAt !== undefined) {
      await this.stopTokenMiserReplayTrackingAtCompaction(event, observedAt);
    }
  }

  /**
   * Thread-level dollar accounting for the gate.
   *
   * Built from `resolveTokenMiserGateAccounting`, the same per-gate
   * computation behind the Pricing rail cards, so the Explorer's total and the
   * rail's rows are the same arithmetic rather than two implementations that
   * can drift. It skips the cards' display text: a total needs only numbers.
   *
   * Gates whose dollars are not resolvable yet — the helper's usage line has
   * not landed, or the parent turn has no known model or rate — contribute to
   * `gateCount` but not to any total. Reporting a partial sum as the whole is
   * how a savings figure quietly becomes wrong.
   */
  private async buildTokenMiserThreadSavings(params: {
    backend: AppServerBackendKind;
    entries: readonly TokenMiserObjectMetadata[];
    replays: TokenMiserCachedReplayIndex;
    threadId: string;
  }): Promise<ThreadTokenMiserSavings | null | undefined> {
    if (!this.host().tokenMiserStore) {
      return undefined;
    }
    const entries = params.entries;
    if (!entries.some((entry) => !entry.captureBackend)) {
      return undefined;
    }
    const pricing = typeof this.context.stores.usage.readThreadPricing === "function"
      ? await this.context.stores.usage.readThreadPricing({
          backend: params.backend,
          threadId: params.threadId,
        })
      : { lines: [], summaries: [] };
    // Persisted lines precede live ones, so a persisted price wins.
    const indexes: TokenMiserLedgerIndexes = {
      pricing: indexTokenMiserPricingLines([
        ...pricing.lines,
        ...(this.liveTokenMiserUsageLines.get(
          this.liveTokenMiserScopeKey(params.threadId, params.backend),
        )?.values() ?? []),
      ]),
      replays: params.replays,
    };

    let passThroughCount = 0;
    let policyPassThroughCount = 0;
    let helperDecisionCount = 0;
    let pricedGateCount = 0;
    let gateCount = 0;
    let withoutGateCostMicros = 0;
    let gateCostMicros = 0;
    let revealedCostMicros = 0;
    let savingsMicros = 0;
    let directlyObservedReplayCount = 0;
    let reconstructedReplayCount = 0;
    let gateModel: string | undefined;
    let parentModel: string | undefined;

    for (const entry of entries) {
      if (entry.captureBackend) {
        const parentLine = indexes.pricing.parentUsageLine(entry.threadId, entry.turnId);
        const cost = priceBoundedCommandDelivery(entry, parentLine);
        if (!cost) return null;
        withoutGateCostMicros += cost.baseline;
        revealedCostMicros += cost.delivered;
        savingsMicros += cost.baseline - cost.delivered;
        continue;
      }
      gateCount += 1;
      if (entry.helperUsage) {
        helperDecisionCount += 1;
      }
      if (entry.disposition === "passed_through") {
        passThroughCount += 1;
        if (!entry.helperUsage) {
          policyPassThroughCount += 1;
        }
      }
      const { tokenMiserAccounting: accounting } =
        resolveTokenMiserGateAccounting({
          entry,
          helperUsage: () =>
            entry.helperUsage?.tokenUsage
              ? buildTaskMonitorUsageTotals({
                  model: entry.helperUsage.model,
                  serviceTier: entry.helperUsage.serviceTier,
                  tokenUsage: entry.helperUsage.tokenUsage,
                })
              : undefined,
          indexes,
        });
      if (!accounting) {
        continue;
      }
      // Counted after the guard, with the dollars. Counting replays for a gate
      // whose dollars were skipped made the confidence chip report replays the
      // savings figure does not include. The accounting carries the observed
      // count for v2 gates and the reconstructed count for older ones.
      if (entry.replayTrackingVersion === 2) {
        directlyObservedReplayCount += accounting.cachedReplayCount ?? 0;
      } else {
        reconstructedReplayCount += accounting.cachedReplayCount ?? 0;
      }
      pricedGateCount += 1;
      withoutGateCostMicros +=
        accounting.baselineParentCostMicros
        + (accounting.cachedBaselineCostMicros ?? 0);
      gateCostMicros += accounting.gateCostMicros;
      revealedCostMicros +=
        accounting.revealedParentCostMicros
        + (accounting.cachedRevealedCostMicros ?? 0);
      savingsMicros += accounting.savingsMicros;
      gateModel ??= accounting.gateModel;
      parentModel ??= accounting.originalModel;
    }

    // Both kinds of helper work are billed once per inference, even if the
    // parent never reads its answer.
    for (const line of pricing.lines) {
      if (isTokenMiserAuxiliaryHelper(line.sourceItemId)) {
        if (line.priceStatus !== "priced") return null;
        const cost = line.totalCostMicros;
        gateCostMicros += cost;
        savingsMicros -= cost;
      }
    }
    // No priced gate means no equation. Preserve the token-only fallback
    // rather than rendering an incomplete dollar estimate as measured fact.
    if (pricedGateCount === 0) {
      return undefined;
    }
    return {
      currency: "USD",
      directlyObservedReplayCount,
      gateCostMicros,
      gateCount,
      passThroughCount,
      policyPassThroughCount,
      helperPassThroughCount: passThroughCount - policyPassThroughCount,
      helperDecisionCount,
      ...(gateModel ? { gateModel } : {}),
      ...(parentModel ? { parentModel } : {}),
      pricedGateCount,
      reconstructedReplayCount,
      revealedCostMicros,
      savingsMicros,
      withoutGateCostMicros,
    };
  }

  /**
   * The rail card for one gate. Callers pricing several gates against one
   * ledger share one set of indexes rather than rescanning it per gate.
   */
  private buildTokenMiserLedgerArtifact(params: {
    entry: TokenMiserObjectMetadata;
    indexes: TokenMiserLedgerIndexes;
    accounting?: ReturnType<typeof resolveTokenMiserGateAccounting>;
  }): {
    gateUsageLine?: ThreadUsageLineRecord;
    subAgent: ThreadSubAgentSummary;
  } {
    const { entry } = params;
    const monitorId = tokenMiserMonitorId(entry);
    const usage = entry.helperUsage?.tokenUsage
      ? buildTaskMonitorUsageSnapshot({
          model: entry.helperUsage.model,
          serviceTier: entry.helperUsage.serviceTier,
          tokenUsage: entry.helperUsage.tokenUsage,
        })
      : undefined;
    const { gateUsageLine, tokenMiserAccounting } =
      params.accounting ?? resolveTokenMiserGateAccounting({
        entry,
        helperUsage: () => usage,
        indexes: params.indexes,
      });
    const policyPassThrough =
      entry.disposition === "passed_through"
      && !entry.helperUsage;
    return {
      ...(gateUsageLine ? { gateUsageLine } : {}),
      subAgent: {
        monitorId,
        task: policyPassThrough
          ? `Pass through ${entry.toolName} output by policy`
          : entry.disposition === "passed_through"
            ? `Evaluate ${entry.toolName} output`
          : `Gate ${entry.toolName} output`,
        // Gates are terminal at creation. Only unfinished work needs process
        // and registry IDs for orphan recovery on the next startup.
        status: "success",
        createdAt: entry.createdAt,
        updatedAt: entry.createdAt,
        backend: tokenMiserMetadataBackend(entry),
        agentName: "Token Miser",
        ...(entry.helperUsage?.model
          ? { preferredModel: entry.helperUsage.model }
          : {}),
        ...(entry.helperUsage?.reasoningEffort
          ? { preferredReasoningEffort: entry.helperUsage.reasoningEffort }
          : {}),
        ...(entry.helperUsage?.helperThreadId
          ? { monitorThreadId: entry.helperUsage.helperThreadId }
          : {}),
        parentTurnId: entry.turnId,
        ...(entry.helperUsage?.helperTurnId
          ? { monitorTurnId: entry.helperUsage.helperTurnId }
          : {}),
        lastMessage: policyPassThrough
          ? `Passed ${formatTaskMonitorNumber(entry.originalCharacters)} characters `
            + `from ${entry.toolName} through unchanged by deterministic policy.`
          : entry.disposition === "passed_through"
            ? `Passed ${formatTaskMonitorNumber(entry.originalCharacters)} characters `
              + `from ${entry.toolName} through unchanged after evaluation.`
          : `Compressed ${formatTaskMonitorNumber(entry.originalCharacters)} characters `
            + `from ${entry.toolName} before they entered the parent context.`,
        outcome: "success",
        completedAt: entry.createdAt,
        completionSource: {
          type: "pwragent_fallback",
          reason: entry.disposition === "passed_through"
            ? "system_token_miser_pass_through"
            : "system_token_miser_gate",
          recoveryAttempted: false,
          terminalStatus: "completed",
        },
        ...(usage ? { monitorUsage: usage } : {}),
        ...(tokenMiserAccounting ? { tokenMiserAccounting } : {}),
      },
    };
  }

  /**
   * Queues one live gate publish behind every earlier one and returns its
   * promise. A failed publish rejects its own promise but does not hold up
   * the next: the chain keeps only its settlement.
   */
  publishLiveTokenMiserLedgerEntryInOrder(
    entry: TokenMiserObjectMetadata,
  ): Promise<void> {
    const tracked = this.pendingTokenMiserInterceptions.has(entry.objectId);
    const publish = this.tokenMiserLivePublishChain.then(() =>
      this.publishLiveTokenMiserLedgerEntry(entry, tracked),
    );
    this.tokenMiserLivePublishChain = publish.catch(() => undefined);
    return publish;
  }

  private async publishLiveTokenMiserLedgerEntry(
    entry: TokenMiserObjectMetadata,
    tracked: boolean,
  ): Promise<void> {
    if (this.context.lifecycle.closed) {
      return;
    }
    const entryBackend = tokenMiserMetadataBackend(entry);
    const usageStore = this.context.stores.usage;
    const monitorId = tokenMiserMonitorId(entry);
    const storedLines = usageStore.readTokenMiserGatePricingLines
      ? await usageStore.readTokenMiserGatePricingLines({ backend: entryBackend, threadId: entry.threadId, sourceItemIds: [monitorId], turnIds: [entry.turnId] })
      : (await usageStore.readThreadPricing?.({ backend: entryBackend, threadId: entry.threadId }))?.lines ?? [];
    // Invocations only reconstruct replays for gates that predate observed
    // replay tracking. A v2 gate never reads them, so skip the full read.
    const toolAccounting =
      entry.replayTrackingVersion !== 2
      && typeof this.context.stores.toolAccounting.readThreadToolAccounting === "function"
        ? await this.context.stores.toolAccounting.readThreadToolAccounting({
            backend: entryBackend,
            includeAllInvocations: true,
            threadId: entry.threadId,
          })
        : undefined;
    // A terminal save can retire this gate during either read or while
    // the publish is queued. Never put a settled card back in the live rail.
    const retired = () => tracked && !this.pendingTokenMiserInterceptions.has(entry.objectId);
    if (retired()) return;
    const pending = this.pendingPricingByScope.get(JSON.stringify([entryBackend, entry.threadId]));
    // Keep stored ordering on replacement, then append only the two rows
    // that can price this gate. Other buffered helpers are unrelated.
    const linesById = new Map(storedLines.map((line) =>
      [line.usageLineId, pending?.get(line.usageLineId) ?? line] as const,
    ));
    for (const line of [pending?.forSource(monitorId), pending?.forParent(entry.threadId, entry.turnId)]) {
      if (line) linesById.set(line.usageLineId, line);
    }
    const scopeKey = this.liveTokenMiserScopeKey(entry.threadId, entryBackend);
    const live = this.liveTokenMiserUsageLines.get(scopeKey);
    for (const id of linesById.keys()) {
      const replacement = live?.get(id);
      if (replacement) linesById.set(id, replacement);
    }
    const gate = live?.forSource(monitorId);
    if (gate) linesById.set(gate.usageLineId, gate);
    const artifact = this.buildTokenMiserLedgerArtifact({
      entry,
      indexes: {
        pricing: indexTokenMiserPricingLines(linesById.values()),
        replays: indexTokenMiserCachedReplays(toolAccounting?.invocations ?? []),
      },
    });
    if (
      artifact.gateUsageLine
      && !storedLines.some((line) =>
        line.usageLineId === artifact.gateUsageLine?.usageLineId
      )
      && !this.pendingLiveThreadUsageLines.has(
        artifact.gateUsageLine.usageLineId,
      )
    ) {
      if (typeof this.context.stores.usage.upsertThreadUsageLines === "function") {
        const helper = {
          backend: entryBackend,
          line: artifact.gateUsageLine,
          observationSequence: ++this.liveThreadUsageObservationSequence,
        };
        // The terminal save owns this write until it either commits or
        // returns the original observation to the normal retry buffer.
        if (this.savingTokenMiserGates?.has(entry.objectId)) {
          this.savingTokenMiserGates.set(entry.objectId, helper);
        } else {
          this.bufferLiveThreadUsageLine(helper);
        }
      } else if (
        !this.savingTokenMiserGates?.has(entry.objectId)
        && typeof this.context.stores.usage.upsertThreadUsageLine === "function"
      ) {
        await this.context.stores.usage.upsertThreadUsageLine({
          line: artifact.gateUsageLine,
        });
        if (retired()) return;
        logUnpricedThreadUsageLine(artifact.gateUsageLine);
      }
    }
    const liveSubAgents = this.liveTokenMiserSubAgents.get(scopeKey)
      ?? new LivePricingMap<ThreadSubAgentSummary>();
    liveSubAgents.set(artifact.subAgent.monitorId, artifact.subAgent);
    this.liveTokenMiserSubAgents.set(scopeKey, liveSubAgents);
    if (artifact.gateUsageLine) {
      const liveUsageLines = this.liveTokenMiserUsageLines.get(scopeKey)
        ?? new LiveGatePricingLines();
      liveUsageLines.set(
        artifact.gateUsageLine.usageLineId,
        artifact.gateUsageLine,
      );
      this.liveTokenMiserUsageLines.set(scopeKey, liveUsageLines);
    }
    // An invalidation, like every other card change: each listener refetches
    // the page it shows, and the event is stripped to its thread id before
    // the renderer or a peer sees it, so a card array here would be read in
    // full and then dropped.
    await this.context.emit({
      backend: entryBackend,
      notification: {
        method: "thread/subAgents/updated",
        params: {
          navigationChanged: false,
          threadId: entry.threadId,
        },
      },
    });
    await this.emitThreadPricingUpdated({
      backend: entryBackend,
      threadId: entry.threadId,
    });
  }

  /**
   * Refresh every live gate card once after a parent request advances replay
   * accounting. The store updates N objects for one request boundary; doing a
   * full pricing read and renderer publish from each metadata callback would
   * turn that into N reads and 2N notifications. Active v2 entries already
   * carry their parent model and helper usage, so rebuild them together from
   * the in-memory usage lines and emit one sub-agent snapshot.
   */
  private async publishLiveTokenMiserReplayEntries(
    entries: readonly TokenMiserObjectMetadata[],
  ): Promise<void> {
    const first = entries[0];
    if (this.context.lifecycle.closed || !first) {
      return;
    }
    const threadId = first.threadId;
    const entryBackend = tokenMiserMetadataBackend(first);
    const scopeKey = this.liveTokenMiserScopeKey(threadId, entryBackend);
    const liveSubAgents = this.liveTokenMiserSubAgents.get(scopeKey)
      ?? new LivePricingMap<ThreadSubAgentSummary>();
    const liveUsageLines = this.liveTokenMiserUsageLines.get(scopeKey)
      ?? new LiveGatePricingLines();
    const indexes: TokenMiserLedgerIndexes = {
      pricing: liveUsageLines instanceof LivePricingLines ? {
        gateUsageLine: (id) => liveUsageLines.forSource(id),
        parentUsageLine: (thread, turn) => liveUsageLines.forParent(thread, turn),
        appendGateUsageLine: () => {},
      } : indexTokenMiserPricingLines((liveUsageLines as ReadonlyMap<string, ThreadUsageLineRecord>).values()),
      replays: indexTokenMiserCachedReplays([]),
    };
    for (const entry of entries) {
      if (entry.threadId !== threadId || tokenMiserMetadataBackend(entry) !== entryBackend) {
        continue;
      }
      const artifact = this.buildTokenMiserLedgerArtifact({ entry, indexes });
      liveSubAgents.set(artifact.subAgent.monitorId, artifact.subAgent);
      if (artifact.gateUsageLine) {
        liveUsageLines.set(
          artifact.gateUsageLine.usageLineId,
          artifact.gateUsageLine,
        );
        indexes.pricing.appendGateUsageLine(artifact.gateUsageLine);
      }
    }
    this.liveTokenMiserSubAgents.set(scopeKey, liveSubAgents);
    this.liveTokenMiserUsageLines.set(scopeKey, liveUsageLines);
    await this.context.emit({
      backend: entryBackend,
      notification: {
        method: "thread/subAgents/updated",
        params: {
          navigationChanged: false,
          threadId,
        },
      },
    });
  }

  private clearLiveTokenMiserLedgerEntries(
    threadId: string,
    entries: readonly TokenMiserObjectMetadata[],
    backend: AppServerBackendKind = "codex",
  ): boolean {
    if (entries.length === 0) return false;
    const scopeKey = this.liveTokenMiserScopeKey(threadId, backend);
    const liveSubAgents = this.liveTokenMiserSubAgents.get(scopeKey);
    const liveUsageLines = this.liveTokenMiserUsageLines.get(scopeKey);
    const monitorIds = new Set(entries.map(tokenMiserMonitorId));
    let changed = false;
    for (const monitorId of monitorIds) {
      changed = liveSubAgents?.delete(monitorId) === true || changed;
    }
    for (const [usageLineId, line] of liveUsageLines ?? []) {
      const sourceItemId = line.sourceItemId;
      if (sourceItemId && monitorIds.has(sourceItemId)) {
        liveUsageLines?.delete(usageLineId);
        changed = true;
      }
    }
    if (liveSubAgents?.size === 0) {
      this.liveTokenMiserSubAgents.delete(scopeKey);
    }
    if (liveUsageLines?.size === 0) {
      this.liveTokenMiserUsageLines.delete(scopeKey);
    }
    return changed;
  }

  async flushPendingTokenMiserLedger(params: {
    backend?: AppServerBackendKind;
    publishPricing?: boolean;
    threadId: string;
  }): Promise<boolean> {
    const metadata = Array.from(this.pendingTokenMiserInterceptions.values())
      .filter((entry) =>
        entry.threadId === params.threadId
        && (params.backend === undefined || tokenMiserMetadataBackend(entry) === params.backend),
      );
    const changed = await this.persistTokenMiserLedgerEntries(metadata, {
      publishPricing: params.publishPricing,
    });
    return changed.some((item) =>
      item.threadId === params.threadId
      && (params.backend === undefined || item.backend === params.backend),
    );
  }

  /**
   * Persist gate cards and their usage lines. Returns the threads whose
   * pricing changed. With `publishPricing: false` the caller publishes it,
   * which lets a turn end send one pricing update for all of its writes.
   */
  private persistTokenMiserLedgerEntries(
    metadata: readonly TokenMiserObjectMetadata[],
    options: TokenMiserLedgerWriteOptions = {},
  ): Promise<Array<{ backend: AppServerBackendKind; threadId: string }>> {
    // Pacing lets later flushes arrive before an earlier batch writes. Keep
    // their database writes in call order, independently of the live publish
    // chain. A failed batch rejects its caller without blocking the next one.
    const persisted = this.tokenMiserLedgerPersistenceChain.then(async () => {
      if (options.historical || !metadata.length) return this.writeTokenMiserLedgerEntries(metadata, options);
      this.savingTokenMiserGates = new Map(metadata.map((entry) => [entry.objectId, undefined]));
      try {
        return await this.writeTokenMiserLedgerEntries(metadata, options);
      } catch (error) {
        for (const helper of this.savingTokenMiserGates.values()) {
          if (helper) this.requeueFailedLiveThreadUsageLine(helper);
        }
        throw error;
      } finally {
        this.savingTokenMiserGates = undefined;
      }
    });
    this.tokenMiserLedgerPersistenceChain = persisted.then(() => undefined, () => undefined);
    return persisted;
  }

  private async writeTokenMiserLedgerEntries(
    metadata: readonly TokenMiserObjectMetadata[],
    options: TokenMiserLedgerWriteOptions,
  ): Promise<Array<{ backend: AppServerBackendKind; threadId: string }>> {
    const byThread = new Map<string, { backend: AppServerBackendKind; threadId: string; entries: TokenMiserObjectMetadata[] }>();
    for (const entry of metadata) {
      if (entry.captureBackend) continue;
      if (options.historical && this.pendingTokenMiserInterceptions.has(entry.objectId)) continue;
      if (options.chargesOnly && !entry.helperUsage?.tokenUsage) continue;
      const backend = tokenMiserMetadataBackend(entry);
      const key = JSON.stringify([backend, entry.threadId]);
      const group = byThread.get(key) ?? { backend, threadId: entry.threadId, entries: [] };
      group.entries.push(entry);
      byThread.set(key, group);
    }
    if (byThread.size === 0) {
      return [];
    }
    // Finalized helper usage joins the same one-second bulk-write window as
    // parent usage. Drain that window before terminal reconciliation so the
    // stable helper line is found instead of inserted a second time.
    // A historical read can arrive mid-turn. Leave that window alone and
    // let the live owner settle its own gates at the terminal boundary.
    if (!options.historical) await this.flushLiveThreadUsageLines();

    const pricingChanged: Array<{ backend: AppServerBackendKind; threadId: string }> = [];
    for (const { backend, threadId, entries } of byThread.values()) {
      const usage = this.context.stores.usage;
      const fallbackPricing = !usage.readTokenMiserGatePricingLines
        ? (await usage.readThreadPricing?.({ backend, threadId }))?.lines
        : undefined;
      const toolAccounting = this.context.stores.toolAccounting;
      const fallbackReplays = !options.chargesOnly && !toolAccounting.readTokenMiserLegacyReplayCounts
        && entries.some((entry) => entry.replayTrackingVersion !== 2)
        ? indexTokenMiserCachedReplays((await toolAccounting.readThreadToolAccounting?.({
            backend, includeAllInvocations: true, threadId,
          }))?.invocations ?? [])
        : undefined;
      const subAgents: ThreadSubAgentSummary[] = [];
      const expectedGateMetadata = options.historical
        ? new Map<string, { objectId: string; payload: string }>()
        : undefined;
      const usageLines: ThreadUsageLineRecord[] = [];

      for (let offset = 0; offset < entries.length; offset += TOKEN_MISER_LEDGER_BATCH_SIZE) {
        if (offset > 0) await yieldToEventLoop();
        const batch = entries.slice(offset, offset + TOKEN_MISER_LEDGER_BATCH_SIZE);
        const monitorIds = batch.map(tokenMiserMonitorId);
        const pricingLines = fallbackPricing ?? await usage.readTokenMiserGatePricingLines?.({
          backend, threadId, sourceItemIds: monitorIds,
          turnIds: options.chargesOnly ? [] : [...new Set(batch.map((entry) => entry.turnId))],
        }) ?? [];
        const legacyGates = options.chargesOnly ? [] : batch.filter((entry) => entry.replayTrackingVersion !== 2);
        const counts = legacyGates.length > 0
          ? await toolAccounting.readTokenMiserLegacyReplayCounts?.({ backend, threadId, gates: legacyGates })
          : undefined;
        const indexes: TokenMiserLedgerIndexes = {
          pricing: indexTokenMiserPricingLines(pricingLines),
          replays: fallbackReplays ?? {
            countAfterInvocation: ({ turnId, toolUseId }) => counts?.get(turnId)?.get(toolUseId) ?? 0,
          },
        };
        // A gate's stored line names the gate as its source item, so this
        // batch's read finds any line it could otherwise insert twice.
        const knownUsageLineIds = new Set(pricingLines.map((line) => line.usageLineId));
        // Read the authoritative cards on every flush, including a repeated
        // one. A previous in-memory artifact cannot stand in for the database
        // after a peer write, deletion, or rolled-back transaction.
        const existingSubAgents = new Map((
          (options.chargesOnly ? [] : await this.context.stores.subAgents.getThreadSubAgents({
            backend, threadId, monitorIds,
          }))
        ).map((card) => [card.monitorId, card]));
        for (const entry of batch) {
          if (options.historical && this.pendingTokenMiserInterceptions.has(entry.objectId)) continue;
          const accounting = resolveTokenMiserGateAccounting({
            entry, indexes,
            helperUsage: () => entry.helperUsage?.tokenUsage
              ? buildTaskMonitorUsageTotals({
                  model: entry.helperUsage.model,
                  serviceTier: entry.helperUsage.serviceTier,
                  tokenUsage: entry.helperUsage.tokenUsage,
                })
              : undefined,
          });
          const existingSubAgent = existingSubAgents.get(tokenMiserMonitorId(entry));
          // Compare the same stable projection before building display text.
          // Leave older cards with owner IDs alone unless their accounting
          // or the rail's parent-turn nesting actually changes.
          if (
            !options.chargesOnly && (!existingSubAgent
            || tokenMiserSubAgentProjectionChanged(
              existingSubAgent,
              { parentTurnId: entry.turnId, tokenMiserAccounting: accounting.tokenMiserAccounting },
            ))
          ) {
            const { subAgent } = this.buildTokenMiserLedgerArtifact({ entry, indexes, accounting });
            subAgents.push(subAgent);
            expectedGateMetadata?.set(subAgent.monitorId, { objectId: entry.objectId, payload: JSON.stringify(entry) });
          }
          if (
            accounting.gateUsageLine
            && !knownUsageLineIds.has(accounting.gateUsageLine.usageLineId)
          ) {
            logUnpricedThreadUsageLine(accounting.gateUsageLine);
            usageLines.push(accounting.gateUsageLine);
          }
        }
      }

      if (subAgents.length > 0) {
        if (typeof this.context.stores.subAgents.upsertThreadSubAgents === "function") {
          const changedGates = await this.context.stores.subAgents.upsertThreadSubAgents({
            backend,
            threadId,
            subAgents,
            ...(expectedGateMetadata ? { expectedGateMetadata } : {}),
          });
          for (const id of changedGates ?? []) options.staleGateCards?.add(id);
        } else {
          for (const subAgent of subAgents) {
            await this.context.stores.subAgents.upsertThreadSubAgent({
              backend,
              threadId,
              subAgent,
            });
          }
        }
      }
      if (usageLines.length > 0) {
        if (typeof this.context.stores.usage.upsertThreadUsageLines === "function") {
          await this.context.stores.usage.upsertThreadUsageLines({ lines: usageLines });
        } else {
          for (const line of usageLines) {
            await this.context.stores.usage.upsertThreadUsageLine!({ line });
          }
        }
      }
      // A paced bulk flush can overlap a newer metadata callback. Retire
      // only the version we persisted; its replacement stays live and pending
      // until a later flush records it.
      const settledEntries = options.historical ? [] : entries.filter((entry) => {
        // The charge is durable even if a notification or later thread fails.
        this.savingTokenMiserGates?.delete(entry.objectId);
        const pending = this.pendingTokenMiserInterceptions.get(entry.objectId);
        return pending === undefined || pending === entry;
      });
      const clearedLive = this.clearLiveTokenMiserLedgerEntries(
        threadId,
        settledEntries,
        backend,
      );
      for (const entry of settledEntries) {
        this.pendingTokenMiserInterceptions.delete(entry.objectId);
      }
      if (subAgents.length > 0 || clearedLive) {
        await this.context.emit({
          backend,
          notification: {
            method: "thread/subAgents/updated",
            params: {
              navigationChanged: false,
              threadId,
            },
          },
        });
      }
      if (usageLines.length > 0 || clearedLive) {
        pricingChanged.push({ backend, threadId });
        if (options.publishPricing !== false) {
          await this.emitThreadPricingUpdated({
            backend,
            threadId,
          });
        }
      }
    }
    return pricingChanged;
  }

  trackRecentThreadUsageTurn(event: AgentEvent): void {
    const compactionBoundary = readThreadCompactionBoundary(event);
    if (compactionBoundary) {
      // Arm the compaction reset flag synchronously before any async usage
      // flush or observer yield so an immediately following post-compaction
      // `thread/tokenUsage/updated` event cannot race ahead of it.
      const activeTurnId =
        compactionBoundary.turnId
        ?? this.findActiveTurnIdForThread(event.backend, compactionBoundary.threadId)
        ?? this.resumedCodexTurnIdForThread(event.backend, compactionBoundary.threadId);
      if (activeTurnId && !activeTurnId.startsWith("pending:")) {
        this.liveThreadUsageCompactionResetPending.add(
          [event.backend, compactionBoundary.threadId, activeTurnId, "live-token-usage"].join(":"),
        );
      }
    }
    if (event.notification.method === "turn/started") {
      const threadId = event.notification.params.threadId;
      const turnId = readOptionalString(event.notification.params, ["turnId"])
        ?? readOptionalString(readRecord(event.notification.params.turn) ?? {}, ["id"]);
      if (turnId) {
        const accountKey = JSON.stringify([event.backend, threadId, turnId]);
        if (!this.usageTurnAccounts.has(accountKey)) {
          this.usageTurnAccounts.set(accountKey, this.host().captureUsageAccount(event.backend, threadId));
          if (this.usageTurnAccounts.size > 1_000) {
            this.usageTurnAccounts.delete(this.usageTurnAccounts.keys().next().value!);
          }
        }
        const startedTurn = readRecord(event.notification.params.turn);
        const startedAt = normalizeNotificationTimestamp(
          startedTurn?.startedAt ?? startedTurn?.started_at,
        );
        if (typeof startedAt === "number") {
          this.usageTurnStartTimes.set(accountKey, startedAt);
          if (this.usageTurnStartTimes.size > 1_000) {
            this.usageTurnStartTimes.delete(this.usageTurnStartTimes.keys().next().value!);
          }
        }
      }
      const key = [event.backend, threadId].join(":");
      const completedTurn = this.recentlyCompletedThreadUsageTurns.get(key);
      if (completedTurn) {
        const completedTurnUsageKey = [
          event.backend,
          threadId,
          completedTurn.turnId,
          "live-token-usage",
        ].join(":");
        this.liveThreadUsageAggregates.delete(completedTurnUsageKey);
        this.liveThreadUsageCarriedUsage.delete(completedTurnUsageKey);
        this.liveThreadUsageCompactionResetPending.delete(completedTurnUsageKey);
        this.liveThreadUsagePreResetRanges.delete(completedTurnUsageKey);
        this.liveThreadRequestUsage.delete(completedTurnUsageKey);
      }
      this.recentlyCompletedThreadUsageTurns.delete(key);
      return;
    }
    if (
      event.notification.method !== "turn/completed"
      && event.notification.method !== "turn/failed"
      && event.notification.method !== "turn/cancelled"
    ) {
      return;
    }
    const turnId = turnIdFromTerminalNotification(event.notification);
    if (!turnId) {
      return;
    }
    this.liveThreadUsageCompactionResetPending.delete(
      [event.backend, event.notification.params.threadId, turnId, "live-token-usage"].join(":"),
    );
    const turn = readRecord(event.notification.params.turn);
    const completedAt = completedAtFromTerminalNotification(event.notification);
    const startedAt = normalizeNotificationTimestamp(
      turn?.startedAt ?? turn?.started_at,
    );
    const key = [event.backend, event.notification.params.threadId].join(":");
    const acpPromptSettling = event.notification.method === "turn/cancelled"
      && event.notification.params.acpPromptSettling === true;
    const previous = this.recentlyCompletedThreadUsageTurns.get(key);
    // The operator stop and provider result can arrive in either order.
    if (acpPromptSettling && previous?.turnId === turnId && !previous.acpPromptSettling) return;
    this.recentlyCompletedThreadUsageTurns.set(
      key,
      {
        turnId,
        ...(acpPromptSettling ? { acpPromptSettling: true } : {}),
        ...(typeof completedAt === "number" ? { completedAt } : {}),
        ...(typeof startedAt === "number" ? { startedAt } : {}),
      },
    );
  }
}
