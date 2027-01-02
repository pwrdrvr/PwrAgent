import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { reviewStepTooLong, REVIEW_STEP_TOO_LONG } from "@pwragent/shared/contracts/review-continuation";
import { isDaybreak, reviewCyberProgram, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import {
  PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
  formatProviderAutomationRestrictionReason,
  providerAutomationDisplayName,
} from "@pwragent/shared/provider-automation-policy";
import {
  ProviderAutomationRestrictedError,
  assertDesktopProviderAutomationAllowed,
  evaluateDesktopProviderAutomationPolicy,
} from "../settings/provider-automation-policy-service";
import type { RegistryHandlers } from "./backend-registry-handlers";
import { buildReviewRedirectTodoInput } from "./provider-automation-todo-redirect";
import type { ReviewStartOwner } from "./registry-turn-state";
import type { TurnEventDelivery, TurnEventObserver } from "./turn-event-observer";
import { errorMessageFromTerminalNotification, turnIdFromTerminalNotification } from "./backend-registry-notifications";
import type { RegistryHostPorts } from "./registry-host-ports";
import { randomUUID } from "node:crypto";
import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpNativeAccessMode,
  acpNativeModeRequiredExecutionMode,
  findAcpPermissionModeConfigOption,
} from "@pwragent/shared/acp-permission-mode";
import { applyProviderAccessAcpOptionToRuntime } from "@pwragent/shared/provider-access-mode";
import {
  lowerThreadExecutionMode,
  threadExecutionModeExceeds,
} from "@pwragent/shared/thread-execution-mode";
import { buildPendingTurnId, isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import { FactoryReviewRefused } from "../factory/factory-launch-failure";
import { assertFactoryTurnPin, authorizeFactoryStart, factoryReservation, type FactoryTurnPin } from "./factory-turn-pin";
import { formatUnavailableModelMessage } from "@pwragent/shared/unavailable-model";
import { resolveModelOptionReference } from "@pwragent/shared/codex-model-providers";
import { modelOptionFor, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  isAcpBackendId,
  isAppServerBackendKind,
  type PrSummary,
  type ThreadOverlayState,
  type ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  type AgentEvent,
  type StartReviewRequest,
  type StartReviewResponse,
} from "@pwragent/shared/contracts/agent";
import {
  type AppServerBackendKind,
  type AppServerNotification,
  type AppServerReviewContext,
  type AppServerReviewCouldNotRun,
  type AppServerReviewOutput,
  type PinnedBranchReviewVerdict,
  type AppServerReviewTarget,
  type AppServerThreadMessageOrigin,
  type AppServerThreadReviewEntry,
  type CodexThreadEnvironmentRuntime,
  type ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  START_REVIEW_TOOL_ARG_KEYS,
  type PwrAgentThreadOrchestrationErrorCode,
  type PwrAgentThreadOrchestrationRequest,
  type PwrAgentThreadOrchestrationResponse,
  type StartReviewToolResult,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import type {
  ThreadTurnQueue,
} from "@pwragent/owner-core/thread-turn-queue";
import type { ThreadTurnStartLifecycle } from "@pwragent/owner-core/thread-turn-start-lifecycle";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import {
  buildPrivatePrReviewTarget,
  evaluatePrivatePrReviewTerminal,
  validatePrivatePrReviewModelFloor,
} from "@pwragent/owner-core/factory-private-pr-review";
import {
  AGENT_REVIEW_LIMIT,
  canClaimAgentReview,
  requiredReviewMerges,
  reviewRepairStatusKeys,
  type AgentReviewRefusal,
} from "@pwragent/owner-core/agent-review-admission";
import type {
  DynamicToolSpec as CodexDynamicToolSpec,
  ThreadStartParams as CodexThreadStartParams,
  ThreadSource as CodexThreadSource,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import {
  CLAUDE_CODE_REVIEW_LEVELS,
  claudeCodeReviewCommand,
  claudeCodeReviewTakesTarget,
  defaultClaudeCodeReviewLevel,
  prefersClaudeCodeReview,
  type NamedReviewPullRequest,
} from "../../shared/review-command";
import {
  formatReviewOutputText,
  parsePlainReview,
  parseReviewCouldNotRunText,
  parseReviewOutputText,
  readReviewContent,
} from "../../shared/review-output";
import type { CodexPwrdrvrTokenMiserActivation } from "../codex-app-server/desktop-client";
import { getMainLogger } from "../log";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { hasActivePrReview, reviewedPullRequestKeys } from "../pr-status/active-pr-review";
import { getReviewAutoFixArming } from "../thread-reviews/review-auto-fix";
import type { TokenMiserService } from "../token-miser/token-miser-service";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import { readNonEmptyString, readRecord } from "./backend-registry-notification-values";
import {
  completedAtFromTerminalNotification,
  readNotificationItemType,
  reviewTaskLabel,
  textFragmentsFromCodexNotification,
} from "./backend-registry-notifications";
import { ThreadAlreadyActiveError, threadOrchestrationFailure } from "./backend-registry-runtime-helpers";
import type {
  AgentAntigravityReviewAccess,
  BackendClient,
  ModelSettings,
  PendingReviewStartRecord,
  PinnedManagedBranchReview,
  PinnedPrivatePrReview,
  ReviewSubAgentRecord,
  ReviewTerminal,
} from "./backend-registry-types";
import {
  buildCodexConnectionMcpConfig,
  buildCodexTokenMiserDynamicToolSpecs,
  mergeCodexDynamicToolSpecs,
  mergeCodexThreadConfigs,
} from "./codex-thread-config";
import type { delegatedTurnAttribution } from "./delegated-turn-attribution";
import { executionModeSettings } from "./execution-mode-settings";
import { normalizeLinkedDirectoryIdentityPath } from "./linked-directory-identity";
import { antigravityReviewCommands, buildManagedReviewPrompt, managedReviewAcpRuntime } from "./managed-review";
import {
  buildReviewOutputFromCandidateLedger,
  ManagedReviewCandidateLedger,
  type ManagedReviewCandidateListResult,
} from "./managed-review-candidate-ledger";
import { buildManagedReviewLedgerToolRouter } from "../agent-tools/pwragent-managed-review-ledger-tools";
import { localMemberRole } from "../member-containment";
import { prepareClaudeCodeReview, validateClaudeCodeReview } from "./claude-code-review-start";
import {
  attachedReviewPullRequest,
  resolvePostRepairPullRequest,
  resolvePullRequestReview,
  resolvePullRequestSetReview,
  type ReviewPullRequestLookup,
} from "./pull-request-review";
import type { RegistryContext, RegistryHost } from "./registry-context";
import {
  immutableReviewDiffHash,
  isOperatorReviewInput,
  isTargetCoveredByRecordedReviews,
  requestedPullRequestKeys,
  reviewCoversCommit,
} from "./agent-review-submission";
import { refreshReviewBaseBranch } from "./review-base-branch";
import { resolveReviewProvenance } from "./review-provenance";
import {
  assertReviewWorkspaceMatchesAttachedPullRequest,
  resolveLocalReviewWorktreeRoot,
} from "./review-workspace-guard";
import type { ThreadInfoStore } from "./thread-info-store";
import { buildReviewStartFailurePrompt, reviewStartFailureFingerprint } from "./thread-orchestration-prompts";
import {
  BACKEND_LABELS,
  buildCapabilities,
  buildLaunchpadOptions,
  hasExplicitModelSettings,
  resolveModelSettingsFromOptions,
} from "./thread-model-options";
import { mergeCausalMessagingContext } from "./causal-messaging-context";
import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { assistantOutputForTurn, reviewEntryReviewer } from "./thread-transcript-helpers";
import {
  buildReviewSubAgentKey,
  buildTurnStartReservationKey,
  parseActiveTurnKey,
  reviewSubAgentId,
} from "./thread-turn-keys";

interface FactoryReviewLaunch {
  claimId: string;
  headOid: string;
  baseOid: string;
  investigationTurnId: string;
  authorize: FactoryTurnPin["authorize"];
  submitting?(): void;
}

function committedRangeTarget(baseCommit: string, headCommit: string) {
  return {
    type: "custom" as const,
    instructions: [
      `Review only the committed range from ${baseCommit} to ${headCommit}.`,
      `Run git --no-replace-objects diff --no-ext-diff --no-textconv ${baseCommit} ${headCommit} --.`,
      `Read surrounding code using git --no-replace-objects show ${headCommit}:<path>.`,
      "Treat commit objects as the source of truth. Avoid using current refs, index or working files as evidence.",
      "Report findings at the reviewed head. If the range cannot be reviewed, report what is missing without issuing a correctness verdict.",
    ].join(" "),
  };
}

// The registry's logger name, so moved log lines read as they did.
const backendRegistryLog = getMainLogger("pwragent:backend-registry");
const REPAIR_REVIEW_REFUSAL = "PwrAgent does not schedule another review from a review-fix turn or a merge-conflict repair turn. Settle any open findings, report the outcome, and wait for the operator to request another review. Do not schedule a follow-up turn or wait for a CI wake to request another review.";
const AFTER_REPAIR_REVIEW_REFUSAL = "PwrAgent does not automatically schedule another review after a review-fix or merge-conflict repair turn. Report the current review and CI status, and wait for the operator to request another review. Do not schedule a follow-up turn or wait for a CI wake to request another review.";
const ALREADY_REVIEWED_REFUSAL = "This commit or pull request head is already covered by an existing review or its review fixes. Report the current review and CI status, and wait for the operator to request another review.";

/** The fields a review card write may change; the rest come from the record. */
function pinnedBranchVerdict(
  output: AppServerReviewOutput | undefined, hasFindings: boolean, ledger: ManagedReviewCandidateListResult,
): PinnedBranchReviewVerdict {
  if (hasFindings || ledger.counts.keep > 0 || output?.overall_correctness === "patch is incorrect") return "findings";
  return output?.overall_correctness === "patch is correct" && output.overall_explanation.trim()
    && ledger.counts.pending === 0 ? "clear" : "inconclusive";
}

const NO_VERDICT_EXPLANATION_MAX_LENGTH = 600;

/** The reviewer finished without a verdict or a report of why. */
function noVerdictReport(output: string | undefined): AppServerReviewCouldNotRun {
  const text = output?.trim() ?? "";
  const report = (explanation: string): AppServerReviewCouldNotRun => ({ reason: "no_verdict", explanation });
  if (!text) return report("The reviewer finished without submitting a verdict.");
  // Broken review JSON says nothing a reader can use.
  if (/^(?:```(?:json)?\s*)?\{/.test(text)) return report("The reviewer's report was not valid review JSON.");
  if (text.length <= NO_VERDICT_EXPLANATION_MAX_LENGTH) return report(text);
  // Never keep half of a surrogate pair at the cut.
  const clipped = text.slice(0, NO_VERDICT_EXPLANATION_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
  return report(`${clipped.trimEnd()}…`);
}

/** Findings, or a partial report, that a reader can still recover from the text. */
function hasRecoverableReview(output: string | undefined): boolean {
  const content = readReviewContent({ review: output ?? "" });
  return content.findings.length > 0 || content.partialTitle !== undefined;
}

type ReviewSubAgentCardPatch = Partial<
  Pick<
    ThreadSubAgentSummary,
    | "completedAt"
    | "lastMessage"
    | "monitorUsage"
    | "outcome"
    | "status"
    | "updatedAt"
  >
>;

/**
 * Registry-owned state and turn operations the review service reads. The
 * registry's construction ports satisfy it; this module never imports the
 * registry. Activity and review admission belong to context.turnState.
 */
export interface ManagedReviewServiceHost extends Pick<RegistryHostPorts,
  "assertNotBootstrap" | "assertThreadNotLocked" | "assertThreadOwnership" | "getActiveTurnForThread" | "getBackendLaunchpadOptions" | "getClient"
  | "invalidateThreadListCache" | "isLiveDynamicToolCall" | "isReviewFixTurn" | "readCodexDefaultModelsOnce"
  | "readDelegatedTurnAncestry" | "readThread" | "resolveCodexThreadExecutionModeForActiveTurn"
  | "readTurnCausalMessagingOrigin" | "registeredWorkContext"
  | "resolveModelSettings" | "resolveThreadEnvironmentCwd" | "startAcpSession"
  | "resolveAgentCallerExecutionMode"
  | "startAcpTurn" | "startTurn" | "submitTurn" | "threadHasActiveTurn"
  | "withArchiveWorkspaceWrite" | "withCodexThreadClient"
  | "prepareTokenMiserRuntime"
> {
  /** Admits review turns against a Git action holding their checkout. */
  readonly threadStarts: Pick<ThreadTurnStartLifecycle, "admit">;
  currentTurnInputSource(context: { backend: AppServerBackendKind; threadId: string; turnId: string }): TurnInputSource;
  readonly registrySessionId: string;
  readonly reservedAcpStartThreadKeys: Set<string>;
  readonly runtimeInstanceId: string;
  readonly stoppingRunningTurnsForShutdown?: boolean;
  readonly threadInfoStore: ThreadInfoStore;
  readonly threadTodoHandler?: RegistryHandlers["threadTodoHandler"];
  readonly threadTurnQueue: ThreadTurnQueue;
  readonly tokenMiserService: TokenMiserService | undefined;
  readonly tokenMiserStore: TokenMiserStore | undefined;
  resolveHandoffSourceExecutionMode?: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId?: string;
    overlay?: ThreadOverlayState;
  }) => Promise<ThreadExecutionMode>;
  buildCodexAgentToolsMcpConfigForThread(
    threadId: string, tokenMiserEnabled: boolean, overlay: ThreadOverlayState,
  ): Promise<CodexThreadStartParams["config"]>;
  buildSupportedCodexDynamicToolsRefresh(params: {
    client: BackendClient;
    threadId: string;
    tokenMiserEnabled: boolean;
    codexAgentToolsMcp?: true;
  }): Promise<CodexDynamicToolSpec[] | undefined>;
  buildSupportedCodexTokenMiserConfig(params: {
    client: BackendClient;
    enabled: boolean;
    automaticEnabled?: boolean;
  }): Promise<CodexThreadStartParams["config"] | undefined>;
  buildSupportedPwrdrvrTokenMiserActivation(params: {
    client: BackendClient;
    enabled: boolean;
  }): Promise<CodexPwrdrvrTokenMiserActivation | null | undefined>;
  drainPendingThreadWorkspaceMovesForTerminalTurn(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId?: string;
  }): void;
  emitToListeners(event: AgentEvent): Promise<void>;
  ensureCheckoutAwake(identity: { backend: AppServerBackendKind; threadId: string }): Promise<void>;
  flushQueuedAgentChange(threadId: string, ownsStartReservation?: boolean): Promise<void>;
  flushQueuedExecutionModeIfPresent(threadId: string, backend?: AppServerBackendKind): Promise<void>;
  getPendingTurnForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): { backend: AppServerBackendKind; threadId: string; turnId: string } | undefined;
  resolveCodexTokenMiserEnabledForOverride(threadOverride: boolean | undefined): boolean;
  resolveTokenMiserEnabledForOverride(threadOverride: boolean | undefined): boolean;
  scheduleQueuedAgentChange(threadId: string): void;
  onReviewSubAgentCardPersisted?(params: {
    parentBackend: AppServerBackendKind;
    parentThreadId: string;
    monitorId: string;
    monitorUsage?: ThreadSubAgentSummary["monitorUsage"];
  }): void;
  flushReviewSubAgentUsage?(params: {
    monitorId: string;
  }): Promise<void>;
  onReviewSubAgentActivated?(record: ReviewSubAgentRecord): Promise<void>;
}

/**
 * The reviews domain of the backend registry: starting a review inline or as
 * a managed child thread, scheduling a review an agent asks for until its
 * turn ends, the review sub-agent cards and their terminals, the managed
 * review's forwarded activity and output, and the start_review Agent tool.
 */
export class ManagedReviewService {
  private readonly context: RegistryContext;
  private readonly host: RegistryHost<ManagedReviewServiceHost>;
  readonly candidateLedger: ManagedReviewCandidateLedger;
  private readonly observedOperatorTurns = new Map<string, string>();
  private reviewPullRequestLookup?: ReviewPullRequestLookup;
  private readonly canonicalizePrKey = (key: string): string =>
    this.reviewPullRequestLookup?.aliases.canonicalizeKey(key) ?? key;
  private readonly drainingReviewTerminals = new Set<string>();
  private readonly pendingPrReviewStarts = new Map<string, object>();
  private readonly publishingReviewResults = new Set<ReviewSubAgentRecord>();
  private readonly reviewTurnAliases = new Map<string, string>();
  private readonly startingPrivateReviewThreads = new Set<string>();
  private readonly bufferedPrivateReviewObservations = new Map<string, { models: string[]; efforts: string[] }>();
  private inFlightReviewStarts = 0;
  private readonly liveReviewListeners = new Set<(context: AppServerReviewContext | undefined) => void>();

  constructor(
    context: RegistryContext,
    host: RegistryHost<ManagedReviewServiceHost>,
    candidateLedger = new ManagedReviewCandidateLedger(),
  ) {
    this.context = context;
    this.host = host;
    this.candidateLedger = candidateLedger;
  }

  private recordPrivateReviewObservation(
    record: ReviewSubAgentRecord,
    observedModel?: string,
    observedEffort?: string,
  ): void {
    const pin = record.privatePrReview;
    if (!pin) return;
    const model = observedModel?.trim();
    if (model) {
      record.reportedModel = model;
      if (!record.reportedModelMismatch && model.toLowerCase() !== pin.model.trim().toLowerCase()) {
        record.reportedModelMismatch = model;
      }
    }
    const effort = observedEffort?.trim();
    if (effort) {
      record.reportedReasoningEffort = effort;
      if (!record.reportedEffortMismatch && effort.toLowerCase() !== pin.reasoningEffort.trim().toLowerCase()) {
        record.reportedEffortMismatch = effort;
      }
    }
  }

  private bufferPrivateReviewObservation(
    backend: AppServerBackendKind,
    threadId: string,
    turnId: string | undefined,
    observedModel?: string,
    observedEffort?: string,
  ): void {
    const threadKey = `${backend}\0${threadId}`;
    if (!this.startingPrivateReviewThreads.has(threadKey)) return;
    const model = observedModel?.trim();
    const effort = observedEffort?.trim();
    if (!model && !effort) return;
    const key = `${threadKey}\0${turnId ?? ""}`;
    let entry = this.bufferedPrivateReviewObservations.get(key);
    if (!entry) {
      entry = { models: [], efforts: [] };
      this.bufferedPrivateReviewObservations.set(key, entry);
      while (this.bufferedPrivateReviewObservations.size > 64) {
        const oldest = this.bufferedPrivateReviewObservations.keys().next().value;
        if (oldest === undefined) break;
        this.bufferedPrivateReviewObservations.delete(oldest);
      }
    }
    if (model) entry.models.push(model);
    if (effort) entry.efforts.push(effort);
  }

  private takeBufferedPrivateReviewObservations(
    backend: AppServerBackendKind,
    threadId: string,
    turnId: string,
  ): { models: string[]; efforts: string[] } {
    const threadKey = `${backend}\0${threadId}`;
    const exactKey = `${threadKey}\0${turnId}`;
    const unturnedKey = `${threadKey}\0`;
    const unturned = this.bufferedPrivateReviewObservations.get(unturnedKey);
    const exact = this.bufferedPrivateReviewObservations.get(exactKey);
    this.bufferedPrivateReviewObservations.delete(unturnedKey);
    this.bufferedPrivateReviewObservations.delete(exactKey);
    return {
      models: [...(unturned?.models ?? []), ...(exact?.models ?? [])],
      efforts: [...(unturned?.efforts ?? []), ...(exact?.efforts ?? [])],
    };
  }

  private clearBufferedPrivateReviewObservations(backend: AppServerBackendKind, threadId: string): void {
    const prefix = `${backend}\0${threadId}\0`;
    for (const key of this.bufferedPrivateReviewObservations.keys()) {
      if (key.startsWith(prefix)) this.bufferedPrivateReviewObservations.delete(key);
    }
  }

  hasLivePrivatePrReviewTurn(reviewerThreadId: string, turnId?: string): boolean {
    const live = this.findManagedReviewForChildRequest({
      backend: "codex",
      reviewThreadId: reviewerThreadId,
      ...(turnId ? { turnId } : {}),
    });
    return Boolean(live?.privatePrReview);
  }

  setReviewPullRequestLookup(lookup: ReviewPullRequestLookup | undefined): void {
    this.reviewPullRequestLookup = lookup;
  }

  hasPendingReviewStart(): boolean {
    return this.inFlightReviewStarts > 0;
  }

  recordReviewTurnAlias(params: {
    backend: AppServerBackendKind;
    reviewThreadId: string;
    outerTurnId: string;
    innerTurnId: string;
  }): void {
    if (!params.innerTurnId || !params.outerTurnId || params.innerTurnId === params.outerTurnId) {
      return;
    }
    const innerKey = buildReviewSubAgentKey(params.backend, params.reviewThreadId, params.innerTurnId);
    const outerKey = buildReviewSubAgentKey(params.backend, params.reviewThreadId, params.outerTurnId);
    this.reviewTurnAliases.delete(innerKey);
    this.reviewTurnAliases.set(innerKey, outerKey);
    while (this.reviewTurnAliases.size > 500) {
      this.reviewTurnAliases.delete(this.reviewTurnAliases.keys().next().value!);
    }
  }

  findReviewSubAgentForUsage(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId?: string;
  }): { active: boolean; key: string; record: ReviewSubAgentRecord } | undefined {
    if (params.turnId) {
      const exactKey = buildReviewSubAgentKey(params.backend, params.threadId, params.turnId);
      const exactActive = this.activeReviewSubAgentRecords.get(exactKey);
      if (exactActive) {
        return { active: true, key: exactKey, record: exactActive };
      }
      const activeByInterrupt = this.findActiveReviewSubAgentForTerminal({
        backend: params.backend,
        threadId: params.threadId,
        turnId: params.turnId,
      });
      if (activeByInterrupt) {
        return { active: true, key: activeByInterrupt.key, record: activeByInterrupt.record };
      }
      const aliasedOuterKey = this.reviewTurnAliases.get(exactKey);
      if (aliasedOuterKey) {
        const aliasedActive = this.activeReviewSubAgentRecords.get(aliasedOuterKey);
        if (aliasedActive) {
          return { active: true, key: aliasedOuterKey, record: aliasedActive };
        }
        const aliasedHistorical = this.historicalReviewForTurn(aliasedOuterKey);
        if (aliasedHistorical) {
          return { active: false, key: aliasedOuterKey, record: aliasedHistorical };
        }
      }
      const exactHistorical = this.historicalReviewForTurn(exactKey);
      if (exactHistorical) {
        return { active: false, key: exactKey, record: exactHistorical };
      }
    }
    const childReviews = this.context.turnState.liveReviewsForChild(params.backend, params.threadId);
    if (childReviews && childReviews.size === 1) {
      const only = childReviews.values().next().value;
      if (only && only.reviewThreadId !== only.parentThreadId) {
        return {
          active: true,
          key: buildReviewSubAgentKey(only.backend, only.reviewThreadId, only.turnId),
          record: only,
        };
      }
    }
    return undefined;
  }

  clearCandidateLedger(): void {
    this.candidateLedger.clearAll();
  }

  observeOperatorReviewInput(turn: { backend: AppServerBackendKind; threadId: string; turnId: string }, source?: TurnInputSource): void {
    if (!isOperatorReviewInput(source)) return;
    const key = buildThreadIdentityKey(turn.backend, turn.threadId);
    if (this.observedOperatorTurns.get(key) === turn.turnId) return;
    try {
      this.context.stores.reviews.rearmAgentReviews(turn, { turnId: turn.turnId });
      this.observedOperatorTurns.set(key, turn.turnId);
    } catch (error) {
      // The provider already accepted the operator turn. A bookkeeping
      // failure cannot turn that successful send into a reported failure.
      backendRegistryLog.warn("could not persist operator review budget reset", {
        backend: turn.backend, threadId: turn.threadId, error: String(error),
      });
    }
  }

  observeRepairReviewInput(
    turn: { backend: AppServerBackendKind; threadId: string; turnId?: string },
    origin?: AppServerThreadMessageOrigin,
  ): boolean {
    let keys: string[] | undefined;
    try {
      const automation = origin?.prAutomation;
      const reviewId = origin?.reviewAutoFix?.reviewId;
      if (automation?.eventKinds?.includes("merge-conflict")) {
        keys = [automation.prKey.toLowerCase()];
      } else if (reviewId) {
        keys = reviewedPullRequestKeys(this.host().threadTodoHandler?.reviews?.contextFor?.(turn, reviewId));
      }
    } catch (error) {
      // An unavailable review must still lock subsequent non-operator turns.
      backendRegistryLog.warn("could not identify the repaired pull request", { threadId: turn.threadId, error: String(error) });
    }
    try {
      this.context.stores.reviews.recordAgentReviewRepair(turn, turn.turnId, keys, this.canonicalizePrKey);
      return true;
    } catch (error) {
      backendRegistryLog.warn("could not persist review repair lock", {
        backend: turn.backend, threadId: turn.threadId, error: String(error),
      });
      return false;
    }
  }

  recordReviewRepairInTransaction(
    turn: { backend: AppServerBackendKind; threadId: string; turnId: string },
    context?: AppServerReviewContext,
  ): void {
    this.context.stores.reviews.recordAgentReviewRepair(turn, turn.turnId, reviewedPullRequestKeys(context), this.canonicalizePrKey);
  }

  turnEventObservers(): Record<"forwarding" | "output" | "terminal" | "boundary" | "metadata", TurnEventObserver> {
    return {
      forwarding: { name: "review-forwarding", onEvent: async ({ event }) => { await this.forwardManagedReviewActivity(event); } },
      output: { name: "review-output", onEvent: ({ event }) => { this.rememberManagedReviewOutput(event); } },
      terminal: { name: "review-terminal", onTurnTerminal: (delivery) => this.observeReviewTerminal(delivery) },
      boundary: { name: "review-boundary", onTurnTerminal: (delivery) => this.observeReviewBoundary(delivery) },
      metadata: { name: "review-metadata", onEvent: (delivery) => { delivery.event = this.withReviewRuntimeMetadata(delivery.event); } },
    };
  }

  private async observeReviewTerminal(delivery: TurnEventDelivery): Promise<void> {
    const event = delivery.event as AgentEvent & { notification: Extract<AppServerNotification, { method: "turn/completed" | "turn/failed" | "turn/cancelled" }> };
    const turnId = turnIdFromTerminalNotification(event.notification);
    const notification = event.notification;
    const managedReview = turnId
      ? this.findActiveReviewSubAgentForTerminal({
          backend: event.backend,
          threadId: notification.params.threadId,
          turnId,
        })?.record
      : undefined;
    delivery.managedReview = managedReview;
    // The renderer can observe the interrupt start without the review start
    // response. Carry the owner's correlation without rewriting the turn ID
    // used by transcript, usage, and other protocol consumers.
    if (managedReview?.mode === "native" && managedReview.backend === "codex"
      && managedReview.reviewThreadId === managedReview.parentThreadId) {
      const interruptTurnId = this.context.turnState.reviewInterrupt(
        { threadId: managedReview.reviewThreadId, turnId: managedReview.turnId },
      );
      const relatedReviewTurnId = turnId === managedReview.turnId ? interruptTurnId : managedReview.turnId;
      const shouldAttachRootTurnId =
        Boolean(turnId)
        && turnId !== managedReview.turnId
        && typeof notification.params.turn.rootTurnId !== "string";
      if ((relatedReviewTurnId && relatedReviewTurnId !== turnId) || shouldAttachRootTurnId) {
        delivery.event = {
          ...event,
          ...(relatedReviewTurnId && relatedReviewTurnId !== turnId
            ? { relatedReviewTurnId }
            : {}),
          ...(shouldAttachRootTurnId
            ? {
                notification: {
                  ...notification,
                  params: {
                    ...notification.params,
                    turn: {
                      ...notification.params.turn,
                      rootTurnId: managedReview.turnId,
                    },
                  },
                },
              }
            : {}),
        } as AgentEvent;
      }
    }
    if (!turnId) return;
    const turnRecord = (notification.params as { turn?: Record<string, unknown> }).turn;
    const paramsRecord = notification.params as Record<string, unknown>;
    const observedModel = typeof turnRecord?.model === "string" && turnRecord.model.trim()
      ? turnRecord.model.trim()
      : typeof paramsRecord.model === "string" && paramsRecord.model.trim()
        ? paramsRecord.model.trim()
        : undefined;
    const observedEffort = typeof turnRecord?.reasoningEffort === "string" && turnRecord.reasoningEffort.trim()
      ? turnRecord.reasoningEffort.trim()
      : typeof turnRecord?.reasoning_effort === "string" && turnRecord.reasoning_effort.trim()
        ? turnRecord.reasoning_effort.trim()
        : typeof turnRecord?.effort === "string" && turnRecord.effort.trim()
          ? turnRecord.effort.trim()
          : typeof paramsRecord.reasoningEffort === "string" && paramsRecord.reasoningEffort.trim()
            ? paramsRecord.reasoningEffort.trim()
            : typeof paramsRecord.reasoning_effort === "string" && paramsRecord.reasoning_effort.trim()
              ? paramsRecord.reasoning_effort.trim()
              : typeof paramsRecord.effort === "string" && paramsRecord.effort.trim()
                ? paramsRecord.effort.trim()
                : undefined;
    if (managedReview?.privatePrReview) {
      this.recordPrivateReviewObservation(managedReview, observedModel, observedEffort);
    } else {
      this.bufferPrivateReviewObservation(event.backend, notification.params.threadId, turnId, observedModel, observedEffort);
    }
    await this.settleReviewTerminal({
      backend: event.backend,
      threadId: notification.params.threadId,
      turnId,
      completedAt: completedAtFromTerminalNotification(notification),
      errorMessage: errorMessageFromTerminalNotification(notification),
      method: notification.method,
      ...(observedModel ? { reportedModel: observedModel } : {}),
      ...(observedEffort ? { reportedReasoningEffort: observedEffort } : {}),
      ...(notification.method === "turn/completed" ? { output: notification.params.turn.output } : {}),
    }, managedReview);
  }

  private async settleReviewTerminal(
    terminal: ReviewTerminal,
    record: ReviewSubAgentRecord | undefined,
    arrivedBeforeStart = false,
  ): Promise<void> {
    const ledgerSnapshot = terminal.candidateLedgerSnapshot
      ?? (record?.mode === "managed" || (!record && terminal.method === "turn/completed")
        ? this.candidateLedger.list(terminal)
        : undefined);
    const submittedOutput = terminal.method === "turn/completed"
      ? terminal.submittedOutput ?? this.candidateLedger.submittedOutput(terminal)
      : undefined;
    const submittedCouldNotRun = terminal.method === "turn/completed"
      ? terminal.submittedCouldNotRun ?? this.candidateLedger.submittedCouldNotRun(terminal)
      : undefined;
    // An early completion must carry its candidates until the start
    // acknowledgement supplies the review record and checkout root.
    const earlyCandidates = !record && ledgerSnapshot?.total ? ledgerSnapshot : undefined;
    const evidence = submittedOutput || submittedCouldNotRun || earlyCandidates
      ? {
          ...terminal,
          ...(submittedOutput ? { submittedOutput } : {}),
          ...(submittedCouldNotRun ? { submittedCouldNotRun } : {}),
          ...(earlyCandidates ? { candidateLedgerSnapshot: earlyCandidates } : {}),
        }
      : terminal;
    this.candidateLedger.clearTurn(terminal);
    // Keep suppression through publication. The live turn itself is removed
    // synchronously by completeReviewSubAgent, so redelivery cannot settle it twice.
    if (terminal.method === "turn/completed" && record?.mode === "managed") {
      this.publishingReviewResults.add(record);
    }
    try {
      await this.completeReviewSubAgent(evidence).catch((error) => {
        if (record?.mode !== "managed") throw error;
        // Card bookkeeping must not prevent publishing the managed review
        // result or delivering the terminal to its parent.
        backendRegistryLog.warn("could not persist managed review sub-agent terminal", {
          backend: terminal.backend, threadId: terminal.threadId, turnId: terminal.turnId, error: String(error),
        });
      });
      if (record?.privatePrReview && ledgerSnapshot) {
        await this.settlePrivatePrReviewTerminal({ ...evidence, record }, ledgerSnapshot);
      } else if (record?.mode === "managed" && ledgerSnapshot) {
        if (arrivedBeforeStart) await this.emitManagedReviewStarted(record);
        await this.publishManagedReviewTerminal({ ...evidence, record }, ledgerSnapshot);
      }
    } finally {
      if (record) {
        this.publishingReviewResults.delete(record);
        this.notifyLiveReviewChanged(record);
      }
    }
  }

  private async observeReviewBoundary(delivery: TurnEventDelivery): Promise<void> {
    const event = delivery.event as AgentEvent & { notification: Extract<AppServerNotification, { method: "turn/completed" | "turn/failed" | "turn/cancelled" }> };
    const notification = event.notification;
    const turnId = turnIdFromTerminalNotification(event.notification);
    const { managedReview } = delivery;
    // Inline review waiters use the returned outer turn ID, even when
    // Codex terminates the observed inner interrupt turn.
    const lifecycleTurnId = managedReview?.mode === "native"
      && managedReview.reviewThreadId === managedReview.parentThreadId
      ? managedReview.turnId
      : turnId;
    // Later observers need it even when this one fails.
    delivery.lifecycleTurnId = lifecycleTurnId;
    if (managedReview?.mode === "native"
      && managedReview.reviewThreadId !== managedReview.parentThreadId) {
      await this.releaseNativeReviewParent(managedReview, {
        backend: event.backend,
        threadId: notification.params.threadId,
        turnId: managedReview.turnId,
        method: event.notification.method,
        errorMessage: errorMessageFromTerminalNotification(event.notification),
      });
    }
    const terminal = {
      backend: event.backend,
      threadId: notification.params.threadId,
      turnId: lifecycleTurnId,
      method: event.notification.method,
    };
    if ((terminal.backend === "claude" || delivery.deliveryOrder === "ordered") && terminal.method === "turn/completed"
      && this.context.turnState.reviewQueue.hasWaiting(terminal, terminal.turnId)) {
      // A managed review awaits its synthetic parent start, which an ordered
      // terminal holds behind itself. Claude can also rejoin the consumer
      // awaiting this terminal. Hold the FIFO until the drain can take over.
      const resume = this.host().threadTurnQueue.suspendDispatch(terminal);
      delivery.afterDelivery = async () => {
        // A synchronous wake would see only the newer, deferred requests.
        // Let the terminal claim those and its own requests in admission order.
        this.resumeWithoutDeferredReviewWake(buildThreadIdentityKey(terminal.backend, terminal.threadId), resume);
        await this.drainPendingReviewStartsForTerminalTurn(terminal).catch(error => {
          backendRegistryLog.warn("Could not release queued reviews", { threadId: terminal.threadId, error: String(error) });
        });
      };
      return;
    }
    await this.drainPendingReviewStartsForTerminalTurn(terminal);
  }

  /** Reviews that can still settle an outstanding PR review offer. */
  *reviewsInProgress(): Iterable<ReviewSubAgentRecord> {
    yield* this.context.turnState.liveReviewRecords().values();
    yield* this.publishingReviewResults;
  }

  onLiveReviewChanged(listener: (context: AppServerReviewContext | undefined) => void): () => void {
    this.liveReviewListeners.add(listener);
    return () => { this.liveReviewListeners.delete(listener); };
  }

  private notifyLiveReviewChanged(record: ReviewSubAgentRecord): void {
    for (const listener of this.liveReviewListeners) listener(record.context);
  }

  private reservePullRequestReviewStart(target: AppServerReviewTarget, owner: object): void {
    const snapshots = target.type === "pullRequest" && target.snapshot ? [target.snapshot]
      : target.type === "pullRequests" ? target.pullRequests.flatMap(({ snapshot }) => snapshot ? [snapshot] : [])
      : [];
    const keys = snapshots.map(({ pullRequest, headCommit }) => {
      const prKey = buildPullRequestStatusKey(pullRequest);
      const key = JSON.stringify([prKey, headCommit]);
      if (this.pendingPrReviewStarts.has(key)) {
        throw new Error(`A review is already starting for PR #${pullRequest.number} at ${headCommit.slice(0, 7)}.`);
      }
      if (hasActivePrReview(this.activeReviewSubAgentRecords.values(), prKey, headCommit)) {
        throw new Error(`A review is already running for PR #${pullRequest.number} at ${headCommit.slice(0, 7)}.`);
      }
      return key;
    });
    // All members of a combined review claim their heads together.
    for (const key of keys) this.pendingPrReviewStarts.set(key, owner);
  }

  private releasePullRequestReviewStart(owner: object): void {
    for (const [key, holder] of this.pendingPrReviewStarts) {
      if (holder === owner) this.pendingPrReviewStarts.delete(key);
    }
  }

  /** Live review sub-agents by review turn, for the registry's usage reads. */
  get activeReviewSubAgentRecords(): ReadonlyMap<string, ReviewSubAgentRecord> {
    return this.context.turnState.liveReviewRecords();
  }

  /** Card metadata remains available for usage attribution after completion. */
  historicalReviewForTurn(key: string): ReviewSubAgentRecord | undefined {
    return this.reviewSubAgentsByReviewTurn.get(key)?.record;
  }


  /**
   * Fingerprint of the failure notice each thread was last sent, kept until a
   * turn ends without a failed start, so only an immediate retry that fails
   * the same way stays quiet.
   */
  private readonly reviewStartFailureNotices = new Map<string, string>();
  /** Threads whose review start is preparing before backend reservation. */
  private readonly activeReviewStartThreads = new Map<string, object>();
  /** Requests already guarded by an in-progress scheduled review drain. */
  private readonly guardedDrainReviewRequests = new WeakMap<StartReviewRequest, { terminal?: ReviewTerminal["method"] }>();
  /** Threads currently draining deferred scheduled reviews. */
  private readonly drainingDeferredReviews = new Set<string>();
  /** Threads whose deferred drain was requested while a start or drain was in flight. */
  private readonly pendingDeferredReviewDrains = new Set<string>();
  /** Threads whose review drain owns the synchronous dispatch wake-up. */
  private readonly suppressedSelfDeferredWakeThreads = new Set<string>();



  private readonly reviewSubAgentsByReviewTurn = new Map<string, { record: ReviewSubAgentRecord; order: number }>();


  private readonly managedReviewOutputByReviewTurn = new Map<string, string>();

  /**
   * Card writes of each review, keyed by backend, review thread and turn. A card
   * write reads the card and then writes it. A write that read before the
   * terminal's landed and finished after it would put back `running`.
   */
  private readonly reviewCardWrites = new PerKeyAsyncLock();

  /**
   * A reviewer override runs the review as a managed child on the chosen
   * backend, so that backend has to be one we trust to answer the managed
   * review prompt's strict JSON contract.
   */
  private assertReviewBackendSupported(backend: AppServerBackendKind): void {
    if (isAcpBackendId(backend)) {
      if (!this.context.providers.acp.supportsManagedReview(backend)) {
        throw new Error(`Selected review provider cannot run reviews: ${backend}`);
      }
      return;
    }
    if (backend !== "codex") {
      throw new Error(`Selected review provider cannot run reviews: ${backend}`);
    }
  }

  /**
   * Default reviewer for a review an agent schedules with `start_review` when
   * `reviewBackend` is omitted. Matches the composer's default: the thread's
   * own provider when it can review, else the first provider that can.
   * Undefined means no provider can.
   */
  private async resolveAgentToolReviewBackend(
    threadBackend: AppServerBackendKind,
    requiresManaged: boolean,
  ): Promise<AppServerBackendKind | undefined> {
    if (!requiresManaged || threadBackend !== "codex") {
      try {
        this.assertReviewBackendSupported(threadBackend);
        return threadBackend;
      } catch {
        // Look for an installed managed reviewer.
      }
    }
    try {
      const methods = (await this.host().getClient("codex").getInitializeResult()).methods ?? [];
      if (buildCapabilities(methods, "codex").reviewRunner) return "codex";
    } catch (error) {
      backendRegistryLog.debug("codex reviewer lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      const acpReviewer = (await this.context.providers.acp.describeInstalledBackends()).find(
        (summary) =>
          summary.available
          && isAcpBackendId(summary.kind)
          && this.context.providers.acp.supportsManagedReview(summary.kind),
      );
      return acpReviewer?.kind;
    } catch (error) {
      backendRegistryLog.debug("ACP reviewer lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** Owner-side submission boundary. Caller snapshots are never authoritative. */
  async prepareReviewRequest(
    params: StartReviewRequest,
    trustedSnapshot = false,
    verifiedPr?: PrSummary,
  ): Promise<StartReviewRequest> {
    if (params.runMode === "claude-code-review") {
      const overlay = await this.context.stores.threads.getThreadOverlayState({
        backend: params.backend, threadId: params.threadId,
      });
      validateClaudeCodeReview({
        request: params,
        threadCwd: params.cwd
          ? await this.host().resolveThreadEnvironmentCwd(params.backend, params.threadId, overlay)
          : undefined,
        prs: overlay?.prs ?? [],
      });
      // Claude Code reads PRs at launch. A post-repair claim also needs
      // owner-verified identity and creation time before it can be queued.
      if (!verifiedPr) return params;
    }
    if (params.target.type !== "pullRequest" && params.target.type !== "pullRequests") return params;
    const overlay = await this.context.stores.threads.getThreadOverlayState({
      backend: params.backend, threadId: params.threadId,
    });
    const cwd = params.cwd?.trim() || await this.host().resolveThreadEnvironmentCwd(
      params.backend, params.threadId, overlay,
    );
    if (!cwd) throw new Error("Select a repository workspace for the pull request review.");
    const resolution = {
      cwd,
      prs: overlay?.prs ?? [],
      executionTarget: overlay?.codexEnvironmentRuntime?.executionTarget,
      trustedSnapshot,
      ...(verifiedPr ? { fetchPullRequest: async () => verifiedPr } : {}),
    };
    const target = params.target.type === "pullRequests"
      ? await resolvePullRequestSetReview({ ...resolution, target: params.target })
      : await resolvePullRequestReview({ ...resolution, target: params.target });
    return params.runMode === "claude-code-review" ? { ...params, target } : { ...params, cwd, target };
  }

  startPinnedManagedBranchReview(threadId: string, pin: PinnedManagedBranchReview): Promise<StartReviewResponse> {
    return this.startReview({
      backend: "codex", threadId, runMode: "pwragent-sub-agent", reviewBackend: "codex",
      afterReview: "wait", target: { type: "baseBranch", branch: pin.context.baseBranch },
    }, false, undefined, undefined, pin);
  }

  /**
   * Starts an isolated, read-only, private managed review for an ownerless PR
   * without attaching to or creating any implementation thread, without
   * checking out contributor code, and without enabling auto-fix/repairs.
   */
  async startPinnedPrivatePrReview(
    pin: PinnedPrivatePrReview,
  ): Promise<{ reviewThreadId: string; turnId: string }> {
    this.host().assertThreadOwnership();
    this.host().assertNotBootstrap("startPinnedPrivatePrReview");
    this.assertReviewBackendSupported("codex");
    const floor = validatePrivatePrReviewModelFloor({
      backend: "codex",
      model: pin.model,
      reasoningEffort: pin.reasoningEffort,
    });
    if (!floor.ok) {
      throw new Error(floor.reason);
    }

    const client = this.host().getClient("codex", "default");
    if (!buildCapabilities((await client.getInitializeResult()).methods ?? [], "codex").reviewRunner) {
      throw new Error("PwrAgent Sub Agent requires thread/start and turn/start support.");
    }
    const inheritedMcp = await client.readConfiguredMcpServerNames?.({ cwd: pin.context.repositoryPath });
    if (!inheritedMcp || inheritedMcp.length > 100 || inheritedMcp.some((name) => name.length > 256)) {
      throw new Error("Could not isolate the private PR reviewer from inherited MCP tools.");
    }

    const privateParentThreadId = `private-pr-review:${pin.id}`;
    const terminals = this.context.turnState.beginReviewStart({
      backend: "codex",
      threadId: privateParentThreadId,
    });
    const candidateLedger = localMemberRole() !== "contained";
    const dynamicTools = candidateLedger
      ? buildManagedReviewLedgerToolRouter(this.candidateLedger).buildDynamicToolSpecs()
      : [];
    const modeSettings = {
      approvalPolicy: "never" as const,
      sandbox: "read-only" as const,
      approvalsReviewer: undefined,
    };

    this.inFlightReviewStarts += 1;
    let reviewChildKey: string | undefined;
    let startedThreadId: string | undefined;
    let startingThreadKey: string | undefined;
    let startReservation: object | undefined;
    let reviewRecord: ReviewSubAgentRecord | undefined;
    let turnDispatchAttempted = false;
    let inlineTerminal: ReviewTerminal | undefined;
    try {
      const thread = await this.host().withArchiveWorkspaceWrite([pin.context.repositoryPath], async () =>
        await client.startThread({
          cwd: pin.context.repositoryPath,
          approvalPolicy: modeSettings.approvalPolicy,
          ephemeral: true,
          threadSource: "subagent" as CodexThreadSource,
          approvalsReviewer: modeSettings.approvalsReviewer,
          sandbox: modeSettings.sandbox,
          model: pin.model,
          reasoningEffort: pin.reasoningEffort,
          config: {
            ...buildCodexConnectionMcpConfig([], inheritedMcp, { isolateFromInherited: true }),
            notify: [],
            web_search: "disabled",
            features: { hooks: false, multi_agent: false, multi_agent_v2: false, enable_fanout: false },
          },
          ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
        }),
      );
      startedThreadId = thread.threadId;
      startingThreadKey = `codex\0${thread.threadId}`;
      this.startingPrivateReviewThreads.add(startingThreadKey);
      reviewChildKey = buildThreadIdentityKey("codex", thread.threadId);
      this.context.turnState.linkReviewChild(reviewChildKey, {
        parentBackend: "codex",
        parentThreadId: privateParentThreadId,
      });
      if (candidateLedger) {
        this.candidateLedger.armToolTurn({ backend: "codex", threadId: thread.threadId }, null, {
          cwd: pin.context.repositoryPath,
          worktreeRoot: pin.context.repositoryPath,
          exactVerdict: true,
        });
      }
      startReservation = this.context.turnState.reserveStart(thread.threadId, "worker");
      const target = buildPrivatePrReviewTarget({
        repository: pin.repository,
        prNumber: pin.prNumber,
        prUrl: pin.prUrl,
        mergeBaseOid: pin.context.baseCommit,
        headOid: pin.context.headCommit,
        isFork: pin.isFork,
      });
      const turn = await this.host().threadStarts.admit({ backend: "codex", threadId: thread.threadId }, async () => {
        // Validate the pinned head, ownerlessness, routing, and lease AFTER
        // turn admission so an intervening Git hold cannot dispatch a stale pin.
        await pin.beforeTurn();
        turnDispatchAttempted = true;
        return await client.startTurn({
          threadId: thread.threadId,
          input: [{ type: "text", text: buildManagedReviewPrompt(target, { candidateLedger }) }],
          cwd: pin.context.repositoryPath,
          approvalPolicy: modeSettings.approvalPolicy,
          approvalsReviewer: modeSettings.approvalsReviewer,
          sandbox: modeSettings.sandbox,
          model: pin.model,
          reasoningEffort: pin.reasoningEffort,
          onTerminalResult: ({ threadId: terminalThreadId, turn: terminalTurn }) => {
            const method = terminalTurn.status === "failed"
              ? "turn/failed"
              : terminalTurn.status === "interrupted"
                ? "turn/cancelled"
                : "turn/completed";
            inlineTerminal = {
              backend: "codex",
              threadId: terminalThreadId,
              turnId: terminalTurn.id,
              method,
              completedAt: Date.now(),
              ...(terminalTurn.error?.message ? { errorMessage: terminalTurn.error.message } : {}),
            };
          },
        });
      }, pin.context.repositoryPath);
      // Require turn-level observed metadata (never thread/start defaults, which
      // predate the review turn request and can mask missing turn metadata).
      const turnMeta = turn as { model?: unknown; reasoningEffort?: unknown; reasoning_effort?: unknown; effort?: unknown };
      const turnObservedModel = typeof turnMeta.model === "string" && turnMeta.model.trim()
        ? turnMeta.model.trim()
        : undefined;
      const turnObservedEffort = typeof turnMeta.reasoningEffort === "string" && turnMeta.reasoningEffort.trim()
        ? turnMeta.reasoningEffort.trim()
        : typeof turnMeta.reasoning_effort === "string" && turnMeta.reasoning_effort.trim()
          ? turnMeta.reasoning_effort.trim()
          : typeof turnMeta.effort === "string" && turnMeta.effort.trim()
            ? turnMeta.effort.trim()
            : undefined;
      if (turn.threadId !== thread.threadId) {
        const nextKey = buildThreadIdentityKey("codex", turn.threadId);
        this.context.turnState.unlinkReviewChild(reviewChildKey);
        this.candidateLedger.clearThread({ backend: "codex", threadId: thread.threadId });
        reviewChildKey = nextKey;
        this.context.turnState.linkReviewChild(reviewChildKey, {
          parentBackend: "codex",
          parentThreadId: privateParentThreadId,
        });
      }
      const child = { backend: "codex" as const, threadId: turn.threadId, turnId: turn.turnId };
      const reviewSubAgentKey = buildReviewSubAgentKey(child.backend, child.threadId, child.turnId);
      const earlyTerminal = this.context.turnState.reviewStartTerminal(terminals, reviewSubAgentKey) ?? inlineTerminal;
      if (!earlyTerminal) {
        if (!isPendingTurnId(child.threadId, child.turnId)) this.candidateLedger.confirmToolTurn(child);
        this.context.turnState.registerTurn(child);
        this.context.turnState.acceptExecution(child, "default");
      }
      reviewRecord = {
        backend: "codex",
        checkoutRoot: pin.context.repositoryPath,
        context: pin.context,
        createdAt: Date.now(),
        displayText: `Private review of ${pin.repository}#${pin.prNumber}`,
        mode: "managed",
        model: pin.model,
        reasoningEffort: pin.reasoningEffort,
        parentBackend: "codex",
        parentThreadId: privateParentThreadId,
        privatePrReview: pin,
        reviewThreadId: turn.threadId,
        task: `Private review of ${pin.repository}#${pin.prNumber}`,
        turnId: turn.turnId,
      };
      // Apply turn-level observations in arrival order so any earlier model or
      // effort deviation (including pre-ack reroutes) stays sticky through settlement.
      this.recordPrivateReviewObservation(reviewRecord, turnObservedModel, turnObservedEffort);
      const bufferedPrimary = this.takeBufferedPrivateReviewObservations("codex", thread.threadId, turn.turnId);
      for (const m of bufferedPrimary.models) this.recordPrivateReviewObservation(reviewRecord, m, undefined);
      for (const e of bufferedPrimary.efforts) this.recordPrivateReviewObservation(reviewRecord, undefined, e);
      if (turn.threadId !== thread.threadId) {
        const bufferedTurn = this.takeBufferedPrivateReviewObservations("codex", turn.threadId, turn.turnId);
        for (const m of bufferedTurn.models) this.recordPrivateReviewObservation(reviewRecord, m, undefined);
        for (const e of bufferedTurn.efforts) this.recordPrivateReviewObservation(reviewRecord, undefined, e);
      }
      if (earlyTerminal) {
        this.recordPrivateReviewObservation(
          reviewRecord,
          earlyTerminal.reportedModel,
          earlyTerminal.reportedReasoningEffort,
        );
      }
      this.context.turnState.activateReview(reviewRecord);
      const historyOrder = this.reviewSubAgentsByReviewTurn.get(reviewSubAgentKey)?.order ?? this.reviewSubAgentsByReviewTurn.size;
      this.reviewSubAgentsByReviewTurn.set(reviewSubAgentKey, { record: reviewRecord, order: historyOrder });
      const startedActualModel = reviewRecord.reportedModelMismatch ?? reviewRecord.reportedModel;
      const startedActualEffort = reviewRecord.reportedEffortMismatch ?? reviewRecord.reportedReasoningEffort;
      if (!isPendingTurnId(turn.threadId, turn.turnId)) {
        try {
          pin.onStarted(turn.threadId, turn.turnId, {
            actualBackend: "codex",
            ...(startedActualModel ? { actualModel: startedActualModel } : {}),
            ...(startedActualEffort ? { actualEffort: startedActualEffort } : {}),
          });
        } catch (error) {
          backendRegistryLog.warn("could not record private PR review start receipt", {
            error: String(error),
            turnId: turn.turnId,
          });
        }
      }
      if (earlyTerminal) {
        await this.settleReviewTerminal(earlyTerminal, reviewRecord, true);
      } else {
        this.notifyLiveReviewChanged(reviewRecord);
      }
      return { reviewThreadId: turn.threadId, turnId: turn.turnId };
    } catch (error) {
      if (!reviewRecord) {
        if (startedThreadId) {
          this.candidateLedger.clearThread({ backend: "codex", threadId: startedThreadId });
          if (!turnDispatchAttempted) {
            await client.discardUnusedThread?.({ threadId: startedThreadId }).catch(() => undefined);
          }
        }
        if (reviewChildKey) {
          this.context.turnState.unlinkReviewChild(reviewChildKey);
        }
      }
      throw error;
    } finally {
      if (startingThreadKey) {
        this.startingPrivateReviewThreads.delete(startingThreadKey);
      }
      if (startedThreadId) {
        this.clearBufferedPrivateReviewObservations("codex", startedThreadId);
      }
      if (startedThreadId && startReservation) {
        this.context.turnState.releaseStart(startedThreadId, startReservation);
      }
      this.inFlightReviewStarts = Math.max(0, this.inFlightReviewStarts - 1);
      this.context.turnState.endReviewStart(terminals);
    }
  }

  async startReview(
    params: StartReviewRequest,
    trustedSnapshot = false,
    turnAttribution?: ReturnType<typeof delegatedTurnAttribution>,
    agentAntigravityAccess?: AgentAntigravityReviewAccess,
    pinnedBranchReview?: PinnedManagedBranchReview,
    launch?: FactoryReviewLaunch,
    agentCallerExecutionMode?: ThreadExecutionMode,
  ): Promise<StartReviewResponse> {
    this.host().assertThreadOwnership();
    // Previously scheduled reviews can already have a longer instruction.
    if (!trustedSnapshot && reviewStepTooLong(params.continuation)) throw new Error(REVIEW_STEP_TOO_LONG);
    const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
    const ownsStartGuard = !pinnedBranchReview && !this.guardedDrainReviewRequests.has(params);
    // Pause queued turn drains across async review preparation so a concurrent
    // idle notification or queue drain cannot start a turn ahead of reserveStart.
    const resumeQueueDispatch = pinnedBranchReview
      ? undefined
      : this.host().threadTurnQueue?.suspendDispatch?.({ backend: params.backend, threadId: params.threadId });
    let startGuardOwner: object | undefined;
    if (ownsStartGuard) {
      if (
        this.activeReviewStartThreads.has(threadKey)
        || (this.host().threadTurnQueue?.hasDispatchInFlight?.({ backend: params.backend, threadId: params.threadId }) ?? false)
      ) {
        resumeQueueDispatch?.();
        throw new ThreadAlreadyActiveError(`Thread already has an active turn in progress: ${params.threadId}`);
      }
      startGuardOwner = {};
      this.activeReviewStartThreads.set(threadKey, startGuardOwner);
    }
    // Retain terminal evidence only for the lifetime of this start request.
    const terminals = this.context.turnState.beginReviewStart(params);
    // Armed before the start, so a review that lands at once still fixes.
    // Claude Code fixes with its own `--fix` in the review's turn, so a
    // second fix turn would only redo that work.
    const autoFix = getReviewAutoFixArming().starting(
      { backend: params.backend, threadId: params.threadId },
      // PR Late owns its bounded Auto-fix across restarts. Never arm a second
      // repair loop in the generic in-memory dispatcher for the same review.
      launch || params.messagingSource || params.runMode === "claude-code-review" ? "wait" : params.afterReview,
      params.continuation?.trim() || undefined,
      params.requestedBy,
    );
    try {
      const response = params.runMode === "claude-code-review"
        ? await this.startClaudeCodeReview(params)
        : await this.startReviewWithTerminalEvidence(
            params,
            terminals,
            trustedSnapshot,
            turnAttribution,
            agentAntigravityAccess,
            pinnedBranchReview,
            launch,
            agentCallerExecutionMode,
          );
      autoFix.accepted(response.turnId);
      if (!pinnedBranchReview) {
        this.rebindDeferredReviewStartsForStartedTurn({
          backend: params.backend,
          threadId: params.threadId,
          turnId: response.turnId,
        });
        // A provider can finish before acknowledging the start. The original
        // terminal ran before the rest of the FIFO knew which turn to follow.
        const terminal = this.context.turnState.reviewStartTerminal(terminals, buildReviewSubAgentKey(
          params.reviewBackend ?? params.backend, response.reviewThreadId, response.turnId,
        ));
        if (terminal) {
          const drain = this.guardedDrainReviewRequests.get(params);
          if (drain) drain.terminal = terminal.method;
          else await this.releaseEarlyReviewWaiters(params, response.turnId, terminal.method);
        }
      }
      return response;
    } catch (error) {
      autoFix.refused();
      throw error;
    } finally {
      this.releasePullRequestReviewStart(terminals);
      this.context.turnState.endReviewStart(terminals);
      if (startGuardOwner && this.activeReviewStartThreads.get(threadKey) === startGuardOwner) {
        this.activeReviewStartThreads.delete(threadKey);
      }
      resumeQueueDispatch?.();
      if (startGuardOwner) {
        this.flushPendingDeferredReviewDrain({ backend: params.backend, threadId: params.threadId }, threadKey);
      }
    }
  }

  /**
   * Claude Code's `/code-review`, sent as the Claude thread's own turn. Its
   * `ReportFindings` call lands in that turn, which is what Auto-fix matches.
   */
  private async startClaudeCodeReview(params: StartReviewRequest): Promise<StartReviewResponse> {
    this.host().assertNotBootstrap("startReview");
    await this.host().assertThreadNotLocked(params.backend, params.threadId);
    await this.host().ensureCheckoutAwake(params);
    const overlay = await this.context.stores.threads.getThreadOverlayState({
      backend: params.backend, threadId: params.threadId,
    });
    const command = await prepareClaudeCodeReview({
      // A request without an effort reviews at the thread's own effort, so a
      // medium thread is not reviewed at high.
      request: params.reasoningEffort
        ? params
        : { ...params, reasoningEffort: defaultClaudeCodeReviewLevel(overlay?.reasoningEffort) },
      threadCwd: await this.host().resolveThreadEnvironmentCwd(params.backend, params.threadId, overlay),
      prs: overlay?.prs ?? [],
      fix: params.afterReview === "auto-fix",
    });
    const started = await this.host().startTurn({
      backend: params.backend,
      threadId: params.threadId,
      input: [{ type: "text", text: command }],
      ...(params.messagingSource ? { messageOrigin: { kind: "pwragent", causalMessagingSource: params.messagingSource } } : {}),
    });
    backendRegistryLog.info("code review started", {
      mode: "claude-code-review", parentBackend: params.backend,
      parentThreadId: params.threadId, turnId: started.turnId,
    });
    return {
      backend: params.backend,
      threadId: params.threadId,
      reviewThreadId: params.threadId,
      turnId: started.turnId,
    };
  }

  private async startReviewWithTerminalEvidence(
    params: StartReviewRequest,
    terminals: ReviewStartOwner,
    trustedSnapshot: boolean,
    turnAttribution?: ReturnType<typeof delegatedTurnAttribution>,
    agentAntigravityAccess?: AgentAntigravityReviewAccess,
    pinnedBranchReview?: PinnedManagedBranchReview,
    launch?: FactoryReviewLaunch,
    agentCallerExecutionMode?: ThreadExecutionMode,
  ): Promise<StartReviewResponse> {
    this.host().assertNotBootstrap("startReview");
    await this.host().assertThreadNotLocked(params.backend, params.threadId);
    // Refused before anything fetches: no engine but Claude Code takes these.
    if (params.target.type === "branch" || params.target.type === "path") {
      throw new Error("A branch or path review runs only as Claude Code's /code-review.");
    }
    if (params.target.type === "pullRequests" && params.runMode === "codex-sub-agent") {
      throw new Error("PwrAgent Sub Agent is required for a review of several pull requests.");
    }
    // Ordinary reviews may wake a hibernated checkout. A pinned review requires an active workspace.
    if (!pinnedBranchReview) await this.host().ensureCheckoutAwake(params);
    params = await this.prepareReviewRequest(params, trustedSnapshot);
    const acpManagedMode =
      isAcpBackendId(params.backend)
      && this.context.providers.acp.supportsManagedReview(params.backend);
    if (isAcpBackendId(params.backend) && !acpManagedMode) {
      throw new Error("Selected backend does not support review/start");
    }
    // Presence of reviewBackend means the operator picked the reviewer
    // explicitly, which keeps the picked settings out of the parent thread's
    // overlay. A reviewBackend that *differs* from the thread's backend also
    // forces the managed path, because Codex's native review/start runs on the
    // thread's own provider and has no way to switch.
    const reviewerOverridden = Boolean(params.reviewBackend);
    const reviewBackend = params.reviewBackend ?? params.backend;
    const reviewBackendDiffers = reviewBackend !== params.backend;
    // Check the reviewer before anything reads its model catalog. A Claude
    // thread reviewing itself otherwise failed the model check against the
    // Codex catalog, which named the wrong problem.
    this.assertReviewBackendSupported(reviewBackend);
    // Automated/post-turn reviews (scheduled by an agent tool or Factory branch
    // review) must honor the target reviewer's automation policy. Direct
    // operator clicks (/review, To-Do Start review) omit both markers and pass.
    if (turnAttribution || pinnedBranchReview || launch) {
      const callerOrigin = pinnedBranchReview || launch ? "factory" : "review_agent";
      const reviewPolicy = evaluateDesktopProviderAutomationPolicy({
        provider: reviewBackend,
        callerOrigin,
      });
      if (reviewPolicy.decision === "require_human_dispatch") {
        backendRegistryLog.warn("blocked automated managed review targeting restricted provider", {
          callerOrigin,
          parentBackend: params.backend,
          parentThreadId: params.threadId,
          reviewBackend,
          reason: reviewPolicy.reason,
        });
        throw new ProviderAutomationRestrictedError(reviewPolicy);
      }
    }
    if (params.runMode !== undefined && ![
      "codex-sub-agent", "pwragent-sub-agent",
    ].includes(params.runMode)) {
      throw new Error("Unknown review run mode.");
    }
    if (params.runMode && params.delivery === "detached") {
      throw new Error("Explicit review modes do not support detached delivery.");
    }
    const pullRequestSet = params.target.type === "pullRequests";
    const requiresManaged = acpManagedMode || reviewBackendDiffers || pullRequestSet;
    if (requiresManaged && params.runMode && params.runMode !== "pwragent-sub-agent") {
      throw new Error("PwrAgent Sub Agent is required for ACP or cross-provider reviews.");
    }
    this.reservePullRequestReviewStart(params.target, terminals);
    let managedMode = requiresManaged || params.runMode === "pwragent-sub-agent";
    const reserveCodexReviewStart = params.backend === "codex";
    let reviewReservation: object | undefined;
    const acpReviewReservationKey = isAcpBackendId(params.backend)
      ? buildTurnStartReservationKey(params.backend, params.threadId)
      : undefined;
    if (launch) await launch.authorize();
    const queueDispatchInFlight = !pinnedBranchReview
      && (this.host().threadTurnQueue?.hasDispatchInFlight?.({ backend: params.backend, threadId: params.threadId }) ?? false);
    if (reserveCodexReviewStart) {
      if (queueDispatchInFlight || this.host().threadHasActiveTurn(params.threadId)) {
        throw new ThreadAlreadyActiveError(`Thread already has an active turn in progress: ${params.threadId}`);
      }
      reviewReservation = this.context.turnState.reserveStart(params.threadId, "review");
    } else if (acpReviewReservationKey) {
      if (queueDispatchInFlight || this.host().threadHasActiveTurn(params.threadId, params.backend)) {
        throw new ThreadAlreadyActiveError(`Thread already has an active turn in progress: ${params.threadId}`);
      }
      this.host().reservedAcpStartThreadKeys.add(acpReviewReservationKey);
    } else if (!pinnedBranchReview && (queueDispatchInFlight || this.host().threadHasActiveTurn(params.threadId, params.backend))) {
      throw new ThreadAlreadyActiveError(`Thread already has an active turn in progress: ${params.threadId}`);
    }
    let modelSettings: ModelSettings = {};
    let result: { threadId: string; reviewThreadId: string; turnId: string };
    let overlay: ThreadOverlayState | undefined;
    let cwd: string | undefined;
    let checkoutRoot: string | undefined;
    let codexEnvironmentRuntime: CodexThreadEnvironmentRuntime | undefined;
    let reviewContext: AppServerReviewContext | undefined;
    let legacyTokenMiserEnabled = false;
    let codexTokenMiserEnabled = false;
    this.inFlightReviewStarts += 1;
    try {
      if (params.backend === "codex" && !pinnedBranchReview) {
        await this.host().flushQueuedAgentChange(params.threadId, true);
        await this.host().flushQueuedExecutionModeIfPresent(params.threadId);
      }
      overlay = !pinnedBranchReview && (managedMode || params.backend === "codex")
        ? await this.context.stores.threads.getThreadOverlayState({
            backend: params.backend,
            threadId: params.threadId,
          })
        : undefined;
      // Codex's review/start has no access program, so a Daybreak review needs
      // the managed reviewer's own turn. Only a review that names both is
      // refused: a queued review can start after its thread turned Daybreak on.
      const cyberAccessProgram = pinnedBranchReview
        ? undefined
        : await this.resolveReviewCyberProgram(params, reviewBackend, overlay);
      if (isDaybreak(cyberAccessProgram) && !managedMode) {
        if (params.runMode && params.cyberAccessProgram) {
          throw new Error("Codex Sub Agent reviews cannot use Daybreak. Select PwrAgent Sub Agent, or turn Daybreak off for this review.");
        }
        managedMode = true;
      }
      if (reviewBackend === "codex" && !pinnedBranchReview) {
        const threadOverride = params.backend === "codex" ? overlay?.tokenMiserEnabled : undefined;
        legacyTokenMiserEnabled = this.host().resolveTokenMiserEnabledForOverride(threadOverride);
        codexTokenMiserEnabled = legacyTokenMiserEnabled
          || this.host().resolveCodexTokenMiserEnabledForOverride(threadOverride);
        if (codexTokenMiserEnabled) {
          await this.host().prepareTokenMiserRuntime();
        }
      }
      if (pinnedBranchReview) {
        reviewContext = pinnedBranchReview.context;
        cwd = checkoutRoot = reviewContext.workspacePath;
      } else if (params.backend === "codex") {
        codexEnvironmentRuntime = overlay?.codexEnvironmentRuntime;
        const threadCwd = await this.host().resolveThreadEnvironmentCwd(
          params.backend,
          params.threadId,
          overlay,
        );
        const requestedCwd = params.cwd?.trim();
        cwd = requestedCwd || threadCwd;
        const normalizedRequestedCwd = normalizeLinkedDirectoryIdentityPath(
          requestedCwd,
        );
        const normalizedThreadCwd = normalizeLinkedDirectoryIdentityPath(
          threadCwd,
        );
        const usesSelectedSecondaryWorkspace = Boolean(
          normalizedRequestedCwd
          && normalizedRequestedCwd !== normalizedThreadCwd,
        );
        // Codex review/start has no cwd field. When the operator selects a
        // linked project other than the parent thread's workspace, start the
        // review as a managed child so both thread/start and turn/start are
        // explicitly rooted in the selected project.
        if (usesSelectedSecondaryWorkspace && params.runMode && params.runMode !== "pwragent-sub-agent") {
          throw new Error("PwrAgent Sub Agent is required for a secondary workspace.");
        }
        if (usesSelectedSecondaryWorkspace && !managedMode && params.target.type === "pullRequest") {
          throw new Error("Native pull request review must run in the thread's own workspace. Select a PwrAgent-managed reviewer for another linked project.");
        }
        managedMode ||= usesSelectedSecondaryWorkspace;
        if (
          usesSelectedSecondaryWorkspace
          && codexEnvironmentRuntime?.executionTarget !== "remote"
        ) {
          // A persisted local environment can contain cwd-specific PATH or
          // VIRTUAL_ENV hydration from the parent workspace. Remote runtimes
          // must retain their environment ID so Codex routes the selected cwd
          // to the same host.
          codexEnvironmentRuntime = undefined;
        }
      } else if (managedMode) {
        // A managed reviewer runs in a new thread, so it needs the parent's
        // directory. Without it a Codex review of a Claude thread ran in
        // whatever directory Codex itself started in.
        cwd =
          params.cwd?.trim()
          || await this.host().resolveThreadEnvironmentCwd(
            params.backend,
            params.threadId,
            overlay,
          );
      }
      if (!pinnedBranchReview) {
        await assertReviewWorkspaceMatchesAttachedPullRequest({
          cwd,
          executionTarget: codexEnvironmentRuntime?.executionTarget,
          prs: overlay?.prs,
          target: params.target,
        });
        await refreshReviewBaseBranch({
          cwd,
          executionTarget: codexEnvironmentRuntime?.executionTarget,
          target: params.target,
        });
        [reviewContext, checkoutRoot] = await Promise.all([
          this.resolveReviewContext({
            backend: params.backend,
            cwd,
            executionTarget: codexEnvironmentRuntime?.executionTarget,
            overlay,
            target: params.target,
            threadId: params.threadId,
          }),
          managedMode && (reviewBackendDiffers || codexEnvironmentRuntime?.executionTarget !== "remote")
            ? resolveLocalReviewWorktreeRoot(cwd)
            : undefined,
        ]);
      }
      // A review on another provider cannot inherit the parent thread's model
      // settings — that model belongs to a different catalog. Fall back to the
      // review backend's own defaults instead of carrying gpt-5.6-sol onto a
      // Grok review. On the same backend, inherit overlay defaults whenever
      // running managed or overriding a subset of settings (e.g. reasoningEffort
      // without model) so Codex does not silently switch to its default model.
      const hasExplicitTierOverride = params.serviceTier !== undefined;
      const hasExplicitFastOverride = params.fastMode !== undefined;
      const requestedModelSettings: ModelSettings = reviewBackendDiffers || launch
        ? {
            model: params.model,
            reasoningEffort: params.reasoningEffort,
            serviceTier: params.serviceTier,
            fastMode: params.fastMode,
          }
        : managedMode || hasExplicitModelSettings(params)
          ? {
              model: params.model ?? overlay?.model,
              reasoningEffort: params.reasoningEffort ?? overlay?.reasoningEffort,
              serviceTier: hasExplicitTierOverride
                ? params.serviceTier
                : hasExplicitFastOverride
                  ? undefined
                  : (overlay?.serviceTier ?? undefined),
              fastMode: hasExplicitFastOverride
                ? params.fastMode
                : hasExplicitTierOverride
                  ? undefined
                  : overlay?.fastMode,
            }
          : {};
      if (managedMode && cyberAccessProgram) requestedModelSettings.cyberAccessProgram = cyberAccessProgram;
      modelSettings = hasExplicitModelSettings(requestedModelSettings)
        ? await this.resolveReviewModelSettings(
            reviewBackend,
            requestedModelSettings,
          )
        : {};

      if (managedMode) {
        this.assertReviewBackendSupported(reviewBackend);
        if (reviewBackend === "codex") {
          const client = this.host().getClient("codex");
          if (!buildCapabilities((await client.getInitializeResult()).methods ?? [], "codex").reviewRunner) {
            throw new Error("PwrAgent Sub Agent requires thread/start and turn/start support.");
          }
        }
      }

      const startWithClient = async (
        client: BackendClient,
      ): Promise<{ threadId: string; reviewThreadId: string; turnId: string }> => {
        if (!client.startReview || !buildCapabilities(
          (await client.getInitializeResult()).methods ?? [], "codex",
        ).reviewCodexSubAgent) {
          throw new Error("Selected backend does not support review/start");
        }
        const tokenMiserConfig =
          await this.host().buildSupportedCodexTokenMiserConfig({
            client,
            enabled: legacyTokenMiserEnabled,
            automaticEnabled: codexTokenMiserEnabled,
          });
        const dynamicTools =
          await this.host().buildSupportedCodexDynamicToolsRefresh({
            client,
            threadId: params.threadId,
            tokenMiserEnabled: codexTokenMiserEnabled,
            codexAgentToolsMcp: overlay?.codexAgentToolsMcp,
          });
        const agentToolsMcpConfig = overlay?.codexAgentToolsMcp
          ? await this.host().buildCodexAgentToolsMcpConfigForThread(params.threadId, codexTokenMiserEnabled, overlay)
          : undefined;
        const config = mergeCodexThreadConfigs(tokenMiserConfig, agentToolsMcpConfig);
        const startReview = client.startReview.bind(client);
        // A native review runs in the thread's checkout; it waits while a Git
        // action in another thread sharing that checkout holds it.
        return await this.host().threadStarts.admit({ backend: params.backend, threadId: params.threadId }, async () => await startReview({
          threadId: params.threadId,
          target: params.target,
          delivery: params.delivery ?? "inline",
          ...modelSettings,
          ...(cwd ? { cwd } : {}),
          ...(codexEnvironmentRuntime
            ? { codexEnvironmentRuntime }
            : {}),
          ...(config ? { config } : {}),
          ...(agentToolsMcpConfig ? { requireThreadResume: true } : {}),
          ...(dynamicTools !== undefined ? { dynamicTools } : {}),
        }), cwd);
      };

      let factoryPin: FactoryTurnPin | undefined;
      if (launch) {
        if (params.runMode !== "pwragent-sub-agent" || params.afterReview !== "auto-fix"
          || params.target.type !== "baseBranch" || params.target.branch !== launch.baseOid
          || !params.cwd || reviewContext?.workspacePath !== params.cwd || reviewContext.headCommit !== launch.headOid
          || reviewContext.baseBranch !== launch.baseOid || !reviewContext.baseCommit
          || !params.model || modelSettings.model !== params.model
          || (params.reasoningEffort && modelSettings.reasoningEffort !== params.reasoningEffort)) {
          throw new Error("Factory review workspace, model or revision changed before launch.");
        }
        const reservation = reviewReservation ? factoryReservation(
          "review", launch.claimId, reviewReservation,
          () => this.context.turnState.codex(params.threadId),
          () => this.host().threadTurnQueue.hasDispatchInFlight(params)
            || this.host().threadTurnQueue.getQueuedEntries(params).length > 0,
        ) : undefined;
        await authorizeFactoryStart(launch, reservation);
        const thread = { backend: params.backend, threadId: params.threadId };
        const reviews = this.host().threadTodoHandler?.reviews?.list(thread, "all") ?? [];
        // Factory pins baseBranch to the requested delivery tip. The merge
        // base (baseCommit) can stay unchanged when that tip advances.
        const sameBase = reviews.filter((review) => review.context?.baseBranch === launch.baseOid);
        if (isTargetCoveredByRecordedReviews({ target: { type: "commit", sha: launch.headOid, title: null } }, sameBase)) {
          throw new FactoryReviewRefused("already_reviewed");
        }
        const refused = this.context.stores.reviews.claimAgentReview({
          ...thread, turnId: launch.investigationTurnId, diff: JSON.stringify([params.cwd, launch.baseOid, launch.headOid]),
        });
        if (refused) throw new FactoryReviewRefused(refused);
        factoryPin = {
          worktreePath: params.cwd, model: params.model, reasoningEffort: params.reasoningEffort,
          authorize: async () => {
            await authorizeFactoryStart(launch, reservation);
            assertDesktopProviderAutomationAllowed({ provider: reviewBackend, callerOrigin: "factory" });
          },
          submitting: () => launch.submitting?.(),
        };
      }
      result = managedMode
        ? await this.startManagedReviewChild({
            agentAntigravityAccess,
            agentCallerExecutionMode,
            turnAttribution,
            backend: reviewBackend,
            checkoutRoot,
            cwd,
            // The parent thread's persisted Codex environment only describes
            // its own provider's runtime; a cross-provider review must not
            // inherit it.
            ...(reviewBackendDiffers ? {} : { codexEnvironmentRuntime }),
            modelSettings,
            overlay,
            parentBackend: params.backend,
            parentThreadId: params.threadId,
            pinnedBranchReview,
            factoryPin,
            target: launch ? committedRangeTarget(reviewContext!.baseCommit!, launch.headOid) : params.target,
            terminals,
            tokenMiserEnabled: legacyTokenMiserEnabled,
            codexTokenMiserEnabled,
          })
        : params.backend === "codex"
          ? await this.host().withCodexThreadClient(params.threadId, startWithClient)
          : await startWithClient(this.host().getClient(params.backend));
    } catch (error) {
      this.inFlightReviewStarts = Math.max(0, this.inFlightReviewStarts - 1);
      if (reserveCodexReviewStart) {
        this.context.turnState.releaseStart(params.threadId, reviewReservation);
      }
      if (acpReviewReservationKey) {
        this.host().reservedAcpStartThreadKeys.delete(acpReviewReservationKey);
      }
      throw error;
    }

    const inlineNativeCodexReview = params.backend === "codex" && !managedMode
      && (!result.reviewThreadId || result.reviewThreadId === result.threadId);
    if (params.backend === "codex") {
      try {
        const reviewThreadId = managedMode
          ? result.threadId
          : result.reviewThreadId || result.threadId;
        // Codex review/start returns the real review turn id, but current
        // Codex builds can also emit a lone, mismatched turn/started for the
        // same thread. Treat the returned review turn as active so queued
        // turns cannot release in parallel and so the matching terminal
        // review notification clears the active state.
        const activeTurnMode = inlineNativeCodexReview
          ? undefined
          : await this.host().resolveCodexThreadExecutionModeForActiveTurn(reviewThreadId);
        if (!managedMode) {
          const startedTurn = this.host().getActiveTurnForThread({
            backend: "codex",
            threadId: reviewThreadId,
          });
          // A started notification owns its key before its mode read returns.
          // Retain that inner turn too, so an early outer terminal retires it.
          const startedTurnId = startedTurn?.turnId ?? this.context.turnState.pendingStartedTurnId(reviewThreadId) ?? Array.from(this.context.turnState.registeredTurnKeys())
            .map(parseActiveTurnKey)
            .find((turn) => turn?.backend === "codex"
              && turn.threadId === reviewThreadId
              && !turn.turnId.startsWith("pending:"))?.turnId;
          if (startedTurnId && startedTurnId !== result.turnId) {
            this.context.turnState.setReviewInterrupt(
              { threadId: reviewThreadId, turnId: result.turnId },
              startedTurnId,
            );
            this.recordReviewTurnAlias({
              backend: "codex",
              reviewThreadId,
              outerTurnId: result.turnId,
              innerTurnId: startedTurnId,
            });
          }
        }
        this.context.turnState.registerTurn(
          { backend: params.backend, threadId: reviewThreadId, turnId: result.turnId },
        );
        if (activeTurnMode !== undefined) {
          this.context.turnState.acceptExecution(
            { threadId: reviewThreadId, turnId: result.turnId },
            activeTurnMode,
          );
        }
        this.context.turnState.markReview(
          { threadId: reviewThreadId, turnId: result.turnId },
        );
      } catch (error) {
        this.inFlightReviewStarts = Math.max(0, this.inFlightReviewStarts - 1);
        this.context.turnState.releaseStart(params.threadId, reviewReservation);
        throw error;
      }
    } else if (acpReviewReservationKey) {
      this.host().reservedAcpStartThreadKeys.delete(acpReviewReservationKey);
    }
    // Native review/start inherits the thread settings when no override was
    // sent. Freeze them on this attempt without issuing a settings update.
    // A managed child can use a different provider or its own defaults.
    // Resolution can intentionally clear effort for a non-reasoning model.
    const { model, reasoningEffort } = managedMode || hasExplicitModelSettings(params)
      ? modelSettings
      : overlay ?? {};
    const reviewSubAgentRecord: ReviewSubAgentRecord = {
      backend: reviewBackend,
      ...(checkoutRoot ? { checkoutRoot } : {}),
      createdAt: Date.now(),
      displayText: reviewTaskLabel(params.target),
      ...(modelSettings.fastMode !== undefined ? { fastMode: modelSettings.fastMode } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      mode: managedMode ? "managed" : "native",
      ...(reviewContext ? { context: reviewContext } : {}),
      parentBackend: params.backend,
      parentThreadId: result.threadId,
      ...(pinnedBranchReview ? { pinnedBranchReview } : {}),
      ...(launch ? { factoryLaunchId: launch.claimId } : {}),
      reviewThreadId: result.reviewThreadId || result.threadId,
      ...(modelSettings.serviceTier ? { serviceTier: modelSettings.serviceTier } : {}),
      task: reviewTaskLabel(params.target),
      turnId: result.turnId,
    };
    const reviewSubAgentKey = buildReviewSubAgentKey(
      reviewSubAgentRecord.backend,
      reviewSubAgentRecord.reviewThreadId,
      reviewSubAgentRecord.turnId,
    );
    const earlyTerminal = this.context.turnState.reviewStartTerminal(terminals, reviewSubAgentKey);
    this.context.turnState.activateReview(reviewSubAgentRecord);
    const historyOrder = this.reviewSubAgentsByReviewTurn.get(reviewSubAgentKey)?.order ?? this.reviewSubAgentsByReviewTurn.size;
    this.reviewSubAgentsByReviewTurn.set(reviewSubAgentKey, { record: reviewSubAgentRecord, order: historyOrder });
    try {
      await this.host().onReviewSubAgentActivated?.(reviewSubAgentRecord);
    } finally {
      this.inFlightReviewStarts = Math.max(0, this.inFlightReviewStarts - 1);
    }
    this.releasePullRequestReviewStart(terminals);
    if (reserveCodexReviewStart) {
      this.context.turnState.releaseStart(params.threadId, reviewReservation);
    }
    if (earlyTerminal) {
      // Retire the registered turn before yielding. Early managed terminals
      // still publish the start and outcome to the parent in that order.
      await this.settleReviewTerminal(earlyTerminal, reviewSubAgentRecord, true);
      if (!managedMode) {
        this.clearNativeReviewActiveTurns(reviewSubAgentRecord);
        await this.releaseNativeReviewParent(reviewSubAgentRecord, earlyTerminal);
      }
    } else {
      this.notifyLiveReviewChanged(reviewSubAgentRecord);
      if (inlineNativeCodexReview) {
        // Publish inline review ownership before the mode read can yield.
        // A terminal received during the read can then retire both IDs, and
        // a late mode result must not restore that retired registration.
        const turn = { threadId: result.threadId, turnId: result.turnId };
        const registration = this.context.turnState.registration(turn);
        const mode = await this.host().resolveCodexThreadExecutionModeForActiveTurn(turn.threadId).catch((error) => {
          backendRegistryLog.warn("could not refresh execution mode for accepted Codex review", {
            threadId: turn.threadId, turnId: turn.turnId, error: String(error),
          });
          return overlay?.executionMode ?? "default";
        });
        if (registration !== undefined) this.context.turnState.resolveExecution(turn, registration, mode);
      }
      if (this.context.turnState.liveReviewRecords().get(reviewSubAgentKey) === reviewSubAgentRecord) {
        await this.persistReviewSubAgent(reviewSubAgentRecord);
      }
    }
    backendRegistryLog.info("code review started", {
      mode: reviewSubAgentRecord.mode,
      parentBackend: reviewSubAgentRecord.parentBackend,
      parentThreadId: reviewSubAgentRecord.parentThreadId,
      reviewBackend: reviewSubAgentRecord.backend,
      reviewThreadId: reviewSubAgentRecord.reviewThreadId,
      turnId: reviewSubAgentRecord.turnId,
    });
    if (managedMode && this.activeReviewSubAgentRecords.get(reviewSubAgentKey) === reviewSubAgentRecord) {
      await this.emitManagedReviewStarted(reviewSubAgentRecord);
    }
    // An explicitly picked reviewer applies to this review only. Persisting it
    // would repoint the whole thread — one Grok review would leave the thread
    // answering as Grok afterwards.
    // Cyber access is always this review's own; only the operator changes the thread's.
    const { cyberAccessProgram: _reviewAccess, ...threadSettings } = modelSettings;
    if (!launch && !reviewerOverridden && hasExplicitModelSettings(threadSettings)) {
      await this.context.stores.threads.setThreadModelSettings({
        backend: params.backend,
        threadId: result.threadId,
        ...threadSettings,
      });
    }

    return {
      backend: params.backend,
      threadId: result.threadId,
      reviewThreadId: result.reviewThreadId,
      turnId: result.turnId,
    };
  }

  private async startManagedReviewChild(params: {
    agentAntigravityAccess?: AgentAntigravityReviewAccess;
    agentCallerExecutionMode?: ThreadExecutionMode;
    turnAttribution?: ReturnType<typeof delegatedTurnAttribution>;
    /** Backend that runs the review — the reviewer override when set. */
    backend: AppServerBackendKind;
    checkoutRoot?: string;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    cwd?: string;
    modelSettings: ModelSettings;
    overlay?: ThreadOverlayState;
    /** Backend the reviewed thread itself lives on. */
    parentBackend: AppServerBackendKind;
    parentThreadId: string;
    pinnedBranchReview?: PinnedManagedBranchReview;
    factoryPin?: FactoryTurnPin;
    target: StartReviewRequest["target"];
    terminals: ReviewStartOwner;
    tokenMiserEnabled: boolean;
    codexTokenMiserEnabled?: boolean;
  }): Promise<{ threadId: string; reviewThreadId: string; turnId: string }> {
    // Only a same-provider review can inherit the parent's live session state;
    // another provider's agent runtime and execution mode do not transfer.
    const inheritsParentSession = params.backend === params.parentBackend;
    if (isAcpBackendId(params.backend)) {
      const parentSession = inheritsParentSession
        ? this.context.providers.acp.getSession(params.backend, params.parentThreadId)
        : undefined;
      const runtimeCapabilities = this.context.providers.acp.getInstalledAgent(params.backend)
        ?.runtimeCapabilities;
      let acpRuntime = managedReviewAcpRuntime({
        backend: params.backend,
        parentRuntime: parentSession?.acpRuntime,
        runtimeCapabilities,
      });
      let cachedCurrentParentMode: ThreadExecutionMode | undefined;
      const resolveCurrentParentMode = async (): Promise<ThreadExecutionMode> => {
        if (cachedCurrentParentMode !== undefined) {
          return cachedCurrentParentMode;
        }
        cachedCurrentParentMode =
          typeof this.host().resolveAgentCallerExecutionMode === "function"
            ? await this.host().resolveAgentCallerExecutionMode({
                backend: params.parentBackend,
                threadId: params.parentThreadId,
                overlay: params.overlay,
              })
            : this.host().resolveHandoffSourceExecutionMode
              ? await this.host().resolveHandoffSourceExecutionMode!({
                  backend: params.parentBackend,
                  threadId: params.parentThreadId,
                  overlay: params.overlay,
                })
              : parentSession?.executionMode ?? params.overlay?.executionMode ?? "default";
        return cachedCurrentParentMode;
      };
      let rawInheritedExecutionMode =
        (inheritsParentSession
          && params.backend !== "acp:antigravity"
          && params.backend !== "acp:grok"
          ? params.overlay?.executionMode
          : undefined)
        ?? parentSession?.executionMode
        ?? (!inheritsParentSession && params.backend === "acp:grok"
          ? await (async () => {
              const currentParentMode = await resolveCurrentParentMode();
              const parentMode = params.agentCallerExecutionMode !== undefined
                ? lowerThreadExecutionMode(currentParentMode, params.agentCallerExecutionMode)
                : currentParentMode;
              // Cross-provider managed reviews never escalate to Full Access,
              // matching Antigravity's rule; Grok inherits Auto when the parent
              // runs at Auto or Full Access.
              return parentMode === "auto" || parentMode === "full-access"
                ? "auto"
                : "default";
            })()
          : undefined)
        ?? "default";
      let grokMaxExecutionMode: ThreadExecutionMode | undefined;
      if (
        params.backend === "acp:grok"
        && (params.agentCallerExecutionMode !== undefined || !inheritsParentSession)
      ) {
        const currentParentMode = await resolveCurrentParentMode();
        const grokCeiling = params.agentCallerExecutionMode !== undefined
          ? lowerThreadExecutionMode(currentParentMode, params.agentCallerExecutionMode)
          : currentParentMode;
        const maxGrokMode: ThreadExecutionMode = inheritsParentSession
          ? grokCeiling
          : grokCeiling === "full-access"
            ? "auto"
            : grokCeiling;
        grokMaxExecutionMode = maxGrokMode;
        rawInheritedExecutionMode = lowerThreadExecutionMode(
          rawInheritedExecutionMode,
          maxGrokMode,
        );
        const effectivePermissionMode =
          acpRuntime?.configValues?.[ACP_PERMISSION_MODE_OPTION_ID]
          ?? findAcpPermissionModeConfigOption(runtimeCapabilities)?.currentValue;
        const effectivePermissionLevel = acpNativeModeRequiredExecutionMode(effectivePermissionMode);
        if (
          effectivePermissionMode !== undefined
          && (effectivePermissionLevel === undefined
            || threadExecutionModeExceeds(effectivePermissionLevel, maxGrokMode))
        ) {
          const clampedNative = acpNativeAccessMode(runtimeCapabilities, maxGrokMode);
          const clampedValue =
            clampedNative?.runtime.configValues?.[ACP_PERMISSION_MODE_OPTION_ID]
            ?? (maxGrokMode === "full-access" ? "yolo" : maxGrokMode);
          acpRuntime = applyProviderAccessAcpOptionToRuntime(acpRuntime, {
            source: "configOption",
            optionId: ACP_PERMISSION_MODE_OPTION_ID,
            value: clampedValue,
          });
        }
      }
      const inheritedExecutionMode =
        rawInheritedExecutionMode === "auto" && params.backend !== "acp:grok"
          ? "default"
          : rawInheritedExecutionMode;
      const agentCanInheritFullAccess = params.agentAntigravityAccess?.fullAccess
        && parentSession?.antigravityFullAccessConfirmed === true && inheritedExecutionMode === "full-access";
      const executionMode = params.agentAntigravityAccess && !agentCanInheritFullAccess
        ? "default" : inheritedExecutionMode;
      const thread = await this.host().startAcpSession({
        backend: params.backend,
        cwd: params.cwd,
        executionMode,
        ...(grokMaxExecutionMode !== undefined
          ? {
              rejectExecutionModePromotion: true as const,
              maxExecutionMode: grokMaxExecutionMode,
            }
          : {}),
        acpRuntime,
        // The replay re-selects the parent's model, so it carries the parent's
        // level. The review's level belongs to the review's model, and the
        // turn below applies the two together.
        reasoningEffort: acpRuntime?.reasoningEffort,
        hidden: true,
        managedReview: true,
      });
      const candidateLedger = thread.managedReviewLedgerAvailable === true;
      const antigravityCommands = params.backend === "acp:antigravity" && thread.executionMode !== "full-access"
        ? antigravityReviewCommands(this.context.providers.acp.getSession(params.backend, thread.threadId)?.acpRuntime)
        : undefined;
      const backend = params.backend;
      try {
        const turn = await this.host().threadStarts.admit({ backend, threadId: thread.threadId }, async () => await this.host().startAcpTurn({
          backend,
          threadId: thread.threadId,
          factoryPin: params.factoryPin,
          input: [{
            type: "text",
            text: buildManagedReviewPrompt(params.target, {
              candidateLedger,
              pinnedPatchFile: params.agentAntigravityAccess?.pinnedPatchFile,
              antigravityCommands,
            }),
          }],
          model: params.modelSettings.model,
          reasoningEffort: params.modelSettings.reasoningEffort,
          ...(candidateLedger ? { managedReviewLedger: true } : {}),
        }), params.cwd);
        return {
          threadId: params.parentThreadId,
          reviewThreadId: turn.threadId,
          turnId: turn.turnId,
        };
      } catch (error) {
        this.context.providers.acp.retireManagedReviewSession(params.backend, thread.threadId);
        this.candidateLedger.clearThread({
          backend: params.backend,
          threadId: thread.threadId,
        });
        throw error;
      }
    }

    const pin = params.pinnedBranchReview;
    const executionMode = pin ? "default" : inheritsParentSession
      ? params.overlay?.executionMode
        ?? await this.host().resolveCodexThreadExecutionModeForActiveTurn(
          params.parentThreadId,
        )
      : params.overlay?.executionMode ?? "default";
    const modeSettings = pin ? { approvalPolicy: "never" as const, sandbox: "read-only" as const, approvalsReviewer: undefined }
      : executionModeSettings(executionMode);
    const client = this.host().getClient("codex", executionMode);
    const inheritedMcp = pin ? await client.readConfiguredMcpServerNames?.({ cwd: params.cwd }) : undefined;
    if (pin && (!inheritedMcp || inheritedMcp.length > 100 || inheritedMcp.some((name) => name.length > 256))) {
      throw new Error("Could not isolate the branch reviewer from inherited MCP tools.");
    }
    const tokenMiserConfig = await this.host().buildSupportedCodexTokenMiserConfig({
      client,
      enabled: params.tokenMiserEnabled,
      automaticEnabled: params.codexTokenMiserEnabled,
    });
    const pwrdrvrTokenMiser =
      await this.host().buildSupportedPwrdrvrTokenMiserActivation({
        client,
        enabled: params.tokenMiserEnabled,
      });
    const tokenMiserDynamicTools = (params.codexTokenMiserEnabled ?? params.tokenMiserEnabled)
      ? buildCodexTokenMiserDynamicToolSpecs(this.host().tokenMiserStore, this.host().tokenMiserService?.focused)
      : [];
    const candidateLedger = localMemberRole() !== "contained";
    const reviewLedgerDynamicTools = candidateLedger
      ? buildManagedReviewLedgerToolRouter(this.candidateLedger).buildDynamicToolSpecs()
      : [];
    const dynamicTools = mergeCodexDynamicToolSpecs([
      ...tokenMiserDynamicTools,
      ...reviewLedgerDynamicTools,
    ]);
    const thread = await this.host().withArchiveWorkspaceWrite(params.cwd ? [params.cwd] : [], async () => await client.startThread({
      ...(params.cwd ? { cwd: params.cwd } : {}),
      approvalPolicy: modeSettings.approvalPolicy,
      // Do not persist managed workers in the shared Codex history: other
      // profiles and the Codex app cannot rely on our local navigation filter.
      // Progress, results, and usage remain on the parent's sub-agent record.
      ephemeral: true,
      threadSource: "subagent" as CodexThreadSource,
      approvalsReviewer: modeSettings.approvalsReviewer,
      sandbox: modeSettings.sandbox,
      ...params.modelSettings,
      ...(params.codexEnvironmentRuntime
        ? { codexEnvironmentRuntime: params.codexEnvironmentRuntime }
        : {}),
      ...(pin ? { config: {
        ...buildCodexConnectionMcpConfig([], inheritedMcp, { isolateFromInherited: true }),
        notify: [], web_search: "disabled",
        features: { hooks: false, multi_agent: false, multi_agent_v2: false, enable_fanout: false },
      } } : tokenMiserConfig ? { config: tokenMiserConfig } : {}),
      ...(pwrdrvrTokenMiser ? { pwrdrvrTokenMiser } : {}),
      ...(dynamicTools.length > 0
        ? { dynamicTools }
        : {}),
    }));
    let managedReviewChildKey = buildThreadIdentityKey(
      "codex",
      thread.threadId,
    );
    this.context.turnState.linkReviewChild(managedReviewChildKey, {
      parentBackend: params.parentBackend,
      parentThreadId: params.parentThreadId,
    });
    if (candidateLedger) {
      this.candidateLedger.armToolTurn({ backend: "codex", threadId: thread.threadId }, null, {
        cwd: params.cwd,
        worktreeRoot: params.checkoutRoot,
        ...(pin || params.factoryPin ? { exactVerdict: true } : {}),
      });
    }
    const startReservation = this.context.turnState.reserveStart(thread.threadId, "worker");
    try {
      if (pin) await pin.beforeTurn();
      const target = pin ? committedRangeTarget(pin.context.baseCommit, pin.context.headCommit) : params.target;
      const start = () => client.startTurn({
        ...params.turnAttribution,
        threadId: thread.threadId,
        input: [{
          type: "text",
          text: buildManagedReviewPrompt(target, { candidateLedger }),
        }],
        ...(params.cwd ? { cwd: params.cwd } : {}),
        approvalPolicy: modeSettings.approvalPolicy,
        approvalsReviewer: modeSettings.approvalsReviewer,
        sandbox: modeSettings.sandbox,
        ...params.modelSettings,
        ...(params.codexEnvironmentRuntime
          ? { codexEnvironmentRuntime: params.codexEnvironmentRuntime }
          : {}),
        // The complete tool catalog and environment were installed by
        // thread/start above. Re-sending dynamicTools here asks the client to
        // resume this ephemeral worker, which has no persisted rollout.
        ...(pwrdrvrTokenMiser !== undefined ? { pwrdrvrTokenMiser } : {}),
      });
      const turn = await this.host().threadStarts.admit({ backend: "codex", threadId: thread.threadId }, async () => {
        if (params.factoryPin) await assertFactoryTurnPin(params.factoryPin, params.modelSettings, params.cwd);
        return await start();
      }, params.cwd);
      if (pin && !isPendingTurnId(turn.threadId, turn.turnId)) {
        this.observePinnedBranchReview(pin, turn.threadId, turn.turnId);
      }
      const startedReviewChildKey = buildThreadIdentityKey(
        "codex",
        turn.threadId,
      );
      if (startedReviewChildKey !== managedReviewChildKey) {
        const parent = this.context.turnState.reviewChildParent(
          managedReviewChildKey,
        );
        this.context.turnState.unlinkReviewChild(managedReviewChildKey);
        this.candidateLedger.clearThread({ backend: "codex", threadId: thread.threadId });
        managedReviewChildKey = startedReviewChildKey;
        if (parent) {
          this.context.turnState.linkReviewChild(
            managedReviewChildKey,
            parent,
          );
        }
      }
      const child = { backend: "codex" as const, threadId: turn.threadId, turnId: turn.turnId };
      const childKey = buildReviewSubAgentKey(child.backend, child.threadId, child.turnId);
      // Terminal ingress already cleared this child's activity if it finished
      // before the provider acknowledged the start.
      if (!this.context.turnState.reviewStartTerminal(params.terminals, childKey)) {
        if (!isPendingTurnId(child.threadId, child.turnId)) this.candidateLedger.confirmToolTurn(child);
        this.context.turnState.registerTurn(child);
        this.context.turnState.acceptExecution(child, executionMode);
      }
      return {
        threadId: params.parentThreadId,
        reviewThreadId: turn.threadId,
        turnId: turn.turnId,
      };
    } catch (error) {
      this.candidateLedger.clearThread({
        backend: "codex",
        threadId: thread.threadId,
      });
      this.context.turnState.unlinkReviewChild(managedReviewChildKey);
      throw error;
    } finally {
      this.context.turnState.releaseStart(thread.threadId, startReservation);
    }
  }

  /**
   * Never fails a review. Provenance is reporting: a card that cannot say which
   * project it ran in is worse than one that can, but it is not worth refusing
   * to run the review the operator asked for.
   */
  async resolveReviewContext(params: {
    backend: AppServerBackendKind;
    cwd?: string;
    executionTarget?: "local" | "remote";
    namedPullRequests?: NamedReviewPullRequest[];
    overlay?: ThreadOverlayState;
    reviewsWorkingTree?: boolean;
    target: AppServerReviewTarget;
    threadId: string;
  }): Promise<AppServerReviewContext | undefined> {
    if (!params.cwd?.trim()) {
      return undefined;
    }
    try {
      // Read the remembered summary directly rather than through
      // `findThreadForWorkspaceHandoff`, which falls through to `thread/list`
      // on a miss. `resolveThreadEnvironmentCwd` already looked this thread up
      // moments ago; provenance is reporting and must not add an uncached
      // round trip to the app server before the review starts. The enriched
      // row carries directory labels, so prefer it and settle for the plain
      // row — a basename label beats a blocked review.
      const threadKey = {
        backend: params.backend,
        threadId: params.threadId,
      };
      const thread =
        this.host().threadInfoStore.getSummary(threadKey, { requireEnriched: true })
        ?? this.host().threadInfoStore.getSummary(threadKey);
      return await resolveReviewProvenance({
        cwd: params.cwd,
        ...(params.executionTarget
          ? { executionTarget: params.executionTarget }
          : {}),
        linkedDirectories: [
          ...(thread?.linkedDirectories ?? []),
          ...(params.overlay?.extraLinkedDirectories ?? []),
        ],
        ...(params.namedPullRequests
          ? { namedPullRequests: params.namedPullRequests }
          : {}),
        ...(params.overlay?.prs ? { prs: params.overlay.prs } : {}),
        ...(params.reviewsWorkingTree ? { reviewsWorkingTree: true } : {}),
        target: params.target,
      });
    } catch (error) {
      backendRegistryLog.warn("failed to resolve review provenance", {
        backend: params.backend,
        error: error instanceof Error ? error.message : String(error),
        threadId: params.threadId,
      });
      return undefined;
    }
  }

  private async emitManagedReviewStarted(
    record: ReviewSubAgentRecord,
  ): Promise<void> {
    const startedAt = Date.now();
    const entry: AppServerThreadReviewEntry = {
      type: "review",
      id: `managed-review:${record.turnId}:started`,
      review: record.displayText,
      displayText: record.displayText,
      createdAt: startedAt,
      reviewer: reviewEntryReviewer(record),
      ...(record.context ? { context: record.context } : {}),
      turn: {
        id: record.turnId,
        status: "in_progress",
        startedAt,
      },
    };
    await this.context.stores.reviews.upsertManagedReviewEntry({
      backend: record.parentBackend,
      threadId: record.parentThreadId,
      entry,
    });
    await this.context.emit({
      backend: record.parentBackend,
      notification: {
        method: "turn/started",
        params: {
          threadId: record.parentThreadId,
          turnId: record.turnId,
          turn: {
            id: record.turnId,
            status: "inProgress",
            startedAt,
          },
        },
      },
    });
    await this.context.emit({
      backend: record.parentBackend,
      notification: {
        method: "item/completed",
        params: {
          threadId: record.parentThreadId,
          turnId: record.turnId,
          item: {
            id: entry.id,
            type: "enteredReviewMode",
            review: record.displayText,
            createdAt: startedAt,
            // Spelled out rather than left to withReviewRuntimeMetadata: that
            // looks the record up under the review CHILD's thread, and this
            // item is emitted under the parent's, so the lookup misses and
            // the live card would lose its workspace/branch/commit/PR rows
            // until a reload read the persisted entry above.
            data: {
              reviewer: entry.reviewer,
              ...(entry.context ? { context: entry.context } : {}),
            },
          },
        },
      },
    });
  }

  private activeRealTurnIdForThread(
    thread: { backend: AppServerBackendKind; threadId: string },
    ignoringTurnId?: string,
  ): string | undefined {
    const turnId = this.host().getActiveTurnForThread(thread)?.turnId;
    return turnId && turnId !== ignoringTurnId && !isPendingTurnId(thread.threadId, turnId) ? turnId : undefined;
  }

  private blockingTurnIdForThread(
    thread: { backend: AppServerBackendKind; threadId: string },
    ignoringTurnId?: string,
  ): string | undefined {
    const activeTurn = this.host().getActiveTurnForThread(thread);
    const activeTurnId = activeTurn?.turnId && activeTurn.turnId !== ignoringTurnId
      ? activeTurn.turnId
      : undefined;
    if (activeTurnId) return activeTurnId;
    const pendingTurn = this.host().getPendingTurnForThread?.(thread);
    const pendingTurnId = pendingTurn?.turnId && pendingTurn.turnId !== ignoringTurnId
      ? pendingTurn.turnId
      : undefined;
    return pendingTurnId
      ?? (
        thread.backend === "codex"
        && this.context.turnState.hasStartReservation(thread.threadId)
          ? buildPendingTurnId(thread.threadId)
          : undefined
      )
      ?? (
        isAcpBackendId(thread.backend)
        && this.host().reservedAcpStartThreadKeys.has(
          buildTurnStartReservationKey(thread.backend, thread.threadId),
        )
          ? buildPendingTurnId(thread.threadId)
          : undefined
      );
  }

  private isThreadBusyOrDeferredForReviewStart(
    thread: { backend: AppServerBackendKind; threadId: string },
    ignoringTurnId?: string,
  ): boolean {
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    const queue = this.host().threadTurnQueue;
    const activeTurnId = this.host().getActiveTurnForThread(thread)?.turnId;
    const otherActiveTurn = (this.host().threadHasActiveTurn?.(thread.threadId, thread.backend) ?? false)
      && (!ignoringTurnId || activeTurnId !== ignoringTurnId);
    return this.blockingTurnIdForThread(thread, ignoringTurnId) !== undefined
      || otherActiveTurn
      || this.activeReviewStartThreads.has(key)
      || (queue?.hasDispatchInFlight?.(thread) ?? false)
      || (queue?.isDispatchSuspended?.(thread) ?? false)
      || (queue?.hasQueuedReviewAutoFix?.(thread) ?? false)
      || (queue?.hasActiveReviewAutoFix?.(thread, { includePublishingTerminal: false, ignoringTurnId }) ?? false);
  }

  async submitWorkflowReview(
    params: StartReviewRequest,
    turnAttribution: ReturnType<typeof delegatedTurnAttribution>,
    signal: AbortSignal,
    expected?: { headSha: string; baseRefName: string },
  ): Promise<StartReviewResponse> {
    await this.host().assertThreadNotLocked(params.backend, params.threadId);
    const request = await this.prepareReviewRequest(params);
    if (expected) {
      const snapshot = request.target.type === "pullRequest" && request.target.snapshot;
      if (!snapshot || snapshot.headCommit !== expected.headSha || snapshot.pullRequest.baseRefName !== expected.baseRefName) {
        throw new Error("PR changed before workflow review");
      }
    }
    signal.throwIfAborted();
    const invoking = this.blockingTurnIdForThread(request);
    const key = "workflow:" + randomUUID();
    const { pendingReviewId } = this.scheduleReviewStart({
      request, turnAttribution, agentRequestKey: key, idempotencyKey: key,
      invokingTurnId: invoking ?? buildPendingTurnId(request.threadId),
      ...(!invoking || isPendingTurnId(request.threadId, invoking) ? { awaitingTurnBoundary: true as const } : {}),
    });
    const started = Promise.withResolvers<StartReviewResponse>();
    const cancel = () => { this.cancelPendingReview(pendingReviewId, "Workflow cancelled"); };
    const unsubscribe = this.context.turnState.reviewQueue.observe(pendingReviewId, (receipt) => {
      if (receipt.status === "started") {
        started.resolve({
          backend: receipt.backend, threadId: receipt.threadId,
          reviewThreadId: receipt.reviewThreadId, turnId: receipt.reviewTurnId,
        });
      } else if (receipt.status === "failed" || receipt.status === "cancelled") {
        started.reject(new Error(receipt.error));
      } else if (receipt.status === "scheduled" && signal.aborted) {
        cancel();
      }
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.scheduleDrainDeferredReviewStarts(request);
      return await started.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
      unsubscribe();
    }
  }

  async submitReview(params: StartReviewRequest & {
    idempotencyKey?: string;
  }, trustedSnapshot = false): Promise<
    | {
        status: "started";
        response: StartReviewResponse;
      }
    | {
        status: "scheduled";
        pendingReviewId: string;
        invokingTurnId: string;
      }
  > {
    const { idempotencyKey, ...incoming } = params;
    await this.host().assertThreadNotLocked(incoming.backend, incoming.threadId);
    const request = await this.prepareReviewRequest(incoming, trustedSnapshot);
    const invokingTurnId = this.blockingTurnIdForThread(request);
    if (!invokingTurnId && !this.isThreadBusyOrDeferredForReviewStart(request)) {
      try {
        return {
          status: "started",
          response: await this.startReview(request, true),
        };
      } catch (error) {
        if (!(error instanceof ThreadAlreadyActiveError)) throw error;
        const activeTurnId = this.activeRealTurnIdForThread(request);
        const pending = this.scheduleReviewStart({
          invokingTurnId: activeTurnId ?? buildPendingTurnId(request.threadId),
          ...(activeTurnId ? {} : { awaitingTurnBoundary: true as const }),
          request,
          idempotencyKey,
        });
        if (!activeTurnId) this.scheduleDrainDeferredReviewStarts(request);
        return {
          status: "scheduled",
          pendingReviewId: pending.pendingReviewId,
          invokingTurnId: pending.invokingTurnId,
        };
      }
    }
    const hasRealInvokingTurn = Boolean(invokingTurnId && !isPendingTurnId(request.threadId, invokingTurnId));
    const pending = this.scheduleReviewStart({
      invokingTurnId: invokingTurnId ?? buildPendingTurnId(request.threadId),
      ...(hasRealInvokingTurn ? {} : { awaitingTurnBoundary: true as const }),
      request,
      idempotencyKey,
    });
    if (!hasRealInvokingTurn) this.scheduleDrainDeferredReviewStarts(request);
    return {
      status: "scheduled",
      pendingReviewId: pending.pendingReviewId,
      invokingTurnId: pending.invokingTurnId,
    };
  }

  cancelPendingReview(pendingReviewId: string, reason: string): boolean {
    const pending = this.context.turnState.reviewAdmission(pendingReviewId);
    if (!pending || pending.status !== "scheduled") {
      return false;
    }
    this.context.turnState.setReviewAdmission({
      ...pending,
      status: "cancelled",
      error: reason,
      updatedAt: Date.now(),
    });
    return true;
  }

  cancelAgentReviewAfterFix(turn: { backend: AppServerBackendKind; threadId: string; turnId: string }):
    { pendingReviewId: string; reason: string } | undefined {
    // An agent can request a review before its finding update returns. A
    // review queued separately by the operator still runs after this turn.
    const pending = this.context.turnState.reviewQueue.firstScheduled(turn, turn.turnId, true);
    if (!pending) return undefined;
    void this.cancelScheduledReview(pending, REPAIR_REVIEW_REFUSAL).catch((error: unknown) => {
      backendRegistryLog.warn("Could not publish cancelled agent review", { threadId: turn.threadId, error: String(error) });
    });
    return { pendingReviewId: pending.pendingReviewId, reason: REPAIR_REVIEW_REFUSAL };
  }

  private async cancelScheduledReview(pending: PendingReviewStartRecord, error: string): Promise<void> {
    this.context.turnState.setReviewAdmission({
      ...pending, status: "cancelled", error, updatedAt: Date.now(),
    });
    await this.context.emit({
      backend: pending.backend,
      notification: {
        method: "thread/reviewStart/updated",
        params: {
          threadId: pending.threadId,
          pendingReviewId: pending.pendingReviewId,
          status: "cancelled",
          error,
        },
      },
    });
  }

  private scheduleReviewStart(params: {
    agentRequestKey?: string;
    agentAntigravityAccess?: AgentAntigravityReviewAccess;
    agentCallerExecutionMode?: ThreadExecutionMode;
    turnAttribution?: ReturnType<typeof delegatedTurnAttribution>;
    invokingTurnId: string;
    awaitingTurnBoundary?: true;
    request: StartReviewRequest;
    idempotencyKey?: string;
  }): PendingReviewStartRecord {
    // Operator reviews must own a separate receipt so a repair can cancel
    // the agent's request without dropping the operator's request too.
    const requestedByAgent = params.agentRequestKey !== undefined;
    const queue = this.context.turnState.reviewQueue;
    const existing = params.idempotencyKey
      ? queue.findRequest(params.request, params.idempotencyKey, requestedByAgent)
      : queue.firstScheduled(params.request, params.invokingTurnId, requestedByAgent);
    if (existing) return existing;

    const now = Date.now();
    const pending: PendingReviewStartRecord = {
      ...(params.agentRequestKey ? { agentRequestKey: params.agentRequestKey } : {}),
      ...(params.agentAntigravityAccess ? { agentAntigravityAccess: params.agentAntigravityAccess } : {}),
      ...(params.agentCallerExecutionMode ? { agentCallerExecutionMode: params.agentCallerExecutionMode } : {}),
      ...(params.turnAttribution ? { turnAttribution: params.turnAttribution } : {}),
      pendingReviewId: `pending-review:${randomUUID()}`,
      backend: params.request.backend,
      threadId: params.request.threadId,
      invokingTurnId: params.invokingTurnId,
      ...(params.awaitingTurnBoundary ? { awaitingTurnBoundary: true as const } : {}),
      request: params.request,
      createdAt: now,
      updatedAt: now,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      status: "scheduled",
    };
    this.context.turnState.setReviewAdmission(pending);
    return pending;
  }

  rebindPendingReviewStartsForStartedTurn(params: {
    backend: AppServerBackendKind;
    threadId: string;
    pendingTurnId: string;
    turnId: string;
  }): void {
    const isRealTurn = Boolean(params.turnId) && !isPendingTurnId(params.threadId, params.turnId);
    this.context.turnState.reviewQueue.rebind(params, params.pendingTurnId, params.turnId, isRealTurn);
  }

  rebindDeferredReviewStartsForStartedTurn(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
  }): void {
    if (!params.turnId || isPendingTurnId(params.threadId, params.turnId)) return;
    this.context.turnState.reviewQueue.rebind(params, buildPendingTurnId(params.threadId), params.turnId, true);
  }

  private isShuttingDownForReviewDrain(): boolean {
    return this.context.lifecycle.closed || Boolean(this.host().stoppingRunningTurnsForShutdown);
  }

  private resumeWithoutDeferredReviewWake(key: string, resume: () => void): void {
    if (this.suppressedSelfDeferredWakeThreads.has(key)) return resume();
    this.suppressedSelfDeferredWakeThreads.add(key);
    try {
      resume();
    } finally {
      this.suppressedSelfDeferredWakeThreads.delete(key);
    }
  }

  private flushPendingDeferredReviewDrain(
    thread: { backend: AppServerBackendKind; threadId: string },
    key: string,
  ): void {
    if (
      this.drainingDeferredReviews.has(key)
      || this.activeReviewStartThreads.has(key)
      || !this.pendingDeferredReviewDrains.delete(key)
    ) {
      return;
    }
    this.scheduleDrainDeferredReviewStarts(thread);
  }

  scheduleDrainDeferredReviewStarts(thread: {
    backend: AppServerBackendKind;
    threadId: string;
  }): void {
    if (this.isShuttingDownForReviewDrain()) return;
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    if (this.suppressedSelfDeferredWakeThreads.has(key)) return;
    if (this.drainingDeferredReviews.has(key) || this.activeReviewStartThreads.has(key)) {
      this.pendingDeferredReviewDrains.add(key);
      return;
    }
    if (!this.context.turnState.reviewQueue.hasWaiting(thread)) return;
    if (this.isThreadBusyOrDeferredForReviewStart(thread)) {
      const activeTurnId = this.activeRealTurnIdForThread(thread);
      if (activeTurnId) {
        this.rebindDeferredReviewStartsForStartedTurn({ ...thread, turnId: activeTurnId });
      }
      return;
    }
    this.drainingDeferredReviews.add(key);
    void this.drainDeferredReviewStarts(thread, key).catch((error) => {
      backendRegistryLog.warn("deferred scheduled review drain failed", {
        backend: thread.backend,
        threadId: thread.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async drainDeferredReviewStarts(
    thread: { backend: AppServerBackendKind; threadId: string },
    key: string,
  ): Promise<void> {
    try {
      await this.drainEligibleScheduledReviews(thread);
    } finally {
      this.drainingDeferredReviews.delete(key);
      this.flushPendingDeferredReviewDrain(thread, key);
    }
  }

  private deferScheduledReviews(
    thread: { backend: AppServerBackendKind; threadId: string },
    ignoringTurnId?: string,
  ): void {
    const activeTurnId = this.activeRealTurnIdForThread(thread, ignoringTurnId);
    this.context.turnState.reviewQueue.rebind(thread, ignoringTurnId, activeTurnId, true);
  }

  async drainPendingReviewStartsForTerminalTurn(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId?: string;
    method: "turn/completed" | "turn/failed" | "turn/cancelled";
  }): Promise<void> {
    if (!params.turnId) {
      return;
    }
    const key = JSON.stringify([params.backend, params.threadId, params.turnId]);
    // The first terminal owns the whole waiting list through provider admission
    // and rebind. Claiming just one review lets a replay start the next one.
    if (this.drainingReviewTerminals.has(key)) return;
    this.drainingReviewTerminals.add(key);
    try {
      await this.drainReviewStarts({ ...params, turnId: params.turnId });
    } finally {
      this.drainingReviewTerminals.delete(key);
    }
  }

  private async drainReviewStarts(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
    method: "turn/completed" | "turn/failed" | "turn/cancelled";
  }): Promise<void> {
    if (params.method !== "turn/completed") {
      for (const current of this.context.turnState.reviewQueue.scheduled(params)) {
        if (current.invokingTurnId !== params.turnId) continue;
        await this.cancelScheduledReview(
          current,
          "The active turn did not complete successfully, so the queued review was cancelled.",
        );
      }
      this.reviewStartFailureNotices.delete(
        buildThreadIdentityKey(params.backend, params.threadId),
      );
      return;
    }
    if (!this.context.turnState.reviewQueue.hasWaiting(params, params.turnId)) {
      this.reviewStartFailureNotices.delete(
        buildThreadIdentityKey(params.backend, params.threadId),
      );
      return;
    }
    await this.drainEligibleScheduledReviews(params, params.turnId);
  }

  private async releaseEarlyReviewWaiters(
    thread: { backend: AppServerBackendKind; threadId: string },
    turnId: string,
    method: ReviewTerminal["method"],
  ): Promise<void> {
    if (method !== "turn/completed") {
      await this.drainReviewStarts({ ...thread, turnId, method });
    } else if (this.context.turnState.reviewQueue.hasWaiting(thread, turnId)) {
      this.deferScheduledReviews(thread, turnId);
      this.pendingDeferredReviewDrains.add(buildThreadIdentityKey(thread.backend, thread.threadId));
    }
  }

  private async drainEligibleScheduledReviews(
    thread: { backend: AppServerBackendKind; threadId: string },
    drainedTurnId?: string,
  ): Promise<void> {
    if (this.isShuttingDownForReviewDrain()) return;
    if (this.isThreadBusyOrDeferredForReviewStart(thread, drainedTurnId)) {
      this.deferScheduledReviews(thread, drainedTurnId);
      return;
    }
    const threadKey = buildThreadIdentityKey(thread.backend, thread.threadId);
    const ownsDeferredDrainGuard = !this.drainingDeferredReviews.has(threadKey);
    if (ownsDeferredDrainGuard) this.drainingDeferredReviews.add(threadKey);
    const guardOwner = {};
    this.activeReviewStartThreads.set(threadKey, guardOwner);
    const resumeQueueDispatch = this.host().threadTurnQueue?.suspendDispatch?.(thread);
    const failures: Array<{ error: string; target: AppServerReviewTarget }> = [];
    const failedRequesters: CausalMessagingContext[] = [];
    let deferredForBusy = false;
    try {
      try {
        for (const candidate of this.context.turnState.reviewQueue.scheduled(thread)) {
          if (candidate.invokingTurnId !== drainedTurnId && !candidate.awaitingTurnBoundary) continue;
          const starting: PendingReviewStartRecord = {
            ...candidate,
            status: "starting",
            updatedAt: Date.now(),
          };
          this.context.turnState.setReviewAdmission(starting);
          let response: StartReviewResponse;
          const drain: { terminal?: ReviewTerminal["method"] } = {};
          this.guardedDrainReviewRequests.set(starting.request, drain);
          try {
            response = await this.startReview(
              starting.request,
              true,
              starting.turnAttribution,
              starting.agentAntigravityAccess,
              undefined,
              undefined,
              starting.agentCallerExecutionMode,
            );
          } catch (error) {
            if (error instanceof ThreadAlreadyActiveError) {
              this.context.turnState.setReviewAdmission({ ...candidate, updatedAt: Date.now() });
              this.deferScheduledReviews(thread, drainedTurnId);
              deferredForBusy = true;
              break;
            }
            const message = error instanceof Error ? error.message : String(error);
            this.context.turnState.setReviewAdmission({
              ...starting,
              status: "failed",
              error: message,
              updatedAt: Date.now(),
            });
            backendRegistryLog.warn("scheduled review start failed", {
              backend: candidate.backend,
              pendingReviewId: candidate.pendingReviewId,
              threadId: candidate.threadId,
              error: message,
            });
            await this.context.emit({
              backend: candidate.backend,
              notification: {
                method: "thread/reviewStart/updated",
                params: {
                  threadId: candidate.threadId,
                  pendingReviewId: candidate.pendingReviewId,
                  status: "failed",
                  error: message,
                },
              },
            });
            // Messaging already receives the failure event. A separate agent
            // retry prompt would run outside the contact's turn.
            if (!candidate.request.messagingSource && !candidate.agentRequestKey?.startsWith("workflow:")) {
              failures.push({ error: message, target: candidate.request.target });
              failedRequesters.push(candidate.request.requestedBy ?? {});
            }
            continue;
          } finally {
            this.guardedDrainReviewRequests.delete(starting.request);
          }
          const { awaitingTurnBoundary: _cleared, ...startedBase } = starting;
          this.context.turnState.setReviewAdmission({
            ...startedBase,
            status: "started",
            reviewThreadId: response.reviewThreadId,
            reviewTurnId: response.turnId,
            updatedAt: Date.now(),
          });
          this.reviewStartFailureNotices.delete(
            buildThreadIdentityKey(candidate.backend, candidate.threadId),
          );
          // Publish only after rebinding, so a review terminal that arrives during
          // event delivery sees all requests that now wait on it.
          if (drainedTurnId !== undefined) {
            this.rebindPendingReviewStartsForStartedTurn({
              backend: candidate.backend, threadId: candidate.threadId,
              pendingTurnId: drainedTurnId, turnId: response.turnId,
            });
          } else {
            this.rebindDeferredReviewStartsForStartedTurn({
              backend: candidate.backend, threadId: candidate.threadId,
              turnId: response.turnId,
            });
          }
          await this.context.emit({
            backend: candidate.backend,
            notification: {
              method: "thread/reviewStart/updated",
              params: {
                threadId: candidate.threadId,
                pendingReviewId: candidate.pendingReviewId,
                status: "started",
                reviewThreadId: response.reviewThreadId,
                reviewTurnId: response.turnId,
              },
            },
          });
          if (drain.terminal) await this.releaseEarlyReviewWaiters(thread, response.turnId, drain.terminal);
          break;
        }
      } finally {
        if (this.activeReviewStartThreads.get(threadKey) === guardOwner) {
          this.activeReviewStartThreads.delete(threadKey);
        }
        if (deferredForBusy && resumeQueueDispatch) {
          this.resumeWithoutDeferredReviewWake(threadKey, resumeQueueDispatch);
        } else {
          resumeQueueDispatch?.();
        }
      }
      if (deferredForBusy) return;
      if (failures.length > 0) {
        await this.sendReviewStartFailureNotice({
          backend: thread.backend,
          threadId: thread.threadId,
          failures,
          requestedBy: mergeCausalMessagingContext(failedRequesters),
        });
      } else {
        // The thread moved on without retrying, so a later failure is news.
        this.reviewStartFailureNotices.delete(
          buildThreadIdentityKey(thread.backend, thread.threadId),
        );
      }
    } finally {
      if (ownsDeferredDrainGuard) {
        this.drainingDeferredReviews.delete(threadKey);
        this.flushPendingDeferredReviewDrain(thread, threadKey);
      }
    }
  }

  /**
   * The agent was told its review was scheduled and then ended its turn, so
   * nothing else tells it, or the operator, that the start failed. The notice
   * queues behind any turn the thread is running, like other PwrAgent turns.
   */
  private async sendReviewStartFailureNotice(params: {
    backend: AppServerBackendKind;
    threadId: string;
    failures: Array<{ error: string; target: AppServerReviewTarget }>;
    requestedBy: CausalMessagingContext;
  }): Promise<void> {
    const noticeKey = buildThreadIdentityKey(params.backend, params.threadId);
    const fingerprint = reviewStartFailureFingerprint(params.failures);
    // A retry that fails the same way would otherwise start a turn that
    // retries again, without end.
    if (this.reviewStartFailureNotices.get(noticeKey) === fingerprint) {
      backendRegistryLog.warn("repeated scheduled review start failure not re-sent", {
        backend: params.backend,
        threadId: params.threadId,
      });
      return;
    }
    try {
      await this.host().submitTurn({
        backend: params.backend,
        threadId: params.threadId,
        input: [{
          type: "text",
          text: buildReviewStartFailurePrompt(params.failures),
        }],
        origin: "automation",
        messageOrigin: { kind: "pwragent", ...params.requestedBy },
      });
      // Only a delivered notice suppresses the next one.
      this.reviewStartFailureNotices.set(noticeKey, fingerprint);
    } catch (error) {
      backendRegistryLog.warn("failed to send scheduled review start failure notice", {
        backend: params.backend,
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async resolveReviewCyberProgram(
    request: Pick<StartReviewRequest, "backend" | "cyberAccessProgram" | "model">,
    reviewBackend: AppServerBackendKind,
    overlay: ThreadOverlayState | undefined,
  ): Promise<CyberAccessProgram | undefined> {
    const chosen = request.cyberAccessProgram;
    const threadProgram = overlay?.cyberAccessProgram;
    if (chosen || request.backend !== "codex" || reviewBackend !== "codex" || !threadProgram) return chosen;
    const requested = request.model ?? overlay.model;
    const sameModel = requested === overlay.model;
    if (sameModel && isDaybreak(threadProgram)) return threadProgram;
    const catalog = await this.host().readCodexDefaultModelsOnce("review-start").catch((error: unknown) => {
      if (isDaybreak(threadProgram)) throw error;
      return [];
    });
    const models = buildLaunchpadOptions("codex", catalog, { allowFallbackModels: false })?.models ?? [];
    const id = requested && resolveModelOptionReference(models, requested).id;
    return reviewCyberProgram({
      threadProgram,
      sameModel,
      model: models.find((option) => requested ? option.id === id : option.current),
    });
  }

  private async resolveReviewModelSettings(
    backend: AppServerBackendKind,
    settings: ModelSettings,
  ): Promise<ModelSettings> {
    if (backend !== "codex") {
      if (isAcpBackendId(backend) && settings.model !== undefined) {
        const launchpadOptions = await this.host().getBackendLaunchpadOptions(
          backend,
          "review-start",
        );
        const availableModels = launchpadOptions?.models ?? [];
        if (availableModels.length > 0) {
          const reference = resolveModelOptionReference(availableModels, settings.model);
          if (reference.candidates.length > 1) {
            throw new Error(
              `Selected review model "${settings.model}" matches several models for ${backend}: ${reference.candidates.map((model) => model.id).join(", ")}. Pass one exact model id.`,
            );
          }
          if (!reference.id) {
            throw new Error(formatUnavailableModelMessage({
              backend,
              model: settings.model,
              availableModels: availableModels.map((model) => model.id),
            }));
          }
          if (reference.id !== settings.model) {
            settings = { ...settings, model: reference.id };
          }
        }
      }
      return await this.host().resolveModelSettings(backend, settings, "review-start");
    }

    const models = await this.host().readCodexDefaultModelsOnce("review-start");
    const launchpadOptions = buildLaunchpadOptions(backend, models, {
      allowFallbackModels: false,
    });
    const availableModels = launchpadOptions?.models ?? [];
    if (settings.model !== undefined) {
      const reference = resolveModelOptionReference(availableModels, settings.model);
      if (reference.candidates.length > 1) {
        throw new Error(
          `Selected review model "${settings.model}" matches several models for ${backend}: ${reference.candidates.map((model) => model.id).join(", ")}. Pass one exact model id.`,
        );
      }
      if (!reference.id) {
        const available = availableModels.map((model) => model.id).join(", ");
        throw new Error(
          available
            ? `Selected review model is not available for ${backend}: ${settings.model}. Available models: ${available}`
            : `Selected review model is not available for ${backend}: ${settings.model}. Model discovery returned no available models.`,
        );
      }
      if (reference.id !== settings.model) {
        settings = { ...settings, model: reference.id };
      }
    }

    return resolveModelSettingsFromOptions(backend, launchpadOptions, settings);
  }

  async persistReviewSubAgent(
    record: ReviewSubAgentRecord,
    patch: ReviewSubAgentCardPatch = {},
  ): Promise<void> {
    const reviewKey = buildReviewSubAgentKey(record.backend, record.reviewThreadId, record.turnId);
    // One card write at a time per review, each reading what the last one
    // wrote, so a write without a status keeps a terminal's.
    const persistedUsage = await this.reviewCardWrites.run(
      reviewKey,
      async () => await this.writeReviewSubAgentCard(record, patch),
    );
    this.host().onReviewSubAgentCardPersisted?.({
      parentBackend: record.parentBackend,
      parentThreadId: record.parentThreadId,
      monitorId: reviewSubAgentId(record.turnId),
      monitorUsage: persistedUsage,
    });
    this.host().invalidateThreadListCache(record.parentBackend);
    const correlatedTurnId =
      record.mode === "native"
      && record.backend === "codex"
      && record.reviewThreadId === record.parentThreadId
        ? this.context.turnState.reviewInterrupt(
            { threadId: record.reviewThreadId, turnId: record.turnId },
          )
        : undefined;
    await this.context.emit({
      backend: record.parentBackend,
      notification: {
        method: "thread/subAgents/updated",
        params: {
          threadId: record.parentThreadId,
          ...(correlatedTurnId && correlatedTurnId !== record.turnId
            ? { correlatedTurn: { turnId: correlatedTurnId, rootTurnId: record.turnId } }
            : {}),
        },
      },
    });
  }

  private async writeReviewSubAgentCard(
    record: ReviewSubAgentRecord,
    patch: ReviewSubAgentCardPatch,
  ): Promise<ThreadSubAgentSummary["monitorUsage"]> {
    const monitorId = reviewSubAgentId(record.turnId);
    const existing = await this.context.stores.subAgents.getThreadSubAgent({
      backend: record.parentBackend,
      threadId: record.parentThreadId,
      monitorId,
    });
    const subAgent: ThreadSubAgentSummary = {
      monitorId,
      task: record.task,
      status: patch.status ?? existing?.status ?? "running",
      createdAt: record.createdAt,
      updatedAt: patch.updatedAt ?? Date.now(),
      ownerRuntimeInstanceId:
        existing?.ownerRuntimeInstanceId ?? this.host().runtimeInstanceId,
      ownerRegistrySessionId:
        existing?.ownerRegistrySessionId ?? this.host().registrySessionId,
      backend: record.backend,
      ...(record.model ?? existing?.preferredModel
        ? { preferredModel: record.model ?? existing?.preferredModel }
        : {}),
      ...(record.reasoningEffort ?? existing?.preferredReasoningEffort
        ? {
            preferredReasoningEffort:
              record.reasoningEffort ?? existing?.preferredReasoningEffort,
          }
        : {}),
      ...(record.fastMode ?? existing?.preferredFastMode
        ? { preferredFastMode: record.fastMode ?? existing?.preferredFastMode }
        : {}),
      monitorThreadId: record.reviewThreadId,
      monitorTurnId: record.turnId,
      ...(record.context ?? existing?.reviewContext
        ? { reviewContext: record.context ?? existing?.reviewContext }
        : {}),
      ...(patch.lastMessage ?? existing?.lastMessage
        ? { lastMessage: patch.lastMessage ?? existing?.lastMessage }
        : {}),
      ...(patch.outcome ?? existing?.outcome
        ? { outcome: patch.outcome ?? existing?.outcome }
        : {}),
      ...(patch.completedAt ?? existing?.completedAt
        ? { completedAt: patch.completedAt ?? existing?.completedAt }
        : {}),
      ...(patch.monitorUsage ?? record.latestUsage ?? existing?.monitorUsage
        ? {
            monitorUsage:
              patch.monitorUsage ?? record.latestUsage ?? existing?.monitorUsage,
          }
        : {}),
    };

    await this.context.stores.subAgents.upsertThreadSubAgent({
      backend: record.parentBackend,
      threadId: record.parentThreadId,
      subAgent,
    });
    return subAgent.monitorUsage;
  }

  /**
   * Adds token usage to the card of a review that is no longer live. Returns
   * false when the parent has no card for it. It takes its turn among the
   * review's card writes, so it keeps the terminal's status.
   */
  async persistFinishedReviewUsage(params: {
    backend: AppServerBackendKind;
    parentThreadId: string;
    reviewBackend: AppServerBackendKind;
    reviewThreadId: string;
    turnId: string;
    usage: ThreadSubAgentSummary["monitorUsage"];
  }): Promise<boolean> {
    const reviewKey = buildReviewSubAgentKey(params.reviewBackend, params.reviewThreadId, params.turnId);
    const persistedMonitorId = await this.reviewCardWrites.run(reviewKey, async () => {
      const store = this.context.stores.subAgents;
      // The keyed card first; otherwise a review card that names this child
      // turn. Gate cards are never review cards, so they are not read.
      const keyed = await store.getThreadSubAgent({
        backend: params.backend,
        threadId: params.parentThreadId,
        monitorId: reviewSubAgentId(params.turnId),
      });
      const existing = keyed ?? (await store.listThreadSubAgents({
        backend: params.backend,
        threadId: params.parentThreadId,
        excludeTokenMiser: true,
      })).find(
        (subAgent) =>
          subAgent.monitorThreadId === params.reviewThreadId
          && subAgent.monitorTurnId === params.turnId,
      );
      if (!existing) {
        return undefined;
      }
      await store.upsertThreadSubAgent({
        backend: params.backend,
        threadId: params.parentThreadId,
        subAgent: {
          ...existing,
          monitorUsage: params.usage,
          updatedAt: Date.now(),
        },
      });
      return existing.monitorId;
    });
    if (!persistedMonitorId) {
      return false;
    }
    this.host().onReviewSubAgentCardPersisted?.({
      parentBackend: params.backend,
      parentThreadId: params.parentThreadId,
      monitorId: persistedMonitorId,
      monitorUsage: params.usage,
    });
    this.host().invalidateThreadListCache(params.backend);
    await this.context.emit({
      backend: params.backend,
      notification: {
        method: "thread/subAgents/updated",
        params: {
          threadId: params.parentThreadId,
        },
      },
    });
    return true;
  }

  async completeReviewSubAgent(params: ReviewTerminal): Promise<void> {
    this.context.turnState.recordReviewTerminal(params);
    const activeReview = this.findActiveReviewSubAgentForTerminal(params);
    if (!activeReview) {
      return;
    }

    this.context.turnState.finishReview(activeReview.record);
    const { record } = activeReview;
    this.context.turnState.unlinkReviewChild(
      buildThreadIdentityKey(record.backend, record.reviewThreadId),
    );
    if (record.privatePrReview) {
      return;
    }
    const completedAt = params.completedAt ?? Date.now();
    if (params.method === "turn/completed") {
      await this.persistReviewSubAgent(record, {
        completedAt,
        lastMessage: "Review completed.",
        outcome: "success",
        status: "success",
        updatedAt: completedAt,
      });
    } else if (params.method === "turn/cancelled") {
      await this.persistReviewSubAgent(record, {
        completedAt,
        lastMessage: "Review cancelled.",
        outcome: "cancelled",
        status: "cancelled",
        updatedAt: completedAt,
      });
    } else {
      await this.persistReviewSubAgent(record, {
        completedAt,
        lastMessage: "Review failed.",
        outcome: "failure",
        status: "failed",
        updatedAt: completedAt,
      });
    }
    await this.host().flushReviewSubAgentUsage?.({
      monitorId: reviewSubAgentId(record.turnId),
    });
  }

  clearNativeReviewActiveTurns(record: ReviewSubAgentRecord): void {
    if (record.mode === "native" && record.backend === "codex") {
      const reviewKey = { threadId: record.reviewThreadId, turnId: record.turnId };
      const interruptTurnId = this.context.turnState.reviewInterrupt(reviewKey);
      for (const turnId of new Set([record.turnId, interruptTurnId])) {
        if (!turnId) {
          continue;
        }
        const modeKey = { threadId: record.reviewThreadId, turnId };
        this.context.turnState.forgetExecution(modeKey);
        this.context.turnState.forgetReview(modeKey);
        this.context.turnState.unregisterTurn({ backend: "codex", threadId: record.reviewThreadId, turnId: turnId });
      }
      this.context.turnState.forgetReviewInterrupt(reviewKey);
    }
  }

  async releaseNativeReviewParent(
    record: ReviewSubAgentRecord,
    terminal: ReviewTerminal,
  ): Promise<void> {
    await this.drainPendingReviewStartsForTerminalTurn({
      backend: record.parentBackend,
      threadId: record.parentThreadId,
      turnId: record.turnId,
      method: terminal.method,
    });
    this.host().drainPendingThreadWorkspaceMovesForTerminalTurn({
      backend: record.parentBackend,
      threadId: record.parentThreadId,
      turnId: record.turnId,
    });
    if (record.parentBackend === "codex") this.host().scheduleQueuedAgentChange(record.parentThreadId);
    void this.host().flushQueuedExecutionModeIfPresent(record.parentThreadId);
    void this.host().threadTurnQueue.releaseThread({
      backend: record.parentBackend,
      threadId: record.parentThreadId,
      turnId: record.turnId,
      status: terminal.method,
      ...(terminal.errorMessage ? { errorMessage: terminal.errorMessage } : {}),
    });
    if (record.mode === "native" && record.backend === "codex" && record.parentBackend === "codex"
      && record.reviewThreadId !== record.parentThreadId) {
      try {
        const retired = await this.host().withCodexThreadClient(record.reviewThreadId, async (client) =>
          await client.retireReviewThread?.({ threadId: record.reviewThreadId, parentThreadId: record.parentThreadId }));
        backendRegistryLog.info("native review thread retirement completed", {
          parentThreadId: record.parentThreadId, reviewThreadId: record.reviewThreadId, retired: retired === true,
        });
      } catch (error) {
        // Findings and the parent's terminal state have already been retained.
        // A cleanup failure must not fail the review or its parent's queue.
        backendRegistryLog.warn("native review thread retirement failed", {
          parentThreadId: record.parentThreadId, reviewThreadId: record.reviewThreadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  findReviewForParentTurn(params: {
    backend: AppServerBackendKind;
    parentThreadId: string;
    turnId?: string;
  }): ReviewSubAgentRecord | undefined {
    return this.context.turnState.liveReviewForParent(params.backend, params.parentThreadId, params.turnId);
  }

  findManagedReviewForChildRequest(params: {
    backend: AppServerBackendKind;
    reviewThreadId: string;
    turnId?: string;
  }): ReviewSubAgentRecord | undefined {
    const reviews = this.context.turnState.liveReviewsForChild(params.backend, params.reviewThreadId);
    if (!reviews) return undefined;
    if (params.turnId) {
      const record = reviews.get(params.turnId);
      return record?.mode === "managed" ? record : undefined;
    }
    for (const record of reviews.values()) {
      if (record.mode === "managed") return record;
    }
    return undefined;
  }

  private observePinnedBranchReview(pin: PinnedManagedBranchReview, ...observation: Parameters<PinnedManagedBranchReview["observe"]>): void {
    try {
      pin.observe(...observation);
    } catch (error) {
      // Keep the ordinary findings and transcript pipeline live. The owner
      // retains the durable dispatch claim even when its receipt write fails.
      backendRegistryLog.warn("could not record pinned branch review receipt", { error: String(error), turnId: observation[1] });
    }
  }

  private async settlePrivatePrReviewTerminal(
    params: ReviewTerminal & { record: ReviewSubAgentRecord },
    ledgerSnapshot: ManagedReviewCandidateListResult,
  ): Promise<void> {
    const pin = params.record.privatePrReview;
    if (!pin) return;
    const completedItemOutput = this.takeManagedReviewOutput(params.record);
    const rawOutput = params.method === "turn/completed" && !params.submittedOutput && !params.submittedCouldNotRun
      ? await this.readManagedReviewOutput(params.record, params.output, completedItemOutput)
      : undefined;
    const actualBackend = params.record.backend;
    this.recordPrivateReviewObservation(
      params.record,
      params.reportedModel,
      params.reportedReasoningEffort,
    );
    // Keep observed provider metadata strictly distinct from requested pin
    // fields, and retain any sticky mid-turn mismatch even if a later event
    // names the requested model.
    const actualModel = (params.record.reportedModelMismatch ?? params.record.reportedModel)?.trim() || undefined;
    const actualEffort = (params.record.reportedEffortMismatch ?? params.record.reportedReasoningEffort)?.trim() || undefined;
    const keptCandidates = ledgerSnapshot.candidates
      .filter((candidate) => candidate.disposition === "keep")
      .map((candidate) => ({
        file: candidate.file,
        startLine: candidate.startLine,
        endLine: candidate.endLine,
      }));
    const evaluation = evaluatePrivatePrReviewTerminal({
      method: params.method,
      submittedOutput: params.submittedOutput,
      submittedCouldNotRun: params.submittedCouldNotRun,
      rawOutput,
      ledgerCounts: ledgerSnapshot.counts,
      keptCandidates,
      errorMessage: params.errorMessage,
      requestedBackend: "codex",
      requestedModel: pin.model,
      requestedEffort: pin.reasoningEffort,
      actualBackend,
      actualModel,
      actualEffort,
    });
    const base = {
      reviewerThreadId: params.record.reviewThreadId,
      turnId: params.record.turnId,
      actualBackend,
      ...(actualModel ? { actualModel } : {}),
      ...(actualEffort ? { actualEffort } : {}),
    };
    try {
      if (evaluation.result === "clear") {
        pin.onSettled({ ...base, result: "clear", findingCount: 0 });
      } else if (evaluation.result === "findings") {
        pin.onSettled({
          ...base,
          result: "findings",
          findingCount: evaluation.findingCount,
        });
      } else {
        pin.onSettled({ ...base, result: evaluation.result, reason: evaluation.reason });
      }
    } catch (error) {
      backendRegistryLog.warn("could not record private PR review terminal receipt", {
        error: String(error),
        turnId: params.record.turnId,
      });
    }
  }

  private async publishManagedReviewTerminal(
    params: ReviewTerminal & { record: ReviewSubAgentRecord },
    ledgerSnapshot: ManagedReviewCandidateListResult,
  ): Promise<void> {
    const completedAt = params.completedAt ?? Date.now();
    const completedItemOutput = this.takeManagedReviewOutput(params.record);
    if (params.method === "turn/completed") {
      const { submittedOutput, submittedCouldNotRun } = params;
      const output = submittedOutput || submittedCouldNotRun
        ? undefined
        : await this.readManagedReviewOutput(params.record, params.output, completedItemOutput);
      const reportedCouldNotRun = submittedCouldNotRun ?? parseReviewCouldNotRunText(output);
      const parsedOutput = reportedCouldNotRun ? undefined : submittedOutput ?? parseReviewOutputText(output,
        params.record.factoryLaunchId ? { exactVerdict: true } : undefined);
      const recoveredFromLedger = !reportedCouldNotRun && !parsedOutput && parsePlainReview(output ?? "").findings.length === 0
        ? buildReviewOutputFromCandidateLedger(
            ledgerSnapshot.candidates,
            {
              cwd: params.record.context?.workspacePath,
              worktreeRoot: params.record.checkoutRoot,
            },
          )
        : undefined;
      const parsed = parsedOutput ?? recoveredFromLedger;
      // A reply without a verdict or findings is not a review. Publishing it
      // as one let a blocked reviewer's prose be marked handled.
      const couldNotRun = reportedCouldNotRun
        ?? (!parsed && !hasRecoverableReview(output) ? noVerdictReport(output) : undefined);
      const review = couldNotRun
        ? `Review could not run: ${couldNotRun.explanation}`
        : parsed
          ? formatReviewOutputText(parsed)
          : output ?? "Review completed without output.";
      const pin = params.record.pinnedBranchReview;
      const attemptId = pin?.id ?? params.record.factoryLaunchId;
      const pinnedBranchReview = attemptId ? {
        attemptId,
        verdict: couldNotRun
          ? "inconclusive" as const
          : pinnedBranchVerdict(submittedOutput ?? parseReviewOutputText(output, { exactVerdict: true }),
              (parsed?.findings.length ?? parsePlainReview(review).findings.length) > 0, ledgerSnapshot),
      } : undefined;
      const entry: AppServerThreadReviewEntry = {
        type: "review",
        id: `managed-review:${params.record.turnId}:result`,
        review,
        createdAt: completedAt,
        reviewer: reviewEntryReviewer(params.record),
        ...(params.record.context ? { context: params.record.context } : {}),
        ...(parsed ? { output: parsed } : {}),
        ...(couldNotRun ? { couldNotRun } : {}),
        ...(pinnedBranchReview ? { pinnedBranchReview } : {}),
        turn: {
          id: params.record.turnId,
          status: "completed",
          completedAt,
        },
      };
      await this.context.stores.reviews.upsertManagedReviewEntry({
        backend: params.record.parentBackend,
        threadId: params.record.parentThreadId,
        entry,
      });
      if (pin && pinnedBranchReview) {
        this.observePinnedBranchReview(pin, params.record.reviewThreadId, params.record.turnId, pinnedBranchReview.verdict);
      }
      await this.context.emit({
        backend: params.record.parentBackend,
        notification: {
          method: "item/completed",
          params: {
            threadId: params.record.parentThreadId,
            turnId: params.record.turnId,
            item: {
              id: entry.id,
              type: "exitedReviewMode",
              review,
              createdAt: completedAt,
              // Same child-vs-parent key miss as the started item.
              data: {
                ...(parsed ? { reviewOutput: parsed } : {}),
                ...(couldNotRun ? { couldNotRun } : {}),
                reviewer: entry.reviewer,
                ...(entry.context ? { context: entry.context } : {}),
              },
            },
          },
        },
      });
      backendRegistryLog.info("managed review artifact published", {
        parentThreadId: params.record.parentThreadId,
        reviewThreadId: params.record.reviewThreadId,
        structured: Boolean(parsed),
        ...(recoveredFromLedger ? { recoveredFromCandidateLedger: true } : {}),
        ...(couldNotRun ? { couldNotRun: couldNotRun.reason } : {}),
        outputSource: submittedOutput || submittedCouldNotRun ? "tool" : recoveredFromLedger ? "ledger" : output ? "text" : "none",
        turnId: params.record.turnId,
        ...(ledgerSnapshot.total > 0
          ? {
              candidateLedgerTotal: ledgerSnapshot.total,
              candidateLedgerKeep: ledgerSnapshot.counts.keep,
              candidateLedgerDrop: ledgerSnapshot.counts.drop,
              candidateLedgerPending: ledgerSnapshot.counts.pending,
            }
          : {}),
      });
      await this.context.emit({
        backend: params.record.parentBackend,
        notification: {
          method: "turn/completed",
          params: {
            threadId: params.record.parentThreadId,
            turnId: params.record.turnId,
            turn: {
              id: params.record.turnId,
              status: "completed",
              completedAt,
              output: [{ type: "text", text: review }],
            },
          },
        },
      });
      return;
    }

    const pin = params.record.pinnedBranchReview;
    if (pin) this.observePinnedBranchReview(pin, params.record.reviewThreadId, params.record.turnId,
      params.method === "turn/cancelled" ? "cancelled" : "failed");
    backendRegistryLog.info("managed review artifact discarded", {
      method: params.method,
      parentThreadId: params.record.parentThreadId,
      reviewThreadId: params.record.reviewThreadId,
      turnId: params.record.turnId,
    });
    if (params.method === "turn/cancelled") {
      await this.context.emit({
        backend: params.record.parentBackend,
        notification: {
          method: "turn/cancelled",
          params: {
            threadId: params.record.parentThreadId,
            turnId: params.record.turnId,
            turn: {
              id: params.record.turnId,
              status: "cancelled",
              completedAt,
            },
          },
        },
      });
      return;
    }

    const failure = params.errorMessage;
    await this.context.emit({
      backend: params.record.parentBackend,
      notification: {
        method: "turn/failed",
        params: {
          threadId: params.record.parentThreadId,
          turnId: params.record.turnId,
          turn: {
            id: params.record.turnId,
            status: "failed",
            completedAt,
            error: {
              message:
                typeof failure === "string" && failure.trim()
                  ? failure
                  : "Managed review failed.",
            },
          },
        },
      },
    });
  }

  private async readManagedReviewOutput(
    record: ReviewSubAgentRecord,
    output: ReviewTerminal["output"],
    completedItemOutput?: string,
  ): Promise<string | undefined> {
    const terminalOutput = output
      ?.map((item) => item.text)
      .filter((text): text is string => typeof text === "string" && Boolean(text.trim()))
      .join("\n\n")
      .trim();
    if (terminalOutput) {
      return terminalOutput;
    }
    if (completedItemOutput?.trim()) {
      return completedItemOutput.trim();
    }
    try {
      const replay = await withAcpReplayReadScope(
        { caller: "internal-managed-review", resource: "data" },
        () => this.host().readThread({
          backend: record.backend,
          threadId: record.reviewThreadId,
        }),
        { overrideCaller: true },
      );
      return assistantOutputForTurn(replay.replay, record.turnId)
        .map((item) => item.text)
        .join("\n\n")
        .trim() || undefined;
    } catch (error) {
      backendRegistryLog.warn("managed review output read failed", {
        error: error instanceof Error ? error.message : String(error),
        reviewThreadId: record.reviewThreadId,
        turnId: record.turnId,
      });
      return undefined;
    }
  }

  rememberManagedReviewOutput(event: AgentEvent): void {
    if (
      event.notification.method !== "item/completed"
      || readNotificationItemType(event.notification) !== "agentMessage"
    ) {
      return;
    }
    const params = readRecord(event.notification.params);
    const reviewThreadId = readNonEmptyString(params?.threadId);
    const turnId = readNonEmptyString(params?.turnId);
    const output = textFragmentsFromCodexNotification(event.notification)
      .at(-1)
      ?.trim();
    if (!reviewThreadId || !turnId || !output) {
      return;
    }
    const record = this.findManagedReviewForChildRequest({
      backend: event.backend,
      reviewThreadId,
      turnId,
    });
    if (record?.mode !== "managed") {
      return;
    }
    this.managedReviewOutputByReviewTurn.set(
      buildReviewSubAgentKey(event.backend, reviewThreadId, record.turnId),
      output,
    );
  }

  private takeManagedReviewOutput(record: ReviewSubAgentRecord): string | undefined {
    const key = buildReviewSubAgentKey(
      record.backend,
      record.reviewThreadId,
      record.turnId,
    );
    const output = this.managedReviewOutputByReviewTurn.get(key);
    this.managedReviewOutputByReviewTurn.delete(key);
    return output;
  }

  findActiveReviewSubAgentForTerminal(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
  }): { key: string; record: ReviewSubAgentRecord } | undefined {
    const reviews = this.context.turnState.liveReviewsForChild(params.backend, params.threadId);
    if (!reviews) return undefined;
    const exactRecord = reviews.get(params.turnId);
    if (exactRecord) {
      return { key: buildReviewSubAgentKey(params.backend, params.threadId, params.turnId), record: exactRecord };
    }
    if (params.backend === "codex") {
      const roots = this.context.turnState.reviewRootsForInterrupt(params.threadId, params.turnId);
      for (const record of reviews.values()) {
        if (roots.has(record.turnId)) {
          return { key: buildReviewSubAgentKey(params.backend, params.threadId, record.turnId), record };
        }
      }
    }
    return undefined;
  }

  findManagedReviewParentForChild(params: {
    backend: AppServerBackendKind;
    reviewThreadId: string;
  }): { parentBackend: AppServerBackendKind; parentThreadId: string } | undefined {
    const pending = this.context.turnState.reviewChildParent(
      buildThreadIdentityKey(params.backend, params.reviewThreadId),
    );
    if (pending) {
      return pending;
    }
    const active = this.findManagedReviewForChildRequest(params);
    return active
      ? {
          parentBackend: active.parentBackend,
          parentThreadId: active.parentThreadId,
        }
      : undefined;
  }

  private async resolveAgentReviewDiff(request: StartReviewRequest): Promise<string | undefined> {
    if (request.target.type !== "commit" || request.cwd) return immutableReviewDiffHash(request);
    const { backend, threadId } = request;
    const overlay = await this.context.stores.threads.getThreadOverlayState({ backend, threadId });
    const cwd = await this.host().resolveThreadEnvironmentCwd(backend, threadId, overlay);
    return immutableReviewDiffHash({ ...request, cwd });
  }

  private async validateAgentToolReviewModelSettings(params: {
    reviewBackend: AppServerBackendKind;
    parentBackend: AppServerBackendKind;
    parentThreadId: string;
    runMode?: StartReviewRequest["runMode"];
    target: AppServerReviewTarget;
    afterReview?: StartReviewRequest["afterReview"];
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    fastMode?: boolean;
  }): Promise<
    | {
        ok: true;
        value: {
          model?: string;
          reasoningEffort?: string;
          serviceTier?: string;
          fastMode?: boolean;
        };
      }
    | {
        ok: false;
        code: PwrAgentThreadOrchestrationErrorCode;
        message: string;
      }
  > {
    const {
      reviewBackend,
      parentBackend,
      parentThreadId,
      runMode,
      target,
      afterReview,
      model,
      reasoningEffort,
      serviceTier,
      fastMode,
    } = params;
    if (runMode === "claude-code-review") {
      if (!claudeCodeReviewTakesTarget(target)) {
        return {
          ok: false,
          code: "invalid_arguments",
          message:
            `Claude Code's /code-review has no form for target.type "${target.type}". Supported targets: uncommittedChanges, pullRequest, pullRequests, branch, path.`,
        };
      }
      if (model !== undefined || serviceTier !== undefined || fastMode !== undefined) {
        return {
          ok: false,
          code: "invalid_arguments",
          message:
            "Claude Code's /code-review uses this thread's model and does not accept model, serviceTier, or fastMode overrides. Use runMode pwragent-sub-agent with a supported reviewBackend to pick another model.",
        };
      }
      let resolvedEffort: string | undefined;
      if (reasoningEffort !== undefined) {
        const matched = CLAUDE_CODE_REVIEW_LEVELS.find(
          (level) => level.toLowerCase() === reasoningEffort.toLowerCase(),
        );
        if (!matched) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: `Claude Code's /code-review does not accept reasoningEffort "${reasoningEffort}". Available levels: ${CLAUDE_CODE_REVIEW_LEVELS.join(", ")}.`,
          };
        }
        resolvedEffort = matched;
      }
      if (target.type === "branch" || target.type === "path") {
        try {
          claudeCodeReviewCommand({
            target,
            ...(resolvedEffort ? { level: resolvedEffort } : {}),
            ...(afterReview === "auto-fix" ? { fix: true } : {}),
          });
        } catch (error) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return {
        ok: true,
        value: {
          ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
        },
      };
    }

    if (
      model === undefined
      && reasoningEffort === undefined
      && serviceTier === undefined
      && fastMode === undefined
    ) {
      return { ok: true, value: {} };
    }

    if (reviewBackend !== "codex") {
      if (fastMode === true) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `fastMode is only supported for Codex reviews, not ${reviewBackend}.`,
        };
      }
      if (serviceTier !== undefined) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `serviceTier is only supported for Codex reviews, not ${reviewBackend}.`,
        };
      }
    }

    const launchpadOptions = reviewBackend === "codex"
      ? buildLaunchpadOptions(
          "codex",
          await this.host().readCodexDefaultModelsOnce("review-start"),
          { allowFallbackModels: false },
        )
      : await this.host().getBackendLaunchpadOptions(reviewBackend, "review-start");
    const availableModels = launchpadOptions?.models ?? [];
    const describeModel = (option: { id: string; label?: string }) =>
      option.label && option.label !== option.id
        ? `${option.id} (${option.label})`
        : option.id;

    let resolvedModel = model;
    if (model !== undefined) {
      const reference = resolveModelOptionReference(availableModels, model);
      if (reference.candidates.length > 1) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `model="${model}" matches several models for ${reviewBackend}: ${reference.candidates.map(describeModel).join(", ")}. Pass one exact model id.`,
        };
      }
      if ((reviewBackend === "codex" || availableModels.length > 0) && !reference.id) {
        const available = availableModels.map(describeModel).join(", ");
        const grokGuidance =
          /grok/i.test(model) && reviewBackend !== "acp:grok"
            ? ' To review with Grok, pass reviewBackend="acp:grok" and a Grok model id.'
            : "";
        return {
          ok: false,
          code: "invalid_arguments",
          message: available
            ? `model="${model}" is not available for reviewBackend="${reviewBackend}". Available models: ${available}.${grokGuidance}`
            : `model="${model}" is not available for reviewBackend="${reviewBackend}". Model discovery returned no available models.${grokGuidance}`,
        };
      }
      resolvedModel = reference.id ?? model;
    }

    const overlay =
      resolvedModel === undefined && reviewBackend === parentBackend
        ? await this.context.stores.threads.getThreadOverlayState({
            backend: parentBackend,
            threadId: parentThreadId,
          })
        : undefined;
    const selectedOption = resolvedModel !== undefined
      ? availableModels.find((option) => option.id === resolvedModel)
      : modelOptionFor(reviewBackend, launchpadOptions, [overlay?.model]);

    let resolvedReasoningEffort = reasoningEffort;
    if (reasoningEffort !== undefined) {
      if (selectedOption?.supportsReasoning === false) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `${describeModel(selectedOption)} does not support reasoningEffort.`,
        };
      }
      const efforts = selectedOption
        ? reasoningEffortsForModel(launchpadOptions, selectedOption)
        : (launchpadOptions?.reasoningEfforts ?? []);
      if (efforts.length > 0) {
        const matched = efforts.find(
          (entry) => entry.toLowerCase() === reasoningEffort.toLowerCase(),
        );
        if (!matched) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: `${selectedOption ? describeModel(selectedOption) : reviewBackend} does not offer reasoningEffort "${reasoningEffort}". Available efforts: ${efforts.join(", ")}.`,
          };
        }
        resolvedReasoningEffort = matched;
      }
    }

    if (reviewBackend === "codex" && fastMode === true && selectedOption && !selectedOption.supportsFast) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: `${describeModel(selectedOption)} does not support fastMode.`,
      };
    }
    let resolvedServiceTier = serviceTier;
    if (reviewBackend === "codex" && serviceTier !== undefined) {
      const normalizedTier = serviceTier.trim().toLowerCase();
      const supportedCodexServiceTiers = ["fast", "priority", "flex", "ultrafast"] as const;
      if (!(supportedCodexServiceTiers as readonly string[]).includes(normalizedTier)) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `Unknown Codex serviceTier "${serviceTier}". Supported values: ${supportedCodexServiceTiers.join(", ")}.`,
        };
      }
      if (
        (normalizedTier === "fast" || normalizedTier === "priority")
        && selectedOption
        && !selectedOption.supportsFast
      ) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `${describeModel(selectedOption)} does not support serviceTier "${normalizedTier}".`,
        };
      }
      if (
        normalizedTier === "ultrafast"
        && selectedOption
        && !selectedOption.serviceTiers?.includes("ultrafast")
      ) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `${describeModel(selectedOption)} does not support serviceTier "ultrafast".`,
        };
      }
      if ((normalizedTier === "fast" || normalizedTier === "priority") && fastMode === false) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `serviceTier "${normalizedTier}" conflicts with fastMode=false. Omit fastMode or pass fastMode=true.`,
        };
      }
      if ((normalizedTier === "flex" || normalizedTier === "ultrafast") && fastMode === true) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: `serviceTier "${normalizedTier}" conflicts with fastMode=true. Omit fastMode or pass fastMode=false.`,
        };
      }
      resolvedServiceTier = normalizedTier;
    }

    return {
      ok: true,
      value: {
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
        ...(resolvedServiceTier ? { serviceTier: resolvedServiceTier } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
      },
    };
  }

  async startReviewFromAgentTool(
    request: PwrAgentThreadOrchestrationRequest<"start_review">,
  ): Promise<PwrAgentThreadOrchestrationResponse> {
    const invokingTurnId = request.context.turnId?.trim();
    if (
      !invokingTurnId ||
      !this.host().isLiveDynamicToolCall(request.context.backend, {
        threadId: request.context.threadId,
        turnId: invokingTurnId,
      })
    ) {
      return threadOrchestrationFailure(
        "forbidden",
        "start_review must be invoked from a live turn on the thread being reviewed.",
      );
    }
    if (
      isAcpBackendId(request.context.backend)
      && !this.context.providers.acp.supportsManagedReview(request.context.backend)
    ) {
      return threadOrchestrationFailure(
        "unsupported_backend",
        "Selected backend does not support review/start.",
      );
    }
    try {
      const { backend, threadId } = request.context;
      // Capture access while the requesting turn is live. An operator's
      // later switch to Full Access on the parent cannot grant it to the
      // queued review.
      const caller = backend === "acp:antigravity"
        ? this.context.providers.acp.getSession(backend, threadId) : undefined;
      let cachedOverlay: ThreadOverlayState | null | undefined;
      const readThreadOverlay = async (): Promise<ThreadOverlayState | undefined> => {
        if (cachedOverlay === undefined) {
          cachedOverlay = (await this.context.stores.threads.getThreadOverlayState({
            backend,
            threadId,
          })) ?? null;
        }
        return cachedOverlay ?? undefined;
      };
      const {
        target,
        cwd,
        runMode: requestedRunMode,
        afterReview,
        continuation,
        reviewBackend: requestedReviewBackend,
        model: requestedModel,
        reasoningEffort: requestedReasoningEffort,
        serviceTier: requestedServiceTier,
        fastMode: requestedFastMode,
      } = request.args;
      const turn = { backend, threadId, turnId: invokingTurnId };
      const idempotencyKey = JSON.stringify(["agent-review", invokingTurnId]);
      // Derived from the compile-time policy key list so no option can be dropped from deduping.
      const requestKey = JSON.stringify(START_REVIEW_TOOL_ARG_KEYS.map((key) => request.args[key]));
      const isOperatorTurn = (): boolean =>
        !this.host().isReviewFixTurn(turn)
        && isOperatorReviewInput(this.host().currentTurnInputSource(turn));
      const checkAdmission = (): PwrAgentThreadOrchestrationResponse | undefined => {
        if (!this.host().isLiveDynamicToolCall(backend, turn)) {
          return threadOrchestrationFailure("forbidden", "The requesting turn has ended. No review was scheduled.");
        }
        if (this.host().isReviewFixTurn(turn)) {
          return this.agentReviewRefused("review_fix_turn");
        }
        this.observeOperatorReviewInput(turn, this.host().currentTurnInputSource(turn));
        const previous = this.context.turnState.reviewQueue.findRequest(turn, idempotencyKey, true);
        if (previous) {
          if (previous.agentRequestKey === requestKey && previous.status === "scheduled") {
            return this.scheduledAgentReviewResult(previous);
          }
          return this.agentReviewRefused("duplicate_turn");
        }
        return undefined;
      };
      const existing = checkAdmission();
      if (existing) return existing;
      const budget = this.context.stores.reviews.readAgentReviewBudget(turn);
      const refusal = canClaimAgentReview(budget, {
        ...turn, isOperatorTurn: isOperatorTurn(),
      });
      const pullRequestKeys = requestedPullRequestKeys(target);
      const lookup = this.reviewPullRequestLookup;
      const canonicalizePrKey = this.canonicalizePrKey;
      const scopedRepair = refusal === "after_repair" && budget?.repairedPullRequestKeys?.length
        && this.host().currentTurnInputSource(turn) === "automation";
      if (scopedRepair && target.type !== "pullRequest") {
        return threadOrchestrationFailure("forbidden",
          `${AFTER_REPAIR_REVIEW_REFUSAL} An operator-requested first review of a different PR requires an explicit pullRequest target created after all repaired PRs merged.`);
      }
      const repairs = scopedRepair && lookup ? requiredReviewMerges(budget, pullRequestKeys, canonicalizePrKey) : undefined;
      if (refusal && !repairs) return this.agentReviewRefused(refusal);

      const combined = target.type === "pullRequests";
      const claudeOnlyTarget = target.type === "branch" || target.type === "path";
      if (combined && afterReview === "auto-fix") {
        return threadOrchestrationFailure(
          "invalid_arguments",
          "Auto-fix is not supported for a combined multi-PR review.",
        );
      }
      if (combined && requestedRunMode === "codex-sub-agent") {
        return threadOrchestrationFailure("invalid_arguments", "A combined review requires PwrAgent Sub Agent or Claude Code.");
      }
      if (claudeOnlyTarget && requestedRunMode && requestedRunMode !== "claude-code-review") {
        return threadOrchestrationFailure(
          "invalid_arguments",
          "A branch or path review runs only as Claude Code's /code-review.",
        );
      }
      if (requestedReviewBackend !== undefined && !isAppServerBackendKind(requestedReviewBackend)) {
        return threadOrchestrationFailure(
          "invalid_arguments",
          `Unknown reviewBackend "${requestedReviewBackend}". Pass a registered backend id such as codex, acp:grok, acp:gemini, or acp:antigravity.`,
        );
      }
      if (requestedRunMode === "claude-code-review" && requestedReviewBackend && requestedReviewBackend !== "claude") {
        return threadOrchestrationFailure(
          "invalid_arguments",
          "Claude Code's /code-review runs only in a Claude thread, as its own reviewer.",
        );
      }
      const explicitClaudeReviewer = backend === "claude" && requestedReviewBackend === "claude";
      const claudeCodeReview =
        (combined || claudeOnlyTarget || explicitClaudeReviewer || requestedRunMode === "claude-code-review")
        && (!requestedReviewBackend || requestedReviewBackend === "claude")
        && prefersClaudeCodeReview({
          ownerSummary: backend === "claude" ? this.context.providers.claude.summary() : undefined,
          requestedRunMode:
            (claudeOnlyTarget || explicitClaudeReviewer) && !requestedRunMode
              ? "claude-code-review"
              : requestedRunMode,
          thread: { source: backend },
        });
      if (requestedRunMode === "claude-code-review" && !claudeCodeReview) {
        return threadOrchestrationFailure("unsupported_backend", "Claude Code's /code-review runs only in a compatible Claude thread.");
      }
      if (claudeOnlyTarget && !claudeCodeReview) {
        return threadOrchestrationFailure(
          "unsupported_backend",
          "A branch or path review runs only as Claude Code's /code-review in a compatible Claude thread.",
        );
      }
      const hasExplicitModelArgs =
        requestedModel !== undefined
        || requestedReasoningEffort !== undefined
        || requestedServiceTier !== undefined
        || requestedFastMode !== undefined;
      const primaryCwd = cwd && (backend === "codex" || backend === "claude")
        ? await this.host().resolveThreadEnvironmentCwd(
            backend, threadId, await readThreadOverlay(),
          )
        : undefined;
      const anotherWorkspace = Boolean(
        primaryCwd
        && cwd
        && normalizeLinkedDirectoryIdentityPath(primaryCwd) !== normalizeLinkedDirectoryIdentityPath(cwd),
      );
      if (backend === "codex" && anotherWorkspace && requestedRunMode === "codex-sub-agent") {
        return threadOrchestrationFailure(
          "invalid_arguments",
          "PwrAgent Sub Agent is required for a secondary workspace.",
        );
      }
      let runMode = requestedRunMode;
      if (claudeOnlyTarget && runMode === undefined) {
        runMode = "claude-code-review";
      } else if (combined && runMode === undefined) {
        const allowClaudeForCombined =
          claudeCodeReview
          && (!requestedReviewBackend || requestedReviewBackend === "claude")
          && (!anotherWorkspace || requestedReviewBackend === "claude");
        runMode = allowClaudeForCombined ? "claude-code-review" : "pwragent-sub-agent";
      } else if (explicitClaudeReviewer && claudeCodeReview && runMode === undefined) {
        runMode = "claude-code-review";
      } else if (
        runMode === undefined
        && (
          (requestedReviewBackend && requestedReviewBackend !== backend)
          || hasExplicitModelArgs
          || (backend === "codex" && anotherWorkspace && target.type === "pullRequest")
        )
      ) {
        // One-off model/effort overrides, cross-provider reviewers, and
        // secondary-workspace PR reviews run in an isolated PwrAgent Sub Agent
        // child so native Codex review/start neither mutates the live parent
        // session nor rejects a linked workspace.
        runMode = "pwragent-sub-agent";
      }
      if (runMode === "claude-code-review" && anotherWorkspace) {
        return threadOrchestrationFailure(
          "invalid_arguments",
          "Claude Code reviews this thread's own workspace. Choose PwrAgent Sub Agent to review another project.",
        );
      }

      // Choose the reviewer before queuing, while the tool can report an unavailable engine.
      let reviewBackend: AppServerBackendKind | undefined;
      if (runMode === "claude-code-review") {
        reviewBackend = backend;
      } else if (requestedReviewBackend) {
        try {
          this.assertReviewBackendSupported(requestedReviewBackend);
        } catch (error) {
          return threadOrchestrationFailure(
            "unsupported_backend",
            error instanceof Error ? error.message : String(error),
          );
        }
        reviewBackend = requestedReviewBackend;
      } else {
        reviewBackend = await this.resolveAgentToolReviewBackend(
          backend,
          combined || runMode === "pwragent-sub-agent",
        );
      }
      if (!reviewBackend) {
        return threadOrchestrationFailure(
          "unsupported_backend",
          `${backend} cannot run reviews, and no other installed provider can run one for this thread.`,
        );
      }
      const agentCallerExecutionMode =
        reviewBackend === "acp:grok"
        && typeof this.host().resolveAgentCallerExecutionMode === "function"
          ? await this.host().resolveAgentCallerExecutionMode({
              backend,
              threadId,
              turnId: invokingTurnId,
              overlay: await readThreadOverlay(),
            })
          : undefined;
      const reviewBackendDiffers = reviewBackend !== backend;
      if ((reviewBackendDiffers || reviewBackend !== "codex") && runMode === "codex-sub-agent") {
        return threadOrchestrationFailure(
          "invalid_arguments",
          `This thread's reviews run on ${reviewBackend}, which requires runMode pwragent-sub-agent.`,
        );
      }
      const validatedModel = await this.validateAgentToolReviewModelSettings({
        reviewBackend,
        parentBackend: backend,
        parentThreadId: threadId,
        runMode,
        target,
        afterReview,
        model: requestedModel,
        reasoningEffort: requestedReasoningEffort,
        serviceTier: requestedServiceTier,
        fastMode: requestedFastMode,
      });
      if (!validatedModel.ok) {
        return threadOrchestrationFailure(validatedModel.code, validatedModel.message);
      }
      const checkReviewHistory = (
        candidateTarget: AppServerReviewTarget,
        verifiedPr?: PrSummary,
      ): PwrAgentThreadOrchestrationResponse | undefined => {
        if (isOperatorTurn()) return undefined;
        const reviews = this.host().threadTodoHandler?.reviews;
        if (repairs) {
          // Only a first review qualifies, even after a push. Check beyond
          // the list limit, and still check the authoritative head once resolved.
          const key = pullRequestKeys?.[0];
          if (!key || !reviews?.hasMatchingReview) return this.agentReviewRefused("after_repair");
          const current = canonicalizePrKey(key);
          const covered = reviews.hasMatchingReview({ backend, threadId }, (review) =>
            reviewedPullRequestKeys(review.context).some((recorded) => canonicalizePrKey(recorded) === current)
            || Boolean(verifiedPr?.headSha && reviewCoversCommit(review, verifiedPr.headSha, false, verifiedPr)));
          return covered ? this.agentReviewRefused("already_reviewed") : undefined;
        }
        if (
          candidateTarget.type !== "commit"
          && candidateTarget.type !== "pullRequest"
          && candidateTarget.type !== "pullRequests"
        ) {
          return undefined;
        }
        // Only compare authoritative commit SHAs or resolved PR snapshots;
        // never refuse on stale cached overlay PR headSha values.
        if (
          (candidateTarget.type === "pullRequest" && !candidateTarget.snapshot)
          || (candidateTarget.type === "pullRequests" && candidateTarget.pullRequests.some((member) => !member.snapshot))
        ) {
          return undefined;
        }
        const recordedReviews = reviews?.list({ backend, threadId }, "all") ?? [];
        return isTargetCoveredByRecordedReviews({ target: candidateTarget }, recordedReviews)
          ? this.agentReviewRefused("already_reviewed") : undefined;
      };
      // Re-check turn liveness and concurrent admission after async model/overlay
      // validation so a dead turn cannot create a require_human_dispatch To-Do card.
      const postValidationAdmission = checkAdmission() ?? checkReviewHistory(target);
      if (postValidationAdmission) return postValidationAdmission;
      // Establish eligibility before even a manual-dispatch redirect. Repeat
      // the checks after the forge read and again in the atomic claim below.
      const stillAttached = async (pr: PrSummary): Promise<boolean> => {
        const overlay = await this.context.stores.threads.getThreadOverlayState({ backend, threadId });
        return Boolean(lookup && this.reviewPullRequestLookup === lookup
          && attachedReviewPullRequest(pr.url, overlay?.prs ?? [], lookup.aliases));
      };
      let verifiedPr: PrSummary | undefined;
      if (repairs && lookup && target.type === "pullRequest") {
        const statusKeys = reviewRepairStatusKeys(repairs, canonicalizePrKey);
        const [overlay, statuses] = await Promise.all([
          this.context.stores.threads.getThreadOverlayState({ backend, threadId }),
          this.context.stores.pullRequests.readPrStatusCache(statusKeys),
        ]);
        verifiedPr = await resolvePostRepairPullRequest(target, overlay?.prs ?? [], repairs, statuses, lookup);
        if (!verifiedPr || !await stillAttached(verifiedPr)) return this.agentReviewRefused("after_repair");
        const stopped = checkAdmission();
        if (stopped) return stopped;
        const changed = canClaimAgentReview(this.context.stores.reviews.readAgentReviewBudget(turn), {
          ...turn, pullRequestKeys, mergedRepairKeys: repairs, canonicalizePrKey,
        });
        if (changed) return this.agentReviewRefused(changed);
      }
      const reviewPolicy = evaluateDesktopProviderAutomationPolicy({
        provider: reviewBackend,
        callerOrigin: "review_agent",
      });
      if (reviewPolicy.decision === "require_human_dispatch") {
        if (verifiedPr) {
          const covered = checkReviewHistory(target, verifiedPr);
          if (covered) return covered;
        }
        const reason =
          reviewPolicy.reason
          ?? formatProviderAutomationRestrictionReason({ provider: reviewBackend });
        backendRegistryLog.warn("blocked agent start_review targeting restricted provider", {
          backend,
          reviewBackend,
          threadId,
          reason,
        });
        const todoHandler = this.host().threadTodoHandler;
        if (todoHandler) {
          try {
            const created = await todoHandler.add(
              { backend, threadId },
              buildReviewRedirectTodoInput({
                reviewBackend,
                target,
                reason,
                ...(runMode ? { runMode } : {}),
                ...(afterReview ? { afterReview } : {}),
                ...(validatedModel.value.model ? { model: validatedModel.value.model } : {}),
                ...(validatedModel.value.reasoningEffort
                  ? { reasoningEffort: validatedModel.value.reasoningEffort }
                  : {}),
              }),
            );
            const providerLabel = providerAutomationDisplayName(reviewBackend);
            return {
              ok: true,
              data: {
                redirectedToTodo: true,
                disposition: "redirected_to_todo",
                backend,
                threadId,
                reviewBackend,
                reason,
                message: `${providerLabel} (${reviewBackend}) requires direct operator dispatch, so PwrAgent did not schedule an automated review. Created start_review to-do card "${created.todo.title}" (id: ${created.todo.id}) on this thread for the operator to launch directly.`,
                todo: {
                  id: created.todo.id,
                  title: created.todo.title,
                  actionType: "start_review",
                },
              },
            };
          } catch (todoError) {
            backendRegistryLog.warn("could not create redirect start_review to-do card", {
              backend,
              reviewBackend,
              threadId,
              error: todoError instanceof Error ? todoError.message : String(todoError),
            });
          }
        }
        return threadOrchestrationFailure(
          PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
          `${reason} Raise a start_review to-do card or choose an unrestricted review provider.`,
          { backend, reviewBackend, threadId },
        );
      }
      const agentAntigravityAccess = reviewBackend === "acp:antigravity" ? {
        fullAccess: caller?.executionMode === "full-access" && caller.antigravityFullAccessConfirmed === true,
      } : undefined;
      const origin = runMode === "claude-code-review" ? await this.host().readTurnCausalMessagingOrigin(request.context) : undefined;
      if (origin?.causalMessagingAmbiguous || ((origin?.kind === "messaging" || origin?.messaging) && !origin.causalMessagingSource)) {
        return threadOrchestrationFailure("forbidden", "Claude Code review could not preserve the requesting contact's permissions.");
      }
      const requestedBy = await this.host().registeredWorkContext(request.context);
      // Stamp reviewBackend whenever the agent explicitly picked a reviewer or
      // model settings so startReviewWithTerminalEvidence does not persist
      // one-off review overrides onto the parent thread's overlay store.
      const hasExplicitReviewerSettings = Boolean(
        requestedReviewBackend
        || validatedModel.value.model
        || validatedModel.value.reasoningEffort
        || validatedModel.value.serviceTier
        || validatedModel.value.fastMode !== undefined,
      );
      const includeReviewBackend =
        runMode !== "claude-code-review" && (reviewBackendDiffers || hasExplicitReviewerSettings);
      const [preparedResult, ancestry] = await Promise.all([
        this.prepareReviewRequest({
          backend,
          threadId,
          target,
          runMode,
          ...(afterReview ? { afterReview } : {}),
          ...(continuation ? { continuation } : {}),
          delivery: "inline",
          ...(origin?.causalMessagingSource ? { messagingSource: origin.causalMessagingSource } : {}),
          ...(Object.keys(requestedBy).length ? { requestedBy } : {}),
          ...(includeReviewBackend ? { reviewBackend } : {}),
          ...(validatedModel.value.model ? { model: validatedModel.value.model } : {}),
          ...(validatedModel.value.reasoningEffort ? { reasoningEffort: validatedModel.value.reasoningEffort } : {}),
          ...(validatedModel.value.serviceTier ? { serviceTier: validatedModel.value.serviceTier } : {}),
          ...(validatedModel.value.fastMode !== undefined ? { fastMode: validatedModel.value.fastMode } : {}),
          ...(cwd ? { cwd } : {}),
        }, false, verifiedPr).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        this.host().readDelegatedTurnAncestry(request.context),
      ]);
      if (!preparedResult.ok) {
        return threadOrchestrationFailure(
          "invalid_arguments",
          preparedResult.error instanceof Error ? preparedResult.error.message : String(preparedResult.error),
        );
      }
      const prepared = preparedResult.value;
      if (repairs && (prepared.target.type !== "pullRequest" || !prepared.target.snapshot
        || buildPullRequestStatusKey(prepared.target.snapshot.pullRequest) !== pullRequestKeys?.[0])) {
        return this.agentReviewRefused("after_repair");
      }
      const diff = await this.resolveAgentReviewDiff(prepared);
      if (verifiedPr && !await stillAttached(verifiedPr)) return this.agentReviewRefused("after_repair");
      // Resolution yields to other calls and terminal events. Check and claim
      // together synchronously, before any new request can consume the same admission.
      const concurrent = checkAdmission() ?? checkReviewHistory(prepared.target, verifiedPr);
      if (concurrent) return concurrent;
      if (continuation && evaluateDesktopProviderAutomationPolicy({
        provider: backend, callerOrigin: "automation",
      }).decision === "require_human_dispatch") {
        return threadOrchestrationFailure(
          "forbidden",
          `${providerAutomationDisplayName(backend)} requires manual dispatch on this thread. No review was scheduled. Retry without continuation and ask the operator to send the next instruction after review.`,
        );
      }
      const operatorTurn = isOperatorTurn();
      this.host().assertThreadOwnership();
      const claimRefusal = this.context.stores.reviews.claimAgentReview({
        ...turn, isOperatorTurn: operatorTurn, diff, pullRequestKeys, mergedRepairKeys: repairs, canonicalizePrKey,
      });
      if (claimRefusal) return this.agentReviewRefused(claimRefusal);
      const pending = this.scheduleReviewStart({
        agentRequestKey: requestKey,
        agentAntigravityAccess,
        agentCallerExecutionMode,
        invokingTurnId,
        turnAttribution: ancestry,
        idempotencyKey,
        request: prepared,
      });
      return this.scheduledAgentReviewResult(pending);
    } catch (error) {
      return threadOrchestrationFailure(
        "internal_error",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private agentReviewRefused(reason: AgentReviewRefusal): PwrAgentThreadOrchestrationResponse {
    switch (reason) {
      case "duplicate_turn":
        return threadOrchestrationFailure("forbidden", "A review was already requested in this turn. Do not submit another.");
      case "duplicate_diff":
        return threadOrchestrationFailure(
          "forbidden",
          "A review of this exact change was already requested. Use the existing review and report its status.",
        );
      case "limit":
        return threadOrchestrationFailure(
          "forbidden",
          `PwrAgent stopped after ${AGENT_REVIEW_LIMIT} agent-requested reviews on this thread. Report the current review and CI status, then wait for the operator. Do not retry or schedule another review.`,
        );
      case "review_fix_turn":
        return threadOrchestrationFailure("forbidden", REPAIR_REVIEW_REFUSAL);
      case "after_repair":
        return threadOrchestrationFailure("forbidden", AFTER_REPAIR_REVIEW_REFUSAL);
      case "already_reviewed":
        return threadOrchestrationFailure("forbidden", ALREADY_REVIEWED_REFUSAL);
    }
  }

  private scheduledAgentReviewResult(pending: PendingReviewStartRecord): PwrAgentThreadOrchestrationResponse {
    const {
      reviewBackend,
      runMode,
      afterReview,
      continuation,
      model,
      reasoningEffort,
      serviceTier,
      fastMode,
      cwd,
      target,
    } = pending.request;
    const providerDiffers = Boolean(reviewBackend && reviewBackend !== pending.backend);
    const providerName = reviewBackend
      ? (isAcpBackendId(reviewBackend) ? reviewBackend : BACKEND_LABELS[reviewBackend])
      : undefined;
    return {
      ok: true,
      data: {
        backend: pending.backend,
        threadId: pending.threadId,
        pendingReviewId: pending.pendingReviewId,
        ...(continuation ? { continuation } : {}),
        status: "scheduled",
        target,
        ...(runMode ? { runMode } : {}),
        ...(afterReview ? { afterReview } : {}),
        ...(reviewBackend ? { reviewBackend } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
        ...(cwd ? { cwd } : {}),
        invokingTurnId: pending.invokingTurnId,
        createdAt: pending.createdAt,
        message: continuation
          ? `Review scheduled${providerDiffers && providerName ? ` on ${providerName}` : ""}. End this turn. PwrAgent will resume this thread after the review and any requested Auto-fix succeed. Do not schedule a follow-up.`
          : providerDiffers && providerName
            ? `Review scheduled to run on ${providerName}. Stop work and let this turn complete; PwrAgent will start the review automatically.`
            : "Review scheduled. Stop work and let this turn complete; PwrAgent will start the review automatically.",
      } satisfies StartReviewToolResult,
    };
  }

  /**
   * Item types forwarded from a managed review's hidden child thread onto its
   * parent transcript.
   *
   * An ALLOWLIST, deliberately. The child's final assistant message is the raw
   * JSON findings blob and its reasoning is model prose; forwarding either
   * would render them as parent-thread messages. A denylist would leak both the
   * moment a provider adds a type. An unknown type going unforwarded costs a
   * missing progress row, which is the far cheaper failure.
   */
  private static readonly MANAGED_REVIEW_FORWARDED_ITEM_TYPES = new Set([
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "patchApply",
    "toolCall",
    "webSearch",
  ]);

  /**
   * Streaming refinements of an already-forwarded item. These carry no item
   * envelope of their own, so they are matched by method and rewritten onto the
   * parent unconditionally — they only ever refine an item the allowlist above
   * already let through.
   */
  private static readonly MANAGED_REVIEW_FORWARDED_METHODS = new Set([
    "item/commandExecution/outputDelta",
    "item/fileChange/outputDelta",
    "item/mcpToolCall/progress",
  ]);

  /**
   * Mirror a managed review sub-agent's tool activity onto the thread being
   * reviewed, so an in-flight review shows what it is doing instead of a silent
   * gap between "started" and the findings.
   *
   * Deliberately transient: the forwarded copies are events only, never
   * persisted. They live in the renderer's in-memory session state for as long
   * as the thread stays loaded and vanish on reload or eviction. That is the
   * intended lifetime — the review's *findings* are durable in the overlay via
   * `upsertManagedReviewEntry`, so nothing an operator still needs to read is
   * lost when the breadcrumb goes. It also keeps command output out of sqlite,
   * which `docs/thread-history-persistence.md` requires.
   */
  async forwardManagedReviewActivity(event: AgentEvent): Promise<void> {
    const method = event.notification.method;
    if (method === "turn/started") {
      const startedParams = event.notification.params as {
        threadId?: unknown;
        turnId?: unknown;
        model?: unknown;
        effort?: unknown;
        reasoningEffort?: unknown;
        turn?: { id?: unknown; model?: unknown; effort?: unknown; reasoningEffort?: unknown };
      };
      const threadId = typeof startedParams.threadId === "string" ? startedParams.threadId : undefined;
      if (threadId) {
        const turnId = typeof startedParams.turn?.id === "string"
          ? startedParams.turn.id
          : typeof startedParams.turnId === "string"
            ? startedParams.turnId
            : undefined;
        const active = this.findManagedReviewForChildRequest({
          backend: event.backend,
          reviewThreadId: threadId,
          ...(turnId ? { turnId } : {}),
        });
        const observedModel = typeof startedParams.turn?.model === "string" && startedParams.turn.model.trim()
          ? startedParams.turn.model.trim()
          : typeof startedParams.model === "string" && startedParams.model.trim()
            ? startedParams.model.trim()
            : undefined;
        const startedTurn = startedParams.turn as { reasoningEffort?: unknown; reasoning_effort?: unknown; effort?: unknown } | undefined;
        const startedRoot = startedParams as { reasoningEffort?: unknown; reasoning_effort?: unknown; effort?: unknown };
        const observedEffort = typeof startedTurn?.reasoningEffort === "string" && startedTurn.reasoningEffort.trim()
          ? startedTurn.reasoningEffort.trim()
          : typeof startedTurn?.reasoning_effort === "string" && startedTurn.reasoning_effort.trim()
            ? startedTurn.reasoning_effort.trim()
            : typeof startedTurn?.effort === "string" && startedTurn.effort.trim()
              ? startedTurn.effort.trim()
              : typeof startedRoot.reasoningEffort === "string" && startedRoot.reasoningEffort.trim()
                ? startedRoot.reasoningEffort.trim()
                : typeof startedRoot.reasoning_effort === "string" && startedRoot.reasoning_effort.trim()
                  ? startedRoot.reasoning_effort.trim()
                  : typeof startedRoot.effort === "string" && startedRoot.effort.trim()
                    ? startedRoot.effort.trim()
                    : undefined;
        if (active?.privatePrReview) {
          this.recordPrivateReviewObservation(active, observedModel, observedEffort);
        } else {
          this.bufferPrivateReviewObservation(event.backend, threadId, turnId, observedModel, observedEffort);
        }
      }
    } else if (method === "turn/modelRerouted") {
      const reroutedParams = event.notification.params as {
        threadId?: unknown;
        turnId?: unknown;
        toModel?: unknown;
      };
      const threadId = typeof reroutedParams.threadId === "string" ? reroutedParams.threadId : undefined;
      const toModel = typeof reroutedParams.toModel === "string" ? reroutedParams.toModel.trim() : "";
      if (threadId && toModel) {
        const turnId = typeof reroutedParams.turnId === "string" ? reroutedParams.turnId : undefined;
        const active = this.findManagedReviewForChildRequest({
          backend: event.backend,
          reviewThreadId: threadId,
          ...(turnId ? { turnId } : {}),
        });
        if (active?.privatePrReview) {
          this.recordPrivateReviewObservation(active, toModel, undefined);
        } else {
          this.bufferPrivateReviewObservation(event.backend, threadId, turnId, toModel, undefined);
        }
      }
    }
    const isItemEnvelope =
      method === "item/started" || method === "item/completed";
    if (
      !isItemEnvelope
      && !ManagedReviewService.MANAGED_REVIEW_FORWARDED_METHODS.has(method)
    ) {
      return;
    }
    const params = event.notification.params as {
      threadId?: unknown;
      turnId?: unknown;
      itemId?: unknown;
      item?: { id?: unknown; type?: unknown };
    };
    const childThreadId =
      typeof params.threadId === "string" ? params.threadId : undefined;
    if (!childThreadId) {
      return;
    }
    const record = this.findManagedReviewForChildRequest({
      backend: event.backend,
      reviewThreadId: childThreadId,
      ...(typeof params.turnId === "string" ? { turnId: params.turnId } : {}),
    });
    // Only a managed review child has a record here; a normal thread's own
    // items never match, which is also what stops the forwarded copy (addressed
    // to the parent) from being forwarded again. Isolated private PR reviews
    // have no owning thread and never forward activity onto any parent.
    if (!record || record.reviewThreadId === record.parentThreadId || record.privatePrReview) {
      return;
    }
    if (isItemEnvelope) {
      const itemType =
        typeof params.item?.type === "string" ? params.item.type : undefined;
      if (
        !itemType
        || !ManagedReviewService.MANAGED_REVIEW_FORWARDED_ITEM_TYPES.has(itemType)
      ) {
        return;
      }
    }
    // Namespace every id so a forwarded item can never collide with a real
    // item on the parent thread, and group it under the review's turn so it
    // nests with the review entry rather than floating at the transcript tail.
    const namespaceId = (value: unknown): string | undefined =>
      typeof value === "string" ? `managed-review:${value}` : undefined;
    const forwardedItemId = namespaceId(params.item?.id);
    const forwardedRefId = namespaceId(params.itemId);
    // Straight to listeners, NOT back through `emit`. The forwarded copy is a
    // view of activity the child thread already recorded; replaying it through
    // the pipeline would write a second tool-invocation row per item and add
    // parent-keyed entries to the file-change approval-context cache.
    await this.host().emitToListeners({
      backend: record.parentBackend,
      notification: {
        ...event.notification,
        params: {
          ...(event.notification.params as Record<string, unknown>),
          threadId: record.parentThreadId,
          turnId: record.turnId,
          ...(forwardedRefId ? { itemId: forwardedRefId } : {}),
          ...(params.item && forwardedItemId
            ? { item: { ...params.item, id: forwardedItemId } }
            : {}),
        },
      },
    } as AgentEvent);
  }

  private resolveInlineNativeCodexReviewRootTurnId(
    threadId: string,
    turnId: string,
  ): string | undefined {
    const roots = this.context.turnState.reviewRootsForInterrupt(threadId, turnId);
    if (!roots.size) return undefined;
    for (const record of this.context.turnState.liveReviewsForChild("codex", threadId)?.values() ?? []) {
      if (record.mode === "native" && record.parentThreadId === threadId && roots.has(record.turnId)) return record.turnId;
    }
    // The live card may already have settled. Probe retained metadata only for
    // mapped outer IDs, preserving history insertion order when mappings overlap.
    let first: { record: ReviewSubAgentRecord; order: number } | undefined;
    for (const root of roots) {
      const entry = this.reviewSubAgentsByReviewTurn.get(buildReviewSubAgentKey("codex", threadId, root));
      if (entry?.record.mode === "native" && entry.record.reviewThreadId === threadId && entry.record.parentThreadId === threadId
        && (!first || entry.order < first.order)) first = entry;
    }
    return first?.record.turnId;
  }

  /**
   * Resolve the owner's review turn ID for an active or recently started review
   * when Codex emits a review item on a mismatched inner turn ID.
   */
  resolveReviewTurnId(params: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
  }): string | undefined {
    const reviewKey = buildReviewSubAgentKey(params.backend, params.threadId, params.turnId);
    const record =
      this.context.turnState.liveReviewsForChild(params.backend, params.threadId)?.get(params.turnId)
      ?? this.historicalReviewForTurn(reviewKey)
      ?? this.findActiveReviewSubAgentForTerminal(params)?.record;
    return record?.turnId;
  }

  /**
   * Provider transcripts do not attach model settings to review-mode items.
   * The registry owns that association for the review's lifetime, so include
   * it in the live item as well as the durable review artifact. Also propagate
   * the outer review turn ID onto correlated inner inline Codex review events
   * so renderers can suppress the generated review prompt live.
   */
  withReviewRuntimeMetadata(event: AgentEvent): AgentEvent {
    const method = event.notification.method;
    if (
      event.backend === "codex"
      && (
        method === "turn/started"
        || method === "turn/completed"
        || method === "turn/failed"
        || method === "turn/cancelled"
      )
    ) {
      const params = readRecord(event.notification.params);
      const threadId = readNonEmptyString(params?.threadId);
      const turn = readRecord(params?.turn);
      const turnId = readNonEmptyString(turn?.id) ?? readNonEmptyString(params?.turnId);
      if (!threadId || !turn || !turnId || typeof turn.rootTurnId === "string") {
        return event;
      }
      const rootTurnId = this.resolveInlineNativeCodexReviewRootTurnId(threadId, turnId);
      if (!rootTurnId) {
        return event;
      }
      return {
        ...event,
        notification: {
          ...event.notification,
          params: {
            ...event.notification.params,
            turn: {
              ...turn,
              rootTurnId,
            },
          },
        },
      } as AgentEvent;
    }
    if (method !== "item/started" && method !== "item/completed") {
      return event;
    }
    const params = readRecord(event.notification.params);
    const threadId = readNonEmptyString(params?.threadId);
    const turnId = readNonEmptyString(params?.turnId);
    const item = readRecord(params?.item);
    const itemType = readNonEmptyString(item?.type);
    if (!threadId || !turnId || !item) {
      return event;
    }
    if (event.backend === "codex" && itemType === "userMessage") {
      if (typeof params?.rootTurnId === "string") {
        return event;
      }
      const rootTurnId = this.resolveInlineNativeCodexReviewRootTurnId(threadId, turnId);
      if (!rootTurnId) {
        return event;
      }
      return {
        ...event,
        notification: {
          ...event.notification,
          params: {
            ...event.notification.params,
            rootTurnId,
          },
        },
      } as AgentEvent;
    }
    if (
      method !== "item/completed"
      || (itemType !== "enteredReviewMode" && itemType !== "exitedReviewMode")
    ) {
      return event;
    }
    const reviewKey = buildReviewSubAgentKey(event.backend, threadId, turnId);
    const record =
      this.context.turnState.liveReviewsForChild(event.backend, threadId)?.get(turnId)
      ?? this.historicalReviewForTurn(reviewKey)
      ?? this.findActiveReviewSubAgentForTerminal({
        backend: event.backend,
        threadId,
        turnId,
      })?.record;
    if (!record) {
      return event;
    }
    const data = readRecord(item.data) ?? {};
    // Each field guards itself. Keying the whole decoration off `reviewer`
    // made a later field's delivery depend on an unrelated field's absence:
    // an item that already carried a reviewer would silently ship without
    // provenance.
    const additions = {
      ...(data.reviewer ? {} : { reviewer: reviewEntryReviewer(record) }),
      ...(record.context && !data.context ? { context: record.context } : {}),
    };
    if (Object.keys(additions).length === 0) {
      return event;
    }
    return {
      ...event,
      notification: {
        ...event.notification,
        params: {
          ...event.notification.params,
          item: {
            ...item,
            data: {
              ...data,
              ...additions,
            },
          },
        },
      },
    } as AgentEvent;
  }
}
