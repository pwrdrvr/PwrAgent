import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { ScriptService } from "../scripts/script-service";
import { automationScriptBinding } from "@pwragent/shared/contracts/automations";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  AutomationDetail,
  AutomationIdRequest,
  AutomationInboundMessageTriggerDefinition,
  AutomationLoadIssue,
  AutomationMutationResponse,
  AutomationReplaySource,
  AutomationReplayUnsupportedReason,
  AutomationRunOwner,
  AutomationRunSummary,
  AutomationRunStatus,
  AutomationRunUsage,
  AutomationRunTranscriptEvent,
  AutomationSchedulingStatus,
  AutomationTriggerDefinition,
  CreateAutomationRequest,
  GetAutomationRunArtifactRequest,
  GetAutomationRunArtifactResponse,
  ListAutomationRunsRequest,
  ListAutomationRunsResponse,
  ListAutomationReplayCandidatesRequest,
  ListAutomationReplayCandidatesResponse,
  ListAutomationsRequest,
  ListAutomationsResponse,
  ReplayAutomationInboundRequest,
  RunAutomationNowResponse,
  UpdateAutomationRequest,
} from "@pwragent/shared/contracts/automations";
import type {
  AutomationInspectionFailure,
  AutomationInspectionErrorCode,
  AutomationInspectionResponse,
} from "@pwragent/shared/contracts/automation-tools";
import type {
  InboundPreviewMessage,
  MessagingChannelKind,
  MessagingSenderSuggestion,
  SearchMessagingSendersRequest,
  SearchMessagingSendersResponse,
} from "@pwragent/shared/contracts/messaging";
import type {
  MessagingDirectoryActor,
  MessagingInboundEvent,
} from "@pwragent/messaging-interface";
import {
  AUTOMATION_DAILY_RUN_LIMIT_WINDOW_MS,
  automationSuppressesBindingBroadcast,
  validateAutomationScheduleDefinition,
} from "@pwragent/shared/contracts/automations";
import { finalTurnOutputText } from "@pwragent/shared/turn-output";
import type { DesktopBackendRegistry } from "../app-server/backend-registry.js";
import { getDesktopBackendRegistry } from "../app-server/backend-registry.js";
import { getMainLogger } from "../log.js";
import { resolveRuntimeAutomationsOverride } from "../runtime-flags.js";
import { getAutomationStorage } from "../storage/desktop-automation-storage.js";
import {
  getExistingRuntimeLeaseManager,
  type RuntimeLeaseHolder,
  type RuntimeLeaseManager,
} from "../runtime-lease-manager.js";
import { RuntimeLeaseRetry } from "../runtime-lease-retry.js";
import { AutomationInspectionBus } from "./automation-inspection-bus.js";
import {
  readAutomationRunOwnerLiveness,
  type AutomationRunOwnerLiveness,
} from "./automation-run-owner.js";
import {
  buildPendingDeliveryActionResults,
  executeAutomationOutputActions,
} from "./automation-action-executor.js";
import { computeNextAutomationRunAt } from "./automation-schedule.js";
import { ShellAutomationGateRunner } from "./automation-gate-runner.js";
import { parseAutomationOutputDecision } from "./automation-output-decision.js";
import { HeadlessAutomationRunner } from "./automation-runner.js";
import { AutomationScheduler, type AutomationSchedulerOptions, type WorkflowSchedules } from "./automation-scheduler.js";
import type { AutomationRecord, AutomationStorage, StartupReconciliationResult } from "@pwragent/owner-core/automation-storage";
import {
  anyAutomationInboundMatch,
  buildAutomationReplayCandidates,
  buildReplayRunSourceMetadata,
  matchAutomationInboundEvent,
  resolveInboundTriggerForMessage,
} from "./automation-trigger-matcher.js";
import { mergeTranscriptEvents } from "./transcript-merge.js";

const automationServiceLog = getMainLogger("pwragent:automations");

/**
 * How long past-run sender actors stay cached. `searchSenders` runs per
 * debounced keystroke, so re-reading run rows per character is wasted work for
 * a set that only changes when a run completes.
 */
const RUN_ACTOR_CACHE_TTL_MS = 30_000;
/** Runs scanned for distinct actors. Bounds the read on a long-lived automation. */
const RUN_ACTOR_SCAN_LIMIT = 200;

/**
 * How long a changed usage snapshot may sit in memory before its sqlite
 * write. One second matches the registry's live token-usage flush window:
 * pricing stays responsive while a streaming turn's repeated updates share
 * one payload rewrite instead of taking one commit each.
 */
const RUN_USAGE_FLUSH_INTERVAL_MS = 1_000;

/** Recent messages the Replay picker offers for a single-source automation. */
const REPLAY_CANDIDATE_LIMIT = 15;
/**
 * Floor on each source's share of that page. Without one, an automation
 * watching many conversations would ask each for one or two messages, which
 * is too few to find the one worth replaying.
 */
const REPLAY_CANDIDATE_MIN_PER_SOURCE = 5;

/**
 * History to request per source: the single-source page split evenly across
 * the sources, rounded up and never below the per-source floor. One source
 * keeps today's page of 15; two get 8 each; three or more get 5 each.
 */
export function replayCandidateLimitPerSource(sourceCount: number): number {
  if (sourceCount <= 1) return REPLAY_CANDIDATE_LIMIT;
  return Math.max(
    REPLAY_CANDIDATE_MIN_PER_SOURCE,
    Math.ceil(REPLAY_CANDIDATE_LIMIT / sourceCount),
  );
}

/**
 * Why one source cannot be replayed, or undefined when its history can be
 * read. The provider first: where it has no history reader, no scope would
 * replay either, and blaming the scope would imply a channel trigger could.
 * Only a provider that reads history is refused by the scope — a Slack DM,
 * not a Telegram one.
 */
function replayUnsupportedReason(
  trigger: AutomationInboundMessageTriggerDefinition,
  supportsHistory: (provider: MessagingChannelKind) => boolean,
): AutomationReplayUnsupportedReason | undefined {
  // History is read through the original route's adapter. A named
  // connection's conversation must not be read through another bot.
  if (trigger.conversation.connectionId !== undefined) return "provider";
  if (!supportsHistory(trigger.conversation.channel)) return "provider";
  if (trigger.conversation.recipientUserId) return "contact_dm";
  if (trigger.conversation.parentId) return "scoped_thread";
  return undefined;
}

/** Three heartbeats: time for a live owner to rewrite an aged-out marker. */
const RUN_OWNER_RECHECK_DELAY_MS = 30_000;

let service: DesktopAutomationService | null = null;
let storeOverride: AutomationStorage | null = null;

export function getDesktopAutomationStore(): AutomationStorage {
  return storeOverride ?? getAutomationStorage();
}

export function setDesktopAutomationStoreForTests(store: AutomationStorage | null): void {
  storeOverride = store;
}

export function initializeDesktopAutomationService(
  registry = getDesktopBackendRegistry(),
): DesktopAutomationService {
  if (!service) {
    const runtimeOverride = resolveRuntimeAutomationsOverride();
    service = new DesktopAutomationService({
      registry,
      scripts: new ScriptService(registry),
      runtime: {
        disabled: runtimeOverride.disabled,
        disabledReason: runtimeOverride.reason,
      },
      store: getDesktopAutomationStore(),
    });
  }
  return service;
}

export function prepareDesktopAutomationShutdown(): void {
  service?.prepareForShutdown();
}

export function disposeDesktopAutomationService(): void {
  service?.dispose();
  service = null;
}

export class DesktopAutomationService {
  private readonly scheduler: AutomationScheduler;
  private workflows?: WorkflowSchedules;

  // Completion events belong to their local owner, independent of the
  // background scheduling lease. Runtime disable and shutdown still apply.
  workflowEventsEnabled(): boolean {
    return !this.shuttingDown && !this.options.runtime?.disabled;
  }

  onWorkflowMessage(event: import("@pwragent/shared/workflow-setup").WorkflowInbound, permitted: () => boolean) {
    if (this.workflowEventsEnabled()) return this.workflows?.inbound?.(event, permitted);
  }

  setWorkflowSchedules(workflows?: WorkflowSchedules) {
    if (this.shuttingDown) return;
    this.workflows = workflows;
    if (workflows) this.startSchedulerIfEnabled();
  }
  private readonly inspectionBus: AutomationInspectionBus;
  private unsubscribeRegistryEvents?: () => void;
  private shuttingDown = false;
  private unsubscribeRestartGate?: () => void;
  /** Held while a quiet restart's continuations go first. */
  private releaseRestartGateHold?: () => Promise<void>;
  private readonly runActorCache = new Map<
    string,
    { actors: MessagingDirectoryActor[]; readAt: number }
  >();
  private readonly automationsChangedListeners = new Set<() => void>();
  /**
   * Latest usage snapshot per run, waiting for one sqlite write. Pricing
   * events carry cumulative totals, so repeated observations for a run
   * replace each other in memory and only the newest needs to be durable —
   * the same shape as the registry's live token-usage batching (PR #1417),
   * at automation scale. Best-effort, not banking: a crash inside the flush
   * window loses at most the last in-flight snapshot of a cost estimate.
   */
  private readonly pendingRunUsage = new Map<string, {
    usage: AutomationRunUsage;
    lateAutomationId?: string;
  }>();
  private runOwnerRecheckTimer: NodeJS.Timeout | undefined;
  private readonly unconfirmedStartupOwnerIds = new Set<string>();
  /** Runs already handed to a report pass in this process. */
  private readonly reportingInterruptedRunIds = new Set<string>();
  /**
   * The `automation/run/updated` events this process published for runs a
   * restart interrupted. They are published from `start()`, before messaging
   * channels connect, so each channel replays them once when it starts.
   */
  private readonly interruptedRunUpdates = new Map<string, AgentEvent>();
  private pendingRunUsageTimer: NodeJS.Timeout | undefined;
  /**
   * Only the instance holding the profile `background` lease evaluates
   * schedules, reconciles startup runs and resumes queued runs, so one
   * trigger window produces at most one run however many instances share
   * the profile. Inbound-message runs already come from one instance: only
   * the messaging lease holder receives them.
   */
  private schedulingLeaseHeld = false;
  private readonly schedulingLeaseRetry = new RuntimeLeaseRetry();
  /** Dead owners' runs are ended once per launch, not per lease retry. */
  private startupRunsReconciled = false;
  /** Set while another instance runs automations, or the lease could not be read. */
  private schedulingElsewhere: { holder?: RuntimeLeaseHolder } | undefined;
  private readonly schedulingStatusListeners = new Set<(status: AutomationSchedulingStatus) => void>();
  private readonly pendingRunTranscriptEvents = new Map<
    string,
    Map<string, AutomationRunTranscriptEvent>
  >();

  constructor(
    private readonly options: {
      registry: DesktopBackendRegistry;
      scripts?: ScriptService;
      runtime?: {
        disabled?: boolean;
        disabledReason?: string;
      };
      /** Defaults to this profile's runtime markers and process table. */
      runOwnerLiveness?: (owner: AutomationRunOwner) => AutomationRunOwnerLiveness;
      /** How long an unconfirmed owner has to refresh its marker. */
      runOwnerRecheckDelayMs?: number;
      /** Defaults to the process owner's lease manager, when one exists. */
      leaseManager?: RuntimeLeaseManager;
      now?: () => number;
      /** Test seams for the scheduler's timers and runner. */
      scheduler?: Pick<AutomationSchedulerOptions, "setTimer" | "clearTimer" | "runner">;
      store: AutomationStorage;
    },
  ) {
    this.scheduler = new AutomationScheduler({
      workflows: () => this.workflows,
      store: options.store,
      scripts: options.scripts,
      onScriptComplete: (automation, run, result) => this.publishAutomationRunUpdate({
        backend: automation.backend,
        threadId: automation.threadId,
        runId: run.id,
        status: run.status === "failed" ? "failed" : "terminal",
        script: { automation, quiet: result?.status === "no_op" },
        finalText: result?.status === "succeeded" && result.result != null
          ? typeof result.result === "string" ? result.result : JSON.stringify(result.result)
          : undefined,
      }),
      runner: options.scheduler?.runner ?? new HeadlessAutomationRunner(options.registry),
      gateRunner: new ShellAutomationGateRunner(),
      now: options.now,
      setTimer: options.scheduler?.setTimer,
      clearTimer: options.scheduler?.clearTimer,
      admitResumedRun: () => options.registry.tryAdmitAutomationProvider?.() ?? true,
      releaseDeadOwnerRuns: () => freedLanes(
        this.releaseDeadOwnerRuns({ reschedule: false }).interruptedRuns,
      ),
      onDailyLimitReached: (params) => this.reportDailyLimitPause(params),
      onRunTimedOut: (run) => this.reportTimedOutRun(run),
    });
    this.inspectionBus = new AutomationInspectionBus(options.store, {
      readRunArtifact: (runId) => this.readRunArtifactSnapshot(runId),
    });
  }

  start(): void {
    if (this.shuttingDown) return;
    if (this.options.scripts) {
      this.options.registry.scriptHandler = this.options.scripts.handle;
      void this.options.scripts.startServices?.().catch(() => {
        automationServiceLog.warn("Local script API listener unavailable");
      });
    }
    this.options.registry.setAutomationInspectionHandler?.(async (request) => {
      const agent = await this.options.registry.getThreadAgentMetadata({
        backend: request.context.backend,
        threadId: request.context.threadId,
      });
      if (!agent) {
        const response = automationInspectionFailure(
          request.operation,
          "forbidden",
          "Automation inspection is only available to Agent threads.",
        );
        automationServiceLog.info("automation inspection request denied", {
          backend: request.context.backend,
          errorCode: "forbidden",
          ok: response.ok,
          operation: request.operation,
          threadId: request.context.threadId,
        });
        return response;
      }
      const response = this.inspectionBus.inspect(request);
      const payload = response.ok ? response.data : response.error;
      automationServiceLog.info("automation inspection request handled", {
        backend: request.context.backend,
        errorCode: response.ok ? undefined : response.error.code,
        ok: response.ok,
        operation: request.operation,
        resultBytes: JSON.stringify(payload).length,
        threadId: request.context.threadId,
      });
      return response;
    });
    if (this.options.runtime?.disabled) {
      automationServiceLog.info("automation scheduler disabled for this app instance", {
        reason: this.options.runtime.disabledReason,
      });
      return;
    }
    if (!this.unsubscribeRegistryEvents) {
      this.unsubscribeRegistryEvents = this.options.registry.onEvent((event) =>
        this.handleRegistryEvent(event),
      );
    }
    // Before the scheduler starts, so a restored restart holds it at once.
    if (!this.unsubscribeRestartGate) {
      this.syncRestartGateHold(this.options.registry.isRestartGateClosed?.() ?? false);
      this.unsubscribeRestartGate = this.options.registry.onRestartGateChanged?.(
        (closed) => this.syncRestartGateHold(closed),
      );
    }
    this.startSchedulingIfLeaseAcquired();
  }

  private startSchedulingIfLeaseAcquired(): void {
    const generation = this.schedulingLeaseRetry.cancel();
    if (!this.schedulingLeaseHeld) {
      const leaseManager = this.schedulingLeaseManager();
      if (leaseManager) {
        let acquired = false;
        try {
          const result = leaseManager.acquire("background");
          acquired = result.acquired;
          if (!result.acquired) {
            automationServiceLog.info("automation scheduling is active in another PwrAgent instance for this profile", {
              holderInstanceId: result.holder.instanceId,
              holderProcessId: result.holder.processId,
            });
            this.setSchedulingElsewhere({ holder: result.holder });
          }
        } catch (error) {
          // A busy database must not stop the owner from starting.
          automationServiceLog.warn("automation scheduling lease acquisition failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          // Not scheduling here: show automations paused until a retry settles it.
          this.setSchedulingElsewhere({ holder: this.schedulingElsewhere?.holder });
        }
        if (!acquired) {
          this.schedulingLeaseRetry.schedule(leaseManager, "background", generation, async () => {
            this.startSchedulingIfLeaseAcquired();
          });
          // Any instance may end a dead owner's runs; only the holder
          // reschedules missed windows, which its own timer then runs.
          if (!this.startupRunsReconciled) this.reconcileStartupRuns({ reschedule: false });
          return;
        }
        automationServiceLog.info("automation scheduling lease acquired", {
          instanceId: leaseManager.id,
        });
      }
      this.schedulingLeaseHeld = true;
      this.setSchedulingElsewhere(undefined);
    }
    this.reconcileStartupRuns({ reschedule: true });
    this.scheduler.start();
  }

  getSchedulingStatus(): AutomationSchedulingStatus {
    if (this.options.runtime?.disabled) {
      return { state: "disabled", reason: this.options.runtime.disabledReason };
    }
    if (!this.schedulingElsewhere) return { state: "active" };
    return this.schedulingElsewhere.holder
      ? { state: "elsewhere", holder: this.schedulingElsewhere.holder }
      : { state: "elsewhere" };
  }

  onSchedulingStatusChanged(listener: (status: AutomationSchedulingStatus) => void): () => void {
    this.schedulingStatusListeners.add(listener);
    return () => this.schedulingStatusListeners.delete(listener);
  }

  private setSchedulingElsewhere(elsewhere: { holder?: RuntimeLeaseHolder } | undefined): void {
    const before = JSON.stringify(this.getSchedulingStatus());
    this.schedulingElsewhere = elsewhere;
    const status = this.getSchedulingStatus();
    if (JSON.stringify(status) === before) return;
    for (const listener of this.schedulingStatusListeners) listener(status);
  }

  /** Without a process owner (unit tests), this instance schedules alone. */
  private schedulingLeaseManager(): RuntimeLeaseManager | null {
    return this.options.leaseManager ?? getExistingRuntimeLeaseManager();
  }

  private syncRestartGateHold(closed: boolean): void {
    if (closed) {
      this.releaseRestartGateHold ??= this.scheduler.quiesceDispatch();
      return;
    }
    const release = this.releaseRestartGateHold;
    this.releaseRestartGateHold = undefined;
    if (!release) return;
    void Promise.resolve()
      .then(() => release())
      .catch((error: unknown) => {
        automationServiceLog.warn("automation dispatch resume after restart failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /** Stop dispatch while the registry still owes us its last pricing events. */
  prepareForShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.scheduler.stop();
    this.schedulingLeaseRetry.cancel();
    this.unsubscribeRestartGate?.();
    this.unsubscribeRestartGate = undefined;
    this.releaseRestartGateHold = undefined;
    if (this.runOwnerRecheckTimer) {
      clearTimeout(this.runOwnerRecheckTimer);
      this.runOwnerRecheckTimer = undefined;
    }
    this.unconfirmedStartupOwnerIds.clear();
  }

  dispose(): void {
    this.prepareForShutdown();
    if (this.schedulingLeaseHeld) {
      this.schedulingLeaseHeld = false;
      this.schedulingLeaseManager()?.release("background");
    }
    this.unsubscribeRegistryEvents?.();
    this.unsubscribeRegistryEvents = undefined;
    if (this.pendingRunUsageTimer) {
      clearTimeout(this.pendingRunUsageTimer);
      this.pendingRunUsageTimer = undefined;
    }
    this.flushPendingRunTranscriptEvents();
    this.flushPendingRunUsage();
    this.options.scripts?.stopServices?.();
    if (this.options.scripts) this.options.registry.scriptHandler = undefined;
    this.options.registry.setAutomationInspectionHandler?.(null);
  }

  quiesceDispatch(): () => Promise<void> {
    return this.scheduler.quiesceDispatch();
  }

  /**
   * Automations the store couldn't load this process lifetime (corrupt payload,
   * or a schedule/trigger shape this build predates). Surfaced to the renderer
   * so the user sees a warning instead of silently missing automations.
   */
  /**
   * Fires after any mutation that can change which conversations inbound
   * automations watch (create/update/pause/resume/delete). The messaging
   * runtime subscribes to keep adapters' observed-conversation sets current.
   */
  onAutomationsChanged(listener: () => void): () => void {
    this.automationsChangedListeners.add(listener);
    return () => {
      this.automationsChangedListeners.delete(listener);
    };
  }

  private notifyAutomationsChanged(): void {
    for (const listener of [...this.automationsChangedListeners]) {
      try {
        listener();
      } catch {
        // A broken listener must not break the mutation that fired it.
      }
    }
  }

  getLoadIssues(): AutomationLoadIssue[] {
    return this.options.store.getAutomationLoadIssues();
  }

  list(request: ListAutomationsRequest = {}): ListAutomationsResponse {
    const automations =
      request.backend && request.threadId
        ? this.options.store.listAutomationsForThread({
            backend: request.backend,
            threadId: request.threadId,
          })
        : this.options.store.listAutomations().filter((automation) => {
            if (request.backend && automation.backend !== request.backend) return false;
            if (request.threadId && automation.threadId !== request.threadId) return false;
            return true;
          });
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const now = this.options.now?.() ?? Date.now();
    return {
      automations: automations.map((automation) =>
        toAutomationDetail(
          automation,
          this.options.store.getLatestRunForAutomation(automation.id),
          this.sumRunCostSince(automation.id, todayMs),
          this.options.store.countRunsSince({
            automationId: automation.id,
            sinceMs: now - AUTOMATION_DAILY_RUN_LIMIT_WINDOW_MS,
          }),
        ),
      ),
    };
  }

  /** Cost in the requested window from retained runs. */
  private sumRunCostSince(automationId: string, sinceMs: number): number | undefined {
    let total = 0;
    let sawCost = false;
    for (const run of this.options.store.listRunsForAutomation(automationId, 200)) {
      const at = run.completedAt ?? run.startedAt;
      if (at === undefined || at < sinceMs) continue;
      if (typeof run.usage?.totalCostMicros === "number") {
        total += run.usage.totalCostMicros;
        sawCost = true;
      }
    }
    return sawCost ? total : undefined;
  }

  /**
   * Candidate senders for the inbound filter picker, merged from every source
   * we have: actors seen in past runs of this automation, and the provider's
   * own directory.
   *
   * Ordering is deliberate — observed senders first, directory last. Someone
   * who has actually posted in the conversation is far more likely to be the
   * intended target than a name that merely exists in the workspace, and the
   * whole point of this control is that an operator should never have to go
   * hunting for a platform id.
   */
  async searchSenders(
    request: SearchMessagingSendersRequest,
    deps: {
      searchDirectory: (params: {
        provider: MessagingChannelKind;
        conversationId?: string;
        query: string;
        limit?: number;
      }) => Promise<{
        actors: MessagingDirectoryActor[];
        label?: string;
        supported: boolean;
        truncated?: boolean;
      }>;
    },
  ): Promise<SearchMessagingSendersResponse> {
    const limit = Math.max(1, Math.min(request.limit ?? 20, 50));
    const query = request.query.trim().toLowerCase();
    const matches = (actor: {
      platformUserId: string;
      displayName?: string;
      username?: string;
    }): boolean =>
      query.length === 0
      || actor.displayName?.toLowerCase().includes(query) === true
      || actor.username?.toLowerCase().includes(query) === true
      || actor.platformUserId.toLowerCase() === query;

    const suggestions: MessagingSenderSuggestion[] = [];
    const seen = new Set<string>();
    const add = (
      actor: {
        platformUserId: string;
        displayName?: string;
        username?: string;
        isBot?: boolean;
      },
      source: MessagingSenderSuggestion["source"],
    ): void => {
      if (seen.has(actor.platformUserId)) return;
      if (!matches(actor)) return;
      seen.add(actor.platformUserId);
      suggestions.push({
        platformUserId: actor.platformUserId,
        ...(actor.displayName ? { displayName: actor.displayName } : {}),
        ...(actor.username ? { username: actor.username } : {}),
        ...(actor.isBot ? { isBot: true } : {}),
        source,
      });
    };

    for (const actor of this.readRunActors(request)) {
      add(actor, "automation_runs");
    }

    // The directory is the original route's adapter. A named connection's
    // sender comes from its own past runs, never another bot's directory.
    const directory = request.connectionId === undefined
      ? await deps.searchDirectory({
        provider: request.provider,
        query: request.query,
        ...(request.conversationId ? { conversationId: request.conversationId } : {}),
        limit,
      })
      : { actors: [], supported: false };
    for (const actor of directory.actors) {
      add(actor, "directory");
    }

    return {
      suggestions: suggestions.slice(0, limit),
      directorySupported: directory.supported,
      ...(directory.label ? { directoryLabel: directory.label } : {}),
      ...(directory.truncated ? { directoryTruncated: true } : {}),
    };
  }

  /**
   * Distinct actors seen in this automation's past runs.
   *
   * Cached because `searchSenders` runs per debounced keystroke, and reading
   * plus deserializing 200 run rows on every character is a lot of work for a
   * set that changes only when a run completes. The window is short enough
   * that a run finishing mid-search shows up on the next search.
   */
  private readRunActors(
    request: SearchMessagingSendersRequest,
  ): MessagingDirectoryActor[] {
    if (!request.automationId) return [];
    const key = JSON.stringify([request.automationId, request.provider, request.connectionId ?? null]);
    const cached = this.runActorCache.get(key);
    const now = Date.now();
    if (cached && now - cached.readAt < RUN_ACTOR_CACHE_TTL_MS) {
      return cached.actors;
    }

    const byId = new Map<string, MessagingDirectoryActor>();
    for (const run of this.options.store.listRunsForAutomation(
      request.automationId,
      RUN_ACTOR_SCAN_LIMIT,
    )) {
      const actor = run.source?.actor;
      if (!actor) continue;
      if (run.source?.conversation.channel !== request.provider) continue;
      if (run.source.conversation.connectionId !== request.connectionId) continue;
      if (byId.has(actor.platformUserId)) continue;
      byId.set(actor.platformUserId, {
        platformUserId: actor.platformUserId,
        ...(actor.displayName ? { displayName: actor.displayName } : {}),
        ...(actor.username ? { username: actor.username } : {}),
        ...(actor.isBot ? { isBot: true } : {}),
      });
    }
    const actors = [...byId.values()];
    this.runActorCache.set(key, { actors, readAt: now });
    return actors;
  }

  listRuns(request: ListAutomationRunsRequest): ListAutomationRunsResponse {
    if (request.automationId) {
      return {
        runs: this.options.store.listRunsForAutomation(
          request.automationId,
          request.limit,
        ),
      };
    }
    if (request.backend && request.threadId) {
      return {
        runs: this.options.store.listRunsForThread({
          backend: request.backend,
          threadId: request.threadId,
          limit: request.limit,
        }),
      };
    }
    return { runs: [] };
  }


  async getRunArtifact(
    request: GetAutomationRunArtifactRequest,
  ): Promise<GetAutomationRunArtifactResponse> {
    const run = this.options.store.getRun(request.runId);
    const automation = run
      ? this.options.store.getAutomation(run.automationId, { includeDeleted: true })
      : undefined;
    const artifact = this.readRunArtifactSnapshot(request.runId);
    const rollout =
      run?.backendThreadId && automation
        ? await this.readAutomationRunRollout({
            automation,
            run,
          })
        : undefined;
    return {
      artifact,
      rollout,
    };
  }

  private async bindScript(
    actor: AutomationRecord | CreateAutomationRequest,
    request: CreateAutomationRequest | UpdateAutomationRequest,
  ) {
    const binding = automationScriptBinding(request, actor);
    if (binding.executionMode !== "script") return binding;
    if (!this.options.scripts) throw new Error("Script automations unavailable");
    if ("id" in actor && actor.executionMode === "script"
      && request.scriptSlug === undefined && request.scriptScope === undefined) {
      return { ...binding, scriptRevision: actor.scriptRevision };
    }
    return this.options.scripts.bind({
      backend: request.backend ?? actor.backend, threadId: request.threadId ?? actor.threadId,
    }, binding);
  }

  async create(request: CreateAutomationRequest): Promise<AutomationMutationResponse> {
    const schedule = request.schedule ?? scheduleFromTriggers(request.triggers);
    if (schedule) {
      this.assertValidSchedule(schedule);
    }
    await this.assertAgentThreadTarget({
      backend: request.backend,
      threadId: request.threadId,
    });
    const now = Date.now();
    const automation = this.options.store.createAutomation({
      backend: request.backend,
      threadId: request.threadId,
      name: request.name,
      ...await this.bindScript(request, request),
      taskPrompt: request.taskPrompt,
      gate: request.gate,
      triggers: request.triggers,
      schedule,
      backlogPolicy: request.backlogPolicy,
      executionProfile: request.executionProfile,
      priorRunLookback: request.priorRunLookback,
      outputActions: request.outputActions,
      inboundCoalesceWindowMs: request.inboundCoalesceWindowMs,
      maxRunsPerHour: request.maxRunsPerHour,
      runTimeoutMs: request.runTimeoutMs,
      dailyRunLimit: request.dailyRunLimit,
      status: request.enabled === false ? "paused" : "enabled",
      nextRunAt:
        request.nextRunAt ??
        (request.enabled === false || !schedule
          ? undefined
          : computeNextAutomationRunAt(schedule, now)),
      now,
    });
    await this.notifyThreadAutomationsUpdated(automation);
    this.startSchedulerIfEnabled();
    this.notifyAutomationsChanged();
    return { automation: toAutomationDetail(automation) };
  }

  async update(request: UpdateAutomationRequest): Promise<AutomationMutationResponse> {
    const current = this.options.store.getAutomation(request.automationId);
    if (!current) {
      throw new Error("Automation not found.");
    }
    const requestedSchedule = request.schedule ?? scheduleFromTriggers(request.triggers);
    if (requestedSchedule) {
      this.assertValidSchedule(requestedSchedule);
    }
    if ((request.backend === undefined) !== (request.threadId === undefined)) {
      throw new Error("Automation Agent reassignment requires backend and threadId.");
    }
    const reassignment =
      request.backend !== undefined && request.threadId !== undefined
        ? {
            backend: request.backend,
            threadId: request.threadId,
          }
        : undefined;
    const assignmentChanged = Boolean(
      reassignment &&
        (reassignment.backend !== current.backend ||
          reassignment.threadId !== current.threadId),
    );
    if (assignmentChanged && reassignment) {
      await this.assertAgentThreadTarget(reassignment);
    }
    const now = Date.now();
    const schedule = requestedSchedule ?? current.schedule;
    const enablingFromPaused = request.enabled === true && current.status !== "enabled";
    const disabling = request.enabled === false;
    const shouldRecomputeNextRun =
      request.nextRunAt === undefined &&
      !disabling &&
      Boolean(schedule) &&
      (enablingFromPaused ||
        ((request.schedule !== undefined || request.triggers !== undefined) &&
          current.status === "enabled"));
    const updated = this.options.store.updateAutomation(request.automationId, {
      backend: reassignment?.backend,
      threadId: reassignment?.threadId,
      name: request.name,
      ...await this.bindScript(current, request),
      taskPrompt: request.taskPrompt,
      gate: request.gate,
      triggers: request.triggers,
      schedule: request.schedule,
      backlogPolicy: request.backlogPolicy,
      executionProfile: request.executionProfile,
      priorRunLookback: request.priorRunLookback,
      outputActions: request.outputActions,
      inboundCoalesceWindowMs: request.inboundCoalesceWindowMs,
      maxRunsPerHour: request.maxRunsPerHour,
      runTimeoutMs: request.runTimeoutMs,
      dailyRunLimit: request.dailyRunLimit,
      status:
        request.enabled === undefined
          ? undefined
          : request.enabled
            ? "enabled"
            : "paused",
      nextRunAt:
        request.nextRunAt !== undefined
          ? request.nextRunAt
          : disabling
            ? null
            : shouldRecomputeNextRun
            ? computeNextAutomationRunAt(schedule!, now)
            : undefined,
      now,
    });
    if (!updated) throw new Error("Automation not found.");
    if (disabling) {
      await this.cancelPendingRunsForAutomation(
        request.automationId,
        now,
        "Automation paused before this run started.",
      );
    }
    if (assignmentChanged) {
      await this.notifyThreadAutomationsUpdated(current);
    }
    await this.notifyThreadAutomationsUpdated(updated);
    this.startSchedulerIfEnabled();
    this.notifyAutomationsChanged();
    return { automation: toAutomationDetail(updated) };
  }

  async pause(request: AutomationIdRequest): Promise<AutomationMutationResponse> {
    const now = Date.now();
    const automation = this.options.store.updateAutomation(request.automationId, {
      status: "paused",
      nextRunAt: null,
      now,
    });
    if (!automation) throw new Error("Automation not found.");
    await this.cancelPendingRunsForAutomation(
      request.automationId,
      now,
      "Automation paused before this run started.",
    );
    await this.notifyThreadAutomationsUpdated(automation);
    this.startSchedulerIfEnabled();
    this.notifyAutomationsChanged();
    return { automation: toAutomationDetail(automation) };
  }

  async resume(request: AutomationIdRequest): Promise<AutomationMutationResponse> {
    const current = this.options.store.getAutomation(request.automationId);
    if (!current) throw new Error("Automation not found.");
    const automation = this.options.store.resumeAutomation(request.automationId, {
      nextRunAt: current.schedule
        ? computeNextAutomationRunAt(current.schedule, Date.now())
        : undefined,
    });
    if (!automation) throw new Error("Automation not found.");
    await this.notifyThreadAutomationsUpdated(automation);
    this.startSchedulerIfEnabled();
    this.notifyAutomationsChanged();
    return { automation: toAutomationDetail(automation) };
  }

  async delete(request: AutomationIdRequest): Promise<AutomationMutationResponse> {
    this.cancelQueuedTurnsForAutomation(
      request.automationId,
      "Automation deleted before the run started.",
    );
    const automation = this.options.store.deleteAutomation(request.automationId);
    if (!automation) throw new Error("Automation not found.");
    await this.notifyThreadAutomationsUpdated(automation);
    this.startSchedulerIfEnabled();
    this.notifyAutomationsChanged();
    return { automation: toAutomationDetail(automation) };
  }

  /**
   * Recent messages from each of an inbound automation's trigger
   * conversations, each pre-judged against its own trigger's filter so the
   * Replay picker can offer both positive tests (replay a matching message)
   * and negative ones (see that a message would NOT have fired the
   * automation).
   *
   * Every source is fetched, so every source is represented: the page is
   * split across them ({@link replayCandidateLimitPerSource}) rather than
   * spent on whichever conversation happens to be first. Sources are fetched
   * concurrently, and a source whose fetch fails reports no messages rather
   * than failing the whole picker.
   */
  async listReplayCandidates(
    request: ListAutomationReplayCandidatesRequest,
    deps: {
      fetchRecent: (params: {
        provider: MessagingChannelKind;
        conversationId: string;
        parentId?: string;
        limit?: number;
      }) => Promise<InboundPreviewMessage[]>;
      supportsHistory: (provider: MessagingChannelKind) => boolean;
    },
  ): Promise<ListAutomationReplayCandidatesResponse> {
    const automation = this.options.store.getAutomation(request.automationId);
    if (!automation) {
      throw new Error("Automation not found.");
    }
    const triggers = automation.triggers.filter(
      (candidate): candidate is AutomationInboundMessageTriggerDefinition =>
        candidate.kind === "inbound_message",
    );
    // Refusals first, so the page is split only across sources that can
    // actually be read: a Telegram group beside one Slack channel must not
    // shrink the Slack channel's share.
    const refusals = triggers.map((trigger) =>
      replayUnsupportedReason(trigger, deps.supportsHistory),
    );
    const limit = replayCandidateLimitPerSource(
      refusals.filter((reason) => reason === undefined).length,
    );
    const sources = await Promise.all(
      triggers.map(async (trigger, index): Promise<AutomationReplaySource> => {
        const base = { triggerId: trigger.id, conversation: trigger.conversation };
        const unsupportedReason = refusals[index];
        if (unsupportedReason) {
          return { ...base, supported: false, unsupportedReason, candidates: [] };
        }
        let messages: InboundPreviewMessage[];
        try {
          messages = await deps.fetchRecent({
            provider: trigger.conversation.channel,
            conversationId: trigger.conversation.conversationId,
            limit,
          });
        } catch (error) {
          automationServiceLog.warn("replay history fetch failed", {
            automationId: automation.id,
            triggerId: trigger.id,
            provider: trigger.conversation.channel,
            error: error instanceof Error ? error.message : String(error),
          });
          messages = [];
        }
        return {
          ...base,
          supported: true,
          candidates: buildAutomationReplayCandidates(trigger, messages),
        };
      }),
    );
    const supported = sources.some((source) => source.supported);
    const reasons = new Set(sources.map((source) => source.unsupportedReason));
    const [sharedReason] = reasons;
    return {
      sources,
      supported,
      ...(!supported && reasons.size === 1 && sharedReason
        ? { unsupportedReason: sharedReason }
        : {}),
    };
  }

  async replayInbound(
    request: ReplayAutomationInboundRequest,
  ): Promise<RunAutomationNowResponse> {
    this.assertAutomationsEnabled();
    const automation = this.options.store.getAutomation(request.automationId);
    if (!automation) {
      throw new Error("Automation not found.");
    }
    if (!automation.triggers.some((candidate) => candidate.kind === "inbound_message")) {
      throw new Error("This automation has no inbound trigger to replay.");
    }
    // The candidate came from one specific source; replay it as that source's
    // trigger, not whichever inbound trigger is listed first. The listing
    // names the source, and that is taken as given: a "Replay anyway"
    // candidate can be one the trigger's conversation rule rejects (a Slack
    // DM saved as a channel), so no trigger would claim it by conversation.
    const trigger = request.triggerId
      ? automation.triggers.find(
          (candidate): candidate is AutomationInboundMessageTriggerDefinition =>
            candidate.kind === "inbound_message"
            && candidate.id === request.triggerId,
        )
      : resolveInboundTriggerForMessage(automation.triggers, request.message);
    if (!trigger) {
      throw new Error(
        request.triggerId
          ? "This automation no longer watches that conversation."
          : "This message is not from a conversation this automation watches.",
      );
    }
    // The run replies through the trigger's bot. A message stamped by a
    // different bot is another conversation, even with the same chat ID.
    if (
      request.message.connectionId !== undefined
      && request.message.connectionId !== trigger.conversation.connectionId
    ) {
      throw new Error("This message arrived through a different bot than this automation watches.");
    }
    const result = await this.scheduler.replayInboundRun({
      automation,
      source: buildReplayRunSourceMetadata({
        trigger,
        message: request.message,
      }),
    });
    const run = result?.runId
      ? this.options.store.getRun(result.runId)
      : this.options.store.listRunsForAutomation(request.automationId, 1)[0];
    if (!run) {
      throw new Error("Automation not found.");
    }
    await this.notifyThreadAutomationsUpdated(automation);
    return {
      run,
      queueStatus: result?.status ?? "failed",
      queueEntryId: result?.queueEntryId,
      turnId: result?.status === "started" ? result.turnId : undefined,
    };
  }

  async runNow(request: AutomationIdRequest): Promise<RunAutomationNowResponse> {
    this.assertAutomationsEnabled();
    const result = await this.scheduler.runNow(request.automationId);
    const run = result?.runId
      ? this.options.store.getRun(result.runId)
      : this.options.store.listRunsForAutomation(request.automationId, 1)[0];
    if (!run) {
      throw new Error("Automation not found.");
    }
    const automation = this.options.store.getAutomation(request.automationId);
    if (automation) {
      await this.notifyThreadAutomationsUpdated(automation);
    }
    return {
      run,
      queueStatus: result?.status ?? "failed",
      queueEntryId: result?.queueEntryId,
      turnId: result?.status === "started" ? result.turnId : undefined,
    };
  }

  async handleMessagingInboundEvent(event: MessagingInboundEvent): Promise<boolean> {
    const matches = matchAutomationInboundEvent({
      automations: this.enabledInboundAutomations(),
      event,
    });
    if (matches.length === 0) {
      return false;
    }
    for (const match of matches) {
      if (match.automation.status === "paused") {
        // Held at its daily run limit: the message is recorded, not run.
        const skipped = this.scheduler.recordSkipWhilePaused(match.automation, {
          trigger: "inbound_message",
          source: match.source,
        });
        if (skipped) {
          await this.publishSkippedRunUpdate(match.automation, skipped);
        }
        continue;
      }
      await this.scheduler.runFromInboundEvent({
        automation: match.automation,
        source: match.source,
      });
      await this.notifyThreadAutomationsUpdated(match.automation);
    }
    this.startSchedulerIfEnabled();
    return true;
  }

  /**
   * Pure predicate: would any enabled inbound automation's filter (conversation
   * / sender / text) match this event? Used by the messaging runtime to decide
   * whether a message the @mention response mode would otherwise drop must still
   * be delivered so the automation can run. No side effects — the actual run
   * happens in {@link handleMessagingInboundEvent}, which shares the same
   * candidate set via {@link enabledInboundAutomations} so the two cannot drift.
   */
  matchesInboundEvent(event: MessagingInboundEvent): boolean {
    return anyAutomationInboundMatch({
      automations: this.enabledInboundAutomations(),
      event,
    });
  }

  /**
   * The candidate set for inbound matching: enabled automations that carry an
   * inbound trigger, or none when automations are disabled at runtime. Kept as a
   * single source of truth so the delivery-gate predicate (matchesInboundEvent)
   * and the run path (handleMessagingInboundEvent) always agree. The per-event
   * kind guard lives in the matcher functions.
   */
  private enabledInboundAutomations(): AutomationRecord[] {
    if (this.options.runtime?.disabled) {
      return [];
    }
    // An automation the daily run limit paused still matches, so a message
    // that arrives while it is paused is recorded as skipped, not dropped.
    return [
      ...this.options.store.listEnabledInboundAutomations(),
      ...this.options.store.listDailyLimitPausedAutomations().filter((automation) =>
        automation.triggers.some((trigger) => trigger.kind === "inbound_message")),
    ];
  }

  /**
   * The daily run limit paused an automation. The skipped run's update
   * refreshes the Agent thread, whose strip above the composer shows the
   * pause with a Resume action.
   */
  private async reportDailyLimitPause(params: {
    automation: AutomationRecord;
    limit: number;
    runsInWindow: number;
    skippedRunId: string;
  }): Promise<void> {
    automationServiceLog.info("automation paused at its daily run limit", {
      automationId: params.automation.id,
      automationName: params.automation.name,
      dailyRunLimit: params.limit,
      runsInWindow: params.runsInWindow,
    });
    const skipped = this.options.store.getRun(params.skippedRunId);
    if (skipped) {
      await this.publishSkippedRunUpdate(params.automation, skipped);
    }
    this.notifyAutomationsChanged();
  }

  private async publishSkippedRunUpdate(
    automation: AutomationRecord,
    run: AutomationRunSummary,
  ): Promise<void> {
    await this.options.registry.publishLocalEvent({
      backend: automation.backend,
      notification: {
        method: "automation/run/updated",
        params: {
          threadId: automation.threadId,
          automationId: automation.id,
          automationName: automation.name,
          errorMessage: run.errorMessage,
          runId: run.id,
          status: run.status,
          suppressBindingBroadcast: automationSuppressesBindingBroadcast(automation),
        },
      },
    });
    await this.notifyThreadAutomationsUpdated(automation);
  }

  /** A timed-out run is reported as any failed run is: artifact, actions, card. */
  private async reportTimedOutRun(run: AutomationRunSummary): Promise<void> {
    const automation = this.options.store.getAutomation(run.automationId, {
      includeDeleted: true,
    });
    if (!automation) return;
    this.flushPendingRunTranscriptEvents(run.id);
    this.flushPendingRunUsage(run.id);
    await this.publishAutomationRunUpdate({
      backend: automation.backend,
      runId: run.id,
      status: "failed",
      threadId: automation.threadId,
      errorMessage: run.errorMessage,
    });
  }

  buildThreadSummaries() {
    return this.options.store.buildThreadSummaries();
  }

  /**
   * Distill the pricing pipeline's turn-scope usage lines onto their runs.
   *
   * The registry already computes tokens AND list-price cost for every
   * headless automation turn (recordLiveThreadUsage) — this just correlates
   * the line to a run by backend turn id and freezes the numbers on the run
   * payload. Lookup is any-status, not running-only: the final line can land
   * after the turn-completion event has marked the run completed, and that
   * final line is the one carrying the turn's full totals.
   */
  private captureRunUsageFromPricingEvent(event: AgentEvent): void {
    // Event shape is `{ threadId, pricing: { lines, summaries } }` — the
    // registry's emitThreadPricingUpdated nests readThreadPricing's result
    // under `pricing`, it does not spread it.
    const params = event.notification.params as
      | { threadId?: string; pricing?: { lines?: Array<Record<string, unknown>> } }
      | undefined;
    const lines = params?.pricing?.lines;
    if (!Array.isArray(lines)) return;
    const turnLines = lines.filter((line): line is Record<string, unknown> & { turnId: string } =>
      line.scope === "turn"
      && line.status !== "superseded"
      && typeof line.turnId === "string");
    // Correlate every changed turn in this flush, including late final pricing.
    if (!turnLines.length) return;
    const store = this.options.store;
    const backendTurnIds = [...new Set(turnLines.map((line) => line.turnId))];
    const runs = typeof store.findRunsByBackendTurnIds === "function"
      ? store.findRunsByBackendTurnIds({
          backend: event.backend,
          backendTurnIds,
        })
      : undefined;
    const pruned = store.findPrunedRunCostsByBackendTurnIds?.({
      backend: event.backend,
      backendTurnIds: backendTurnIds.filter((id) => !runs?.has(id)),
    });
    for (const line of turnLines) {
      const matched = runs?.get(line.turnId);
      const run = runs
        ? matched
        : store.findRunningRunByBackendTurnId({
            backend: event.backend,
            backendTurnId: line.turnId,
          })
          ?? store.findRunByBackendTurnId?.({
            backend: event.backend,
            backendTurnId: line.turnId,
          });
      const archived = run ? undefined : pruned?.get(line.turnId);
      if (line.turnUsageAttributed === false) {
        // A dedicated run owns the thread's full usage. A snapshot published
        // for another thread or from a related ledger may include other turns.
        const headlessThreadId = matched?.headlessThreadId ?? archived?.headlessThreadId;
        if (!headlessThreadId || params?.threadId !== headlessThreadId
          || line.threadId !== headlessThreadId || line.backend !== event.backend) continue;
      }
      const total = line.totalCostMicros;
      const cost = line.priceStatus !== "unpriced"
        && (line.currency === undefined || line.currency === "USD")
        && typeof total === "number" && Number.isSafeInteger(total) && total >= 0
        ? total : undefined;
      if (!run) {
        if (archived && cost !== undefined) {
          this.bufferRunUsage(
            { id: archived.runId, usage: { totalCostMicros: archived.totalCostMicros } },
            { totalCostMicros: cost },
            archived.automationId,
          );
        }
        continue;
      }
      const usage: AutomationRunUsage = {
        ...(typeof line.model === "string" ? { model: line.model } : {}),
        ...(typeof line.reasoningEffort === "string"
          ? { reasoningEffort: line.reasoningEffort }
          : {}),
        ...(typeof line.uncachedInputTokens === "number"
          ? { uncachedInputTokens: line.uncachedInputTokens }
          : {}),
        ...(typeof line.cachedInputTokens === "number"
          ? { cachedInputTokens: line.cachedInputTokens }
          : {}),
        ...(typeof line.outputTokens === "number"
          ? { outputTokens: line.outputTokens }
          : {}),
        ...(typeof line.reasoningOutputTokens === "number"
          ? { reasoningOutputTokens: line.reasoningOutputTokens }
          : {}),
        ...(typeof line.totalTokens === "number"
          ? { totalTokens: line.totalTokens }
          : {}),
        ...(cost !== undefined ? { totalCostMicros: cost } : {}),
        ...(typeof line.currency === "string" ? { currency: line.currency } : {}),
      };
      const ended = run.completedAt !== undefined;
      this.bufferRunUsage(run, usage, ended && cost !== undefined ? run.automationId : undefined);
    }
  }

  /**
   * Debounced write path for run usage. A streaming turn emits pricing
   * updates repeatedly, and each setRunUsage rewrites the whole run payload
   * row — so identical snapshots are dropped, changed ones wait out one flush
   * window, and terminal events drain their run immediately.
   */
  private bufferRunUsage(
    run: Pick<AutomationRunSummary, "id" | "usage">,
    snapshot: AutomationRunUsage,
    lateAutomationId?: string,
  ): void {
    const pending = this.pendingRunUsage.get(run.id);
    const current = pending?.usage ?? run.usage;
    // An unpriced snapshot can update token counts but supplies no replacement
    // for the last known price, including a price pending its first flush.
    const usage = snapshot.totalCostMicros === undefined && current?.totalCostMicros !== undefined
      ? { ...snapshot, totalCostMicros: current.totalCostMicros, currency: current.currency }
      : snapshot;
    if (current && automationRunUsageEquals(current, usage)) return;
    this.pendingRunUsage.set(run.id, { usage, lateAutomationId: lateAutomationId ?? pending?.lateAutomationId });
    if (this.pendingRunUsageTimer) return;
    const timer = setTimeout(() => {
      this.pendingRunUsageTimer = undefined;
      this.flushPendingRunUsage();
    }, RUN_USAGE_FLUSH_INTERVAL_MS);
    timer.unref?.();
    this.pendingRunUsageTimer = timer;
  }

  private flushPendingRunUsage(runId?: string): void {
    if (runId !== undefined) {
      const pending = this.pendingRunUsage.get(runId);
      if (pending) {
        this.options.store.setRunUsage({ runId, usage: pending.usage });
        this.pendingRunUsage.delete(runId);
      }
      return;
    }
    const changed = new Set<string>();
    for (const [id, pending] of this.pendingRunUsage) {
      this.options.store.setRunUsage({ runId: id, usage: pending.usage });
      this.pendingRunUsage.delete(id);
      if (!this.shuttingDown && pending.lateAutomationId) changed.add(pending.lateAutomationId);
    }
    // The terminal run event refreshed the list before these prices arrived.
    for (const id of changed) {
      const automation = this.options.store.getAutomation(id);
      if (!automation) continue;
      void this.notifyThreadAutomationsUpdated(automation).catch(() => {});
    }
  }

  private async handleRegistryEvent(event: AgentEvent): Promise<void> {
    if (event.notification.method === "thread/pricing/updated") {
      this.captureRunUsageFromPricingEvent(event);
      return;
    }
    if (this.shuttingDown) return;
    if (event.notification.method !== "thread/turnQueue/updated") {
      await this.captureAutomationRunTranscriptEvent(event);
      if (isTerminalTurnNotification(event.notification)) {
        await this.handleBackendTerminalTurnEvent(event);
      }
      return;
    }
    const params = event.notification.params as {
      threadId: string;
      queueEntryId: string;
      origin: "manual" | "automation" | "messaging";
      status: "queued" | "started" | "failed" | "cancelled" | "terminal";
      position?: number;
      turnId?: string;
      automationRunId?: string;
      errorMessage?: string;
      finalText?: string;
      terminalStatus?: string;
      backendThreadId?: string;
    };
    // A run its timeout ended was already reported. Its interrupted turn's
    // own end must not rewrite that report or notify bound conversations again.
    const timedOutBefore = params.automationRunId
      ? this.options.store.getRun(params.automationRunId)?.failureReason === "timed_out"
      : false;
    await this.scheduler.handleTurnQueueUpdate({
      automationRunId: params.automationRunId,
      status: params.status,
      terminalStatus: params.terminalStatus,
      backendThreadId: params.backendThreadId,
      turnId: params.turnId,
      errorMessage: params.errorMessage,
    });
    if (params.automationRunId && !timedOutBefore) {
      if (
        params.status === "failed"
        || params.status === "cancelled"
        || params.status === "terminal"
      ) {
        // The run just ended — make pending transcript and usage state durable
        // before the terminal artifact is assembled and published. A final
        // pricing line landing after this still flushes on its timer.
        this.flushPendingRunTranscriptEvents(params.automationRunId);
        this.flushPendingRunUsage(params.automationRunId);
      }
      await this.publishAutomationRunUpdate({
        backend: event.backend,
        runId: params.automationRunId,
        status: params.status,
        threadId: params.threadId,
        finalText: params.finalText,
        errorMessage: params.errorMessage,
      });
    }
  }

  private async handleBackendTerminalTurnEvent(event: AgentEvent): Promise<void> {
    if (!isTerminalTurnNotification(event.notification)) return;
    const turnId = event.notification.params.turnId ?? event.notification.params.turn.id;
    if (!turnId) return;
    const activeRun = this.options.store.findRunningRunByBackendTurnId({
      backend: event.backend,
      backendTurnId: turnId,
    });
    if (!activeRun) {
      const resolvedRun = this.options.store.findRunByBackendTurnId({
        backend: event.backend,
        backendTurnId: turnId,
      });
      if (resolvedRun && isTerminalAutomationRunStatus(resolvedRun.status)) {
        automationServiceLog.debug("terminal backend turn already resolved automation", {
          backend: event.backend,
          method: event.notification.method,
          runId: resolvedRun.id,
          runStatus: resolvedRun.status,
          threadId: event.notification.params.threadId,
          turnId,
        });
        return;
      }
      automationServiceLog.debug("terminal backend turn was not an automation", {
        backend: event.backend,
        method: event.notification.method,
        threadId: event.notification.params.threadId,
        turnId,
      });
      return;
    }

    const finalText = finalTextFromTerminalTurnNotification(event.notification);
    const errorMessage = errorMessageFromTerminalTurnNotification(event.notification);
    // Turn end is a durability boundary for buffered transcript events and the
    // debounced usage snapshot. A final pricing line arriving afterwards still
    // flushes on its timer.
    this.flushPendingRunTranscriptEvents(activeRun.id);
    this.flushPendingRunUsage(activeRun.id);
    await this.scheduler.handleTurnQueueUpdate({
      automationRunId: activeRun.id,
      status: "terminal",
      terminalStatus: event.notification.method,
      turnId,
      errorMessage,
    });
    const automation = this.options.store.getAutomation(activeRun.automationId, {
      includeDeleted: true,
    });
    await this.publishAutomationRunUpdate({
      backend: event.backend,
      runId: activeRun.id,
      status: "terminal",
      threadId: automation?.threadId ?? event.notification.params.threadId,
      finalText,
      errorMessage,
    });
  }

  private async publishAutomationRunUpdate(params: {
    backend: AutomationRecord["backend"];
    runId: string;
    status: "queued" | "started" | "failed" | "cancelled" | "terminal";
    threadId: string;
    finalText?: string;
    errorMessage?: string;
    script?: { automation: AutomationRecord; quiet: boolean };
    /** Startup reports its runs in one summary line; per-run detail is debug. */
    startupReconcile?: boolean;
  }): Promise<void> {
    const run = this.options.store.getRun(params.runId);
    if (!run) {
      automationServiceLog.warn("automation run update skipped because run was missing", {
        backend: params.backend,
        runId: params.runId,
        status: params.status,
        threadId: params.threadId,
      });
      return;
    }
    const automation = params.script?.automation ?? this.options.store.getAutomation(run.automationId, {
      includeDeleted: true,
    });
    const logFields = {
      automationId: run.automationId,
      automationName: automation?.name,
      backend: params.backend,
      backendThreadId: run.backendThreadId,
      backendTurnId: run.backendTurnId,
      eventStatus: params.status,
      finalTextLength: params.finalText?.length ?? 0,
      runId: run.id,
      runStatus: run.status,
      threadId: automation?.threadId ?? params.threadId,
    };
    // Script output may travel to the requested destination and live event,
    // but never to artifacts, transcripts, or delivery receipt bodies.
    const liveOutput = params.script ? {
      finalText: params.finalText,
      outputDecision: params.script.quiet
        ? { kind: "quiet" as const }
        : parseAutomationOutputDecision(params.finalText),
    } : undefined;
    if (shouldRecordRunArtifact(params.status)) {
      const existingArtifact = this.options.store.getRunArtifact(run.id);
      const artifact = params.script ? {
        runId: run.id,
        automationId: run.automationId,
        status: run.status,
        errorMessage: run.errorMessage,
        actionResults: existingArtifact?.actionResults ?? [],
        transcriptEvents: [],
        createdAt: run.startedAt ?? run.completedAt ?? Date.now(),
        updatedAt: run.completedAt ?? Date.now(),
        finalText: undefined,
        outputDecision: undefined,
      } : this.options.store.upsertRunArtifact({
        runId: run.id,
        status: run.status,
        finalText: params.finalText,
        errorMessage: params.errorMessage ?? run.errorMessage,
        outputDecision: parseAutomationOutputDecision(params.finalText),
        transcriptEvents: mergeTranscriptEvents(
          existingArtifact?.transcriptEvents ?? [],
          buildRunArtifactTranscript({
            automation,
            run,
            finalText: params.finalText,
            errorMessage: params.errorMessage ?? run.errorMessage,
          }),
        ),
      });
      if (artifact && automation) {
        // Persist in-flight markers for delivery actions BEFORE posting, so a
        // crash mid-delivery leaves a "pending" marker that prevents a
        // duplicate post on restart. We still execute with `artifact` (which
        // does not carry these just-written markers) so the first attempt
        // posts normally; only a re-entry sees the persisted "pending".
        const pendingResults = buildPendingDeliveryActionResults(
          automation.outputActions,
          artifact.actionResults ?? [],
        );
        if (pendingResults.length > 0) {
          const pendingIds = new Set(
            pendingResults.map((result) => result.actionId),
          );
          this.options.store.upsertRunArtifact({
            runId: run.id,
            status: run.status,
            finalText: artifact.finalText,
            errorMessage: artifact.errorMessage,
            outputDecision: artifact.outputDecision,
            actionResults: [
              ...(artifact.actionResults ?? []).filter(
                (result) => !pendingIds.has(result.actionId),
              ),
              ...pendingResults,
            ],
            transcriptEvents: artifact.transcriptEvents,
          });
        }
        const actionResults = await executeAutomationOutputActions({
          actions: automation.outputActions,
          artifact: { ...artifact, ...liveOutput },
          source: run.source,
        });
        this.options.store.upsertRunArtifact({
          runId: run.id,
          status: run.status,
          finalText: artifact.finalText,
          errorMessage: artifact.errorMessage,
          outputDecision: artifact.outputDecision,
          actionResults: params.script ? actionResults.map(({ actionId, kind, status, attemptedAt, completedAt }) => ({
            actionId, kind, status, attemptedAt, completedAt,
          })) : actionResults,
          transcriptEvents: artifact.transcriptEvents,
        });
      }
    }
    const artifact = this.options.store.getRunArtifact(run.id);
    if (params.startupReconcile) {
      automationServiceLog.debug("publishing interrupted automation run", logFields);
    } else if (
      params.status === "terminal"
      || params.status === "failed"
      || params.status === "cancelled"
    ) {
      automationServiceLog.info("automation run completed", {
        ...logFields,
        actionResultCount: artifact?.actionResults?.length ?? 0,
        durationMs:
          run.completedAt !== undefined && run.startedAt !== undefined
            ? run.completedAt - run.startedAt
            : undefined,
        outputDecision: artifact?.outputDecision?.kind,
        transcriptEventCount: artifact?.transcriptEvents.length ?? 0,
      });
    } else {
      automationServiceLog.debug("publishing automation run update", logFields);
    }
    const event = {
      backend: params.backend,
      notification: {
        method: "automation/run/updated",
        params: {
          threadId: automation?.threadId ?? params.threadId,
          automationId: run.automationId,
          automationName: automation?.name,
          errorMessage: artifact?.errorMessage ?? run.errorMessage,
          failureReason: run.failureReason,
          finalText: artifact?.finalText,
          outputDecision: artifact?.outputDecision,
          ...liveOutput,
          runId: params.runId,
          status: run.status,
          suppressBindingBroadcast: automation
            ? automationSuppressesBindingBroadcast(automation)
            : false,
        },
      },
    } satisfies AgentEvent;
    if (run.failureReason === "interrupted") {
      // Recorded before publishing: a messaging channel that starts after
      // this event replays it (see `listInterruptedRunUpdates`).
      this.interruptedRunUpdates.set(run.id, event);
    }
    await this.options.registry.publishLocalEvent(event);
    if (automation) {
      await this.notifyThreadAutomationsUpdated(automation);
    }
  }

  private async readAutomationRunRollout(params: {
    automation: AutomationRecord;
    run: AutomationRunSummary;
  }): Promise<GetAutomationRunArtifactResponse["rollout"]> {
    const threadId = params.run.backendThreadId;
    if (!threadId) return undefined;
    if (params.automation.backend === "codex") {
      return {
        backend: params.automation.backend,
        threadId,
        turnId: params.run.backendTurnId,
      };
    }
    try {
      const response = await withAcpReplayReadScope(
        { caller: "internal-automation", resource: "data" },
        () => this.options.registry.readThread({
          backend: params.automation.backend,
          threadId,
          limit: 200,
        }),
        { overrideCaller: true },
      );
      return {
        backend: params.automation.backend,
        threadId,
        turnId: params.run.backendTurnId,
        replay: response.replay,
      };
    } catch (error) {
      return {
        backend: params.automation.backend,
        threadId,
        turnId: params.run.backendTurnId,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async captureAutomationRunTranscriptEvent(event: AgentEvent): Promise<void> {
    const turnId = turnIdFromAutomationNotification(event.notification);
    if (!turnId) return;
    const run = this.options.store.findRunningRunByBackendTurnId({
      backend: event.backend,
      backendTurnId: turnId,
    });
    if (!run) return;
    const transcriptEvent = automationTranscriptEventFromBackendEvent({
      event,
      run,
      turnId,
      now: Date.now(),
    });
    if (!transcriptEvent) return;
    automationServiceLog.debug("captured automation run transcript event", {
      backend: event.backend,
      eventKind: transcriptEvent.kind,
      method: event.notification.method,
      runId: run.id,
      textLength: transcriptEvent.text?.length ?? 0,
      threadId: notificationThreadId(event.notification),
      turnId,
    });
    this.bufferRunTranscriptEvent(run.id, transcriptEvent);
    await this.options.registry.publishLocalEvent({
      backend: event.backend,
      notification: {
        method: "automation/run/transcript/updated",
        params: {
          runId: run.id,
        },
      },
    });
    if (transcriptEvent.kind !== "assistant_final" || !transcriptEvent.text?.trim()) {
      return;
    }

    const finalText = transcriptEvent.text.trim();
    const outputDecision = parseAutomationOutputDecision(finalText);
    if (
      outputDecision?.kind !== "post_card" &&
      outputDecision?.kind !== "quiet"
    ) {
      return;
    }
    automationServiceLog.debug("completing automation run from captured assistant final", {
      backend: event.backend,
      outputDecision: outputDecision.kind,
      runId: run.id,
      textLength: finalText.length,
      threadId: notificationThreadId(event.notification),
      turnId,
    });
    this.flushPendingRunTranscriptEvents(run.id);
    await this.scheduler.handleTurnQueueUpdate({
      automationRunId: run.id,
      status: "terminal",
      terminalStatus: "turn/completed",
      turnId,
    });
    const automation = this.options.store.getAutomation(run.automationId, {
      includeDeleted: true,
    });
    await this.publishAutomationRunUpdate({
      backend: event.backend,
      runId: run.id,
      status: "terminal",
      threadId: automation?.threadId ?? notificationThreadId(event.notification) ?? run.id,
      finalText,
    });
  }

  private bufferRunTranscriptEvent(
    runId: string,
    event: AutomationRunTranscriptEvent,
  ): void {
    const pending = this.pendingRunTranscriptEvents.get(runId) ?? new Map();
    pending.set(event.id, event);
    this.pendingRunTranscriptEvents.set(runId, pending);
  }

  private readRunArtifactSnapshot(
    runId: string,
  ): GetAutomationRunArtifactResponse["artifact"] {
    const persisted = this.options.store.getRunArtifact(runId);
    const pending = this.pendingRunTranscriptEvents.get(runId);
    if (!pending || pending.size === 0) return persisted;
    const run = this.options.store.getRun(runId);
    if (!run) return persisted;
    const events = [...pending.values()];
    const latestEventAt = Math.max(...events.map((event) => event.at));
    const automation = persisted
      ? undefined
      : this.options.store.getAutomation(run.automationId, { includeDeleted: true });
    const baseEvents =
      persisted?.transcriptEvents
      ?? buildRunArtifactTranscript({ automation, run });
    return {
      runId,
      automationId: run.automationId,
      status: run.status,
      finalText: persisted?.finalText,
      errorMessage: persisted?.errorMessage,
      outputDecision: persisted?.outputDecision,
      actionResults: persisted?.actionResults ?? [],
      transcriptEvents: mergeTranscriptEvents(baseEvents, events),
      createdAt:
        persisted?.createdAt
        ?? run.startedAt
        ?? run.queuedAt
        ?? latestEventAt,
      updatedAt: Math.max(persisted?.updatedAt ?? 0, latestEventAt),
    };
  }

  private flushPendingRunTranscriptEvents(runId?: string): void {
    if (runId !== undefined) {
      const pending = this.pendingRunTranscriptEvents.get(runId);
      if (!pending) return;
      this.pendingRunTranscriptEvents.delete(runId);
      const events = [...pending.values()];
      this.options.store.appendRunTranscriptEvents({
        runId,
        events,
        now: Math.max(...events.map((event) => event.at)),
      });
      return;
    }
    const entries = [...this.pendingRunTranscriptEvents.entries()];
    this.pendingRunTranscriptEvents.clear();
    for (const [id, pending] of entries) {
      const events = [...pending.values()];
      this.options.store.appendRunTranscriptEvents({
        runId: id,
        events,
        now: Math.max(...events.map((event) => event.at)),
      });
    }
  }

  private reconcileStartupRuns(options: { reschedule: boolean }): void {
    const startup = !this.startupRunsReconciled;
    this.startupRunsReconciled = true;
    this.dispatchReconciledLanes(this.releaseDeadOwnerRuns({ ...options, startup }));
  }

  private dispatchReconciledLanes(result: StartupReconciliationResult): void {
    const adoptedByLane = new Map<string, Set<string>>();
    for (const run of result.resumedRuns) {
      const ids = adoptedByLane.get(run.automationId) ?? new Set<string>();
      ids.add(run.id);
      adoptedByLane.set(run.automationId, ids);
      automationServiceLog.debug("automation run queued after restart", {
        automationId: run.automationId,
        runId: run.id,
      });
    }
    const automationIds = new Set([...adoptedByLane.keys(), ...freedLanes(result.interruptedRuns)]);
    for (const automationId of automationIds) {
      void this.scheduler.startNextQueuedRun(automationId, adoptedByLane.get(automationId)).catch((error: unknown) => {
        automationServiceLog.warn("automation lane resume after reconcile failed", {
          automationId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  /**
   * Reconciles runs whose owner is proved dead. `reschedule` moves missed schedule
   * windows forward, which only the scheduling lease holder may do: a
   * window another instance has not evaluated yet is not missed.
   */
  private releaseDeadOwnerRuns(options: { reschedule: boolean; startup?: boolean }): StartupReconciliationResult {
    const now = this.options.now?.() ?? Date.now();
    const nextRunAtByAutomationId = options.reschedule
      ? Object.fromEntries(
        this.options.store
          .listAutomations()
          // `listAutomations` already skips rows whose schedule this build can't
          // load; the explicit `schedule` guard is belt-and-suspenders so a
          // schedule-less record can never reach computeNextAutomationRunAt and
          // abort the whole startup reconcile.
          .filter((automation) =>
            (automation.status === "enabled" || automation.pausedReason === "daily_run_limit")
            && automation.schedule)
          .map((automation) => [
            automation.id,
            computeNextAutomationRunAt(automation.schedule!, now),
          ]),
      )
      : undefined;
    const liveness = this.options.runOwnerLiveness ?? readAutomationRunOwnerLiveness;
    let unconfirmedOwner = false;
    const result = this.options.store.reconcileStartup({
      now,
      nextRunAtByAutomationId,
      resumeUnstartedRuns: options.startup,
      // An unconfirmed owner keeps its runs for now and is checked once more.
      isOwnerAlive: (owner) => {
        if (this.unconfirmedStartupOwnerIds.has(owner.instanceId)) return true;
        const state = liveness(owner);
        if (state === "unconfirmed") {
          unconfirmedOwner = true;
          if (options.startup) this.unconfirmedStartupOwnerIds.add(owner.instanceId);
        }
        return state !== "dead";
      },
    });
    if (options.startup || result.interruptedRuns.length > 0) {
      automationServiceLog.info(
        options.startup ? "automation startup reconcile finished" : "automation runs of a stopped instance interrupted",
        {
          interruptedRunCount: result.interruptedRuns.length,
          resumedRunCount: result.resumedRuns.length,
          liveOwnerRunCount: result.liveOwnerRunCount,
          rescheduledAutomationCount: result.rescheduledAutomationCount,
          unconfirmedOwner,
        },
      );
    }
    if (result.interruptedRuns.length > 0 || options.startup) {
      this.reportUnreportedInterruptedRuns();
    }
    if (unconfirmedOwner) this.scheduleRunOwnerRecheck();
    return result;
  }

  private scheduleRunOwnerRecheck(): void {
    if (this.runOwnerRecheckTimer) return;
    this.runOwnerRecheckTimer = setTimeout(
      () => this.recheckUnconfirmedRunOwners(),
      this.options.runOwnerRecheckDelayMs ?? RUN_OWNER_RECHECK_DELAY_MS,
    );
    this.runOwnerRecheckTimer.unref?.();
  }

  /**
   * A live owner has rewritten its marker by now. One that still has none is
   * a reused process ID: the owner is gone and its runs are interrupted.
   */
  private recheckUnconfirmedRunOwners(): void {
    this.runOwnerRecheckTimer = undefined;
    const startupOwners = this.unconfirmedStartupOwnerIds;
    const resumeUnstartedRuns = startupOwners.size > 0;
    try {
      const liveness = this.options.runOwnerLiveness ?? readAutomationRunOwnerLiveness;
      const result = this.options.store.reconcileStartup({
        now: this.options.now?.() ?? Date.now(),
        resumeUnstartedRuns,
        isOwnerAlive: (owner) =>
          (resumeUnstartedRuns && !startupOwners.has(owner.instanceId)) || liveness(owner) === "alive",
      });
      startupOwners.clear();
      if (result.interruptedRuns.length > 0 || result.resumedRuns.length > 0) {
        automationServiceLog.debug("automation run owner recheck reconciled runs", {
          interruptedRunCount: result.interruptedRuns.length,
          resumedRunCount: result.resumedRuns.length,
          liveOwnerRunCount: result.liveOwnerRunCount,
        });
      }
      this.reportUnreportedInterruptedRuns();
      this.dispatchReconciledLanes(result);
    } catch (error) {
      automationServiceLog.warn("automation run owner recheck failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (startupOwners.size > 0) this.scheduleRunOwnerRecheck();
    }
  }

  /** Interrupted-run updates this process has published, oldest first. */
  listInterruptedRunUpdates(): AgentEvent[] {
    return [...this.interruptedRunUpdates.values()];
  }

  /**
   * Reports every interrupted run that has no failed artifact yet: the ones
   * this launch just interrupted, and any a previous launch interrupted and
   * stopped before reporting.
   */
  private reportUnreportedInterruptedRuns(): void {
    const runs = this.options.store
      .listUnreportedInterruptedRuns()
      .filter((run) => !this.reportingInterruptedRunIds.has(run.id));
    if (runs.length === 0) return;
    for (const run of runs) this.reportingInterruptedRunIds.add(run.id);
    void this.reportInterruptedRuns(runs);
  }

  /**
   * Tells the operator what the previous process lost, through the path a
   * failed run takes: the run artifact, the automation's output actions, and
   * `automation/run/updated` for the Agent thread and its bound conversation.
   */
  private async reportInterruptedRuns(runs: AutomationRunSummary[]): Promise<void> {
    for (const run of runs) {
      // One run's failure, or a store closed by shutdown, must not stop the
      // rest or escape the voided promise.
      try {
        const automation = this.options.store.getAutomation(run.automationId, {
          includeDeleted: true,
        });
        automationServiceLog.debug("automation run interrupted by a restart", {
          automationId: run.automationId,
          automationName: automation?.name,
          backendTurnId: run.backendTurnId,
          ownerInstanceId: run.owner?.instanceId,
          ownerProcessId: run.owner?.processId,
          runId: run.id,
          startedAt: run.startedAt,
          threadId: automation?.threadId,
        });
        if (!automation) continue;
        await this.publishAutomationRunUpdate({
          backend: automation.backend,
          runId: run.id,
          status: "failed",
          threadId: automation.threadId,
          errorMessage: run.errorMessage,
          startupReconcile: true,
        });
      } catch (error) {
        automationServiceLog.warn("interrupted automation run report failed", {
          error: error instanceof Error ? error.message : String(error),
          runId: run.id,
        });
      }
    }
  }

  private startSchedulerIfEnabled(): void {
    if (this.shuttingDown || this.options.runtime?.disabled) return;
    // Another instance holds scheduling; its timer reads the same rows.
    if (!this.schedulingLeaseHeld && this.schedulingLeaseManager()) return;
    this.scheduler.start();
  }

  private async cancelPendingRunsForAutomation(
    automationId: string,
    now: number,
    reason: string,
  ): Promise<void> {
    const automation = this.options.store.getAutomation(automationId, {
      includeDeleted: true,
    });
    const pendingRuns = this.options.store.listPendingOrQueuedRunsForAutomation(
      automationId,
    );
    this.cancelQueuedTurns(pendingRuns, reason);
    this.options.store.cancelPendingRunsForAutomation({
      automationId,
      errorMessage: reason,
      now,
    });
    if (!automation) {
      return;
    }
    for (const run of pendingRuns) {
      await this.publishAutomationRunUpdate({
        backend: automation.backend,
        runId: run.id,
        status: "cancelled",
        threadId: automation.threadId,
        errorMessage: reason,
      });
    }
  }

  private cancelQueuedTurnsForAutomation(automationId: string, reason: string): void {
    this.cancelQueuedTurns(
      this.options.store.listPendingOrQueuedRunsForAutomation(automationId),
      reason,
    );
  }

  private cancelQueuedTurns(runs: AutomationRunSummary[], reason: string): void {
    const pendingQueueEntryIds = runs
      .map((run) => run.queueEntryId)
      .filter((entryId): entryId is string => Boolean(entryId));
    for (const entryId of pendingQueueEntryIds) {
      this.options.registry.cancelQueuedTurn(entryId, reason);
    }
  }

  private assertAutomationsEnabled(): void {
    if (!this.options.runtime?.disabled) return;
    throw new Error(
      this.options.runtime.disabledReason
        ? `Automations are disabled for this app instance: ${this.options.runtime.disabledReason}`
        : "Automations are disabled for this app instance.",
    );
  }

  private assertValidSchedule(schedule: NonNullable<CreateAutomationRequest["schedule"]>): void {
    const validation = validateAutomationScheduleDefinition(schedule);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
  }

  private async assertAgentThreadTarget(params: {
    backend: AutomationRecord["backend"];
    threadId: AutomationRecord["threadId"];
  }): Promise<void> {
    const agent = await this.options.registry.getThreadAgentMetadata(params);
    if (!agent) {
      throw new Error("Automations must be attached to an Agent thread.");
    }
  }

  private async notifyThreadAutomationsUpdated(
    automation: Pick<AutomationRecord, "backend" | "threadId">,
  ): Promise<void> {
    await this.options.registry.publishLocalEvent({
      backend: automation.backend,
      notification: {
        method: "thread/automations/updated",
        params: {
          threadId: automation.threadId,
        },
      },
    });
  }
}

function automationInspectionFailure(
  operation: AutomationInspectionResponse["operation"],
  code: AutomationInspectionErrorCode,
  message: string,
): AutomationInspectionFailure {
  return {
    ok: false,
    operation,
    error: {
      code,
      message,
    },
  };
}

function toAutomationDetail(
  record: AutomationRecord,
  latestRun?: AutomationRunSummary,
  costTodayMicros?: number,
  runsInLast24Hours?: number,
): AutomationDetail {
  const latestRunAt = latestRun ? automationRunActivityAt(latestRun) : undefined;
  const useLatestRun =
    latestRun !== undefined &&
    latestRunAt !== undefined &&
    (record.lastRunAt === undefined || latestRunAt >= record.lastRunAt);
  return {
    id: record.id,
    backend: record.backend,
    threadId: record.threadId,
    name: record.name,
    ...automationScriptBinding(record),
    taskPrompt: record.taskPrompt,
    gate: record.gate,
    status: record.status,
    schedule: record.schedule,
    triggers: record.triggers,
    scheduleSummary: record.scheduleSummary,
    backlogPolicy: record.backlogPolicy,
    executionProfile: record.executionProfile,
    priorRunLookback: record.priorRunLookback,
    ...(costTodayMicros !== undefined ? { costTodayMicros } : {}),
    ...(record.lifetimeCost ? { lifetimeCost: record.lifetimeCost } : {}),
    outputActions: record.outputActions,
    inboundCoalesceWindowMs: record.inboundCoalesceWindowMs,
    maxRunsPerHour: record.maxRunsPerHour,
    ...(record.runTimeoutMs !== undefined ? { runTimeoutMs: record.runTimeoutMs } : {}),
    ...(record.dailyRunLimit !== undefined ? { dailyRunLimit: record.dailyRunLimit } : {}),
    ...(runsInLast24Hours !== undefined ? { runsInLast24Hours } : {}),
    ...(record.pausedReason !== undefined ? { pausedReason: record.pausedReason } : {}),
    nextRunAt: record.nextRunAt,
    lastRunAt: useLatestRun ? latestRunAt : record.lastRunAt,
    lastRunStatus: useLatestRun ? latestRun.status : record.lastRunStatus,
    ...(useLatestRun ? { lastRunId: latestRun.id } : {}),
    ...(useLatestRun && latestRun.failureReason
      ? { lastRunFailureReason: latestRun.failureReason }
      : {}),
    updatedAt: record.updatedAt,
    createdAt: record.createdAt,
    deletedAt: record.deletedAt,
  };
}

function automationRunActivityAt(run: AutomationRunSummary): number | undefined {
  return run.completedAt ?? run.startedAt ?? run.queuedAt ?? run.scheduledFor;
}

function scheduleFromTriggers(
  triggers: AutomationTriggerDefinition[] | undefined,
) {
  return triggers?.find((trigger) => trigger.kind === "schedule")?.schedule;
}

function shouldRecordRunArtifact(
  status: "queued" | "started" | "failed" | "cancelled" | "terminal",
): boolean {
  return (
    status === "started" ||
    status === "terminal" ||
    status === "failed" ||
    status === "cancelled"
  );
}

type TerminalTurnNotification = Extract<
  AppServerNotification,
  { method: "turn/completed" | "turn/failed" | "turn/cancelled" }
>;

function isTerminalTurnNotification(
  notification: AppServerNotification,
): notification is TerminalTurnNotification {
  return (
    notification.method === "turn/completed" ||
    notification.method === "turn/failed" ||
    notification.method === "turn/cancelled"
  );
}

function finalTextFromTerminalTurnNotification(
  notification: TerminalTurnNotification,
): string | undefined {
  if (notification.method !== "turn/completed") return undefined;
  return finalTurnOutputText(notification.params.turn.output);
}

function errorMessageFromTerminalTurnNotification(
  notification: TerminalTurnNotification,
): string | undefined {
  if (notification.method !== "turn/failed") return undefined;
  return notification.params.turn.error.message;
}

function buildRunArtifactTranscript(params: {
  automation?: AutomationRecord;
  run: AutomationRunSummary;
  finalText?: string;
  errorMessage?: string;
}): AutomationRunTranscriptEvent[] {
  const at = params.run.completedAt ?? params.run.startedAt ?? Date.now();
  const events: AutomationRunTranscriptEvent[] = [
    {
      id: `${params.run.id}:invocation`,
      at: params.run.startedAt ?? params.run.queuedAt ?? at,
      kind: "invocation",
      text: params.automation?.taskPrompt
        ? `Submitted automation prompt:\n${params.automation.taskPrompt}`
        : undefined,
      metadata: {
        automationName: params.automation?.name,
        backendThreadId: params.run.backendThreadId,
        backendTurnId: params.run.backendTurnId,
        backlogPolicy: params.automation?.backlogPolicy,
        scheduleSummary: params.automation?.scheduleSummary,
        trigger: params.run.trigger,
        scheduledFor: params.run.scheduledFor,
        scheduledWindows: params.run.scheduledWindows,
      },
    },
  ];
  if (params.finalText) {
    events.push({
      id: `${params.run.id}:assistant-final`,
      at,
      kind: "assistant_final",
      text: params.finalText,
    });
  }
  if (params.errorMessage) {
    events.push({
      id: `${params.run.id}:error`,
      at,
      kind: "error",
      text: params.errorMessage,
    });
  }
  if (isTerminalAutomationRunStatus(params.run.status)) {
    events.push({
      id: `${params.run.id}:terminal`,
      at,
      kind: "lifecycle",
      metadata: {
        status: params.run.status,
        backendTurnId: params.run.backendTurnId,
      },
    });
  }
  return events;
}

function isTerminalAutomationRunStatus(status: AutomationRunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function automationTranscriptEventFromBackendEvent(params: {
  event: AgentEvent;
  run: AutomationRunSummary;
  turnId: string;
  now: number;
}): AutomationRunTranscriptEvent | undefined {
  const notification = params.event.notification;
  // Streaming agent-message deltas are intentionally NOT persisted to the run
  // transcript: each is a partial chunk of the same content captured in full by
  // item/completed (assistant_final), and recording them rendered fragment
  // "lifecycle" lines (e.g. "]}") in the run-detail view.
  if (notification.method === "item/agentMessage/delta") {
    return undefined;
  }

  if (notification.method === "item/completed") {
    const completedParams = notification.params as { item?: unknown };
    const item = asAutomationItem(completedParams.item);
    if (!item) return undefined;
    if (item.type === "agentMessage" && item.text?.trim()) {
      return {
        id: `${params.run.id}:assistant:${item.id}`,
        at: params.now,
        kind: "assistant_final",
        text: item.text.trim(),
        metadata: {
          source: "item/completed",
          turnId: params.turnId,
        },
      };
    }

    const toolSummary = automationToolSummary(item);
    if (toolSummary) {
      return {
        id: `${params.run.id}:tool:${item.id}`,
        at: params.now,
        kind: "lifecycle",
        text: toolSummary,
        metadata: {
          item,
          source: "item/completed",
          turnId: params.turnId,
        },
      };
    }
  }

  if (notification.method === "turn/plan/updated") {
    const planParams = notification.params as {
      plan?: {
        steps?: Array<{ status?: string; step?: string }>;
      };
    };
    const markdown = (planParams.plan?.steps ?? [])
      .map((step) => `${step.status}: ${step.step}`)
      .join("\n");
    if (!markdown.trim()) return undefined;
    return {
      id: `${params.run.id}:plan:${params.turnId}`,
      at: params.now,
      kind: "lifecycle",
      text: markdown,
      metadata: {
        source: "turn/plan/updated",
        turnId: params.turnId,
      },
    };
  }

  return undefined;
}

function turnIdFromAutomationNotification(
  notification: AppServerNotification,
): string | undefined {
  const params = notification.params as {
    turn?: { id?: string | null };
    turnId?: string | null;
  };
  return params.turnId ?? params.turn?.id ?? undefined;
}

function notificationThreadId(notification: AppServerNotification): string | undefined {
  const threadId = (notification.params as { threadId?: unknown }).threadId;
  return typeof threadId === "string" ? threadId : undefined;
}

type AutomationNotificationItem = {
  id: string;
  type: string;
  text?: string;
  command?: string;
  success?: boolean;
  toolName?: string;
};

function asAutomationItem(value: unknown): AutomationNotificationItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.type !== "string") {
    return undefined;
  }
  return {
    id: record.id,
    type: record.type,
    command: typeof record.command === "string" ? record.command : undefined,
    success: typeof record.success === "boolean" ? record.success : undefined,
    text: typeof record.text === "string" ? record.text : undefined,
    toolName: typeof record.toolName === "string" ? record.toolName : undefined,
  };
}

function automationToolSummary(
  item: AutomationNotificationItem,
): string | undefined {
  const type = item.type.toLowerCase();
  if (type === "agentmessage") return undefined;
  if (item.command?.trim()) {
    return `${item.success === false ? "Failed" : "Ran"}: ${item.command.trim()}`;
  }
  if (item.toolName?.trim()) {
    return `${item.success === false ? "Failed" : "Used"} tool: ${item.toolName.trim()}`;
  }
  if (item.text?.trim()) {
    return item.text.trim();
  }
  if (
    type.includes("command") ||
    type.includes("tool") ||
    type.includes("search") ||
    type.includes("file")
  ) {
    return `${item.success === false ? "Failed" : "Completed"} ${item.type}`;
  }
  return undefined;
}

/** Field-wise equality so unchanged pricing snapshots never schedule a write. */
function automationRunUsageEquals(
  a: AutomationRunUsage,
  b: AutomationRunUsage,
): boolean {
  return (
    a.model === b.model
    && a.reasoningEffort === b.reasoningEffort
    && a.uncachedInputTokens === b.uncachedInputTokens
    && a.cachedInputTokens === b.cachedInputTokens
    && a.outputTokens === b.outputTokens
    && a.reasoningOutputTokens === b.reasoningOutputTokens
    && a.totalTokens === b.totalTokens
    && a.totalCostMicros === b.totalCostMicros
    && a.currency === b.currency
  );
}

export function getDesktopAutomationService(): DesktopAutomationService {
  if (!service) throw new Error("getDesktopAutomationService is unavailable before startOwnerServices().");
  return service;
}

/**
 * Automations whose running run was interrupted. A lane runs one run at a
 * time, so ending its running run leaves nothing else running there; an
 * interrupted pending or queued run frees nothing.
 */
function freedLanes(interruptedRuns: AutomationRunSummary[]): string[] {
  return [...new Set(
    interruptedRuns
      .filter((run) => run.startedAt !== undefined)
      .map((run) => run.automationId),
  )];
}
