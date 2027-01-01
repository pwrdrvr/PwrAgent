import { createHash } from "node:crypto";
import { cyberProgramLabel, isCyberAccessProgram, isDaybreak, isRetiredDaybreakAlias, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { ReplayConversationMessages } from "./replay-conversation-messages";
import { callMcpAppTool, readMcpAppDocument, readMcpAppRegistration, resolveMcpAppItem } from "./mcp-app";
import type { ReadMcpAppRequest, CallMcpAppToolRequest } from "@pwragent/shared/contracts/agent";
import { codexAudioFilePart, codexTurnAudioMime } from "@pwragent/shared/codex-audio";
import { codexMcpAppResourceUri } from "@pwragent/shared/codex-mcp-app";
import { isAgentMemoryContext, stripAgentMemoryChunk } from "@pwragent/shared/contracts/agent-memory";
import { DurableTurnRequestError } from "@pwragent/shared/contracts/durable-turn-requests";
import type {
  CodexClientHost,
  CodexClientLogger,
  CodexListingDiagnostics,
  CodexClientTransport,
  CodexAppServerExit,
  CodexAppServerProcessInfo,
  CodexInvalidResponseMessageIdRecoveryResult,
  CodexRecoveryBlockingTurn,
  ThreadDirectoryEnrichment,
  DirectoryEnrichmentCaller,
} from "./host";
import type { NativeVoiceNotification } from "./native-voice-protocol";
import { hydrateMissingLinkedDirectoriesFromSiblingRepos } from "./thread-directory-fallback";
import { CODEX_GOAL_METHODS, type ThreadGoalView } from "@pwragent/shared/contracts/thread-goal";
import type {
  ThreadGoal,
  ThreadGoalClearParams,
  ThreadGoalGetParams,
  ThreadGoalSetParams,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import type { ThreadRealtimeStartParams, ThreadRealtimeAppendSpeechParams, ThreadRealtimeAppendTextParams } from "@pwrdrvr/codex-app-server-protocol/v2";
import type {
  ListBackgroundTerminalsResponse,
  CodexBackgroundTerminal,
} from "@pwragent/shared/contracts/background-terminals";
import type {
  ThreadBackgroundTerminalsListResponse,
  ThreadBackgroundTerminalsTerminateResponse,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import { buildPendingTurnId } from "@pwragent/shared/turn-placeholder";
import {
  CODEX_FILE_REFERENCE_PREAMBLE_HEADER,
  CODEX_FILE_REFERENCE_PREAMBLE_TRAILER,
  codexFileReferenceMimeTypes,
  codexMentionFilePart,
  isCodexFileReferencePreamble,
} from "@pwragent/shared/attached-file-references";
import { readAnswerDisplay, withAnswerText } from "./answer-display";
import { normalizeAutoReviewNotification } from "./auto-review";
import { isBlockedCapturedShellEnvironmentKey } from "../agent-setup-variables";
import { rememberBoundedMap } from "../bounded-map";
import { usageAccountKey } from "../usage-account-identity";
import { nativeReviewTarget } from "@pwragent/shared/pull-request-review";
import { ThreadListTextCache } from "./thread-list-text-cache";
import { codexRequestCountsAsActivity, withCodexRequestActivity } from "./request-activity";
import {
  INITIAL_CODEX_SILENT_WATCHDOG_STATE,
  evaluateCodexSilentWatchdog,
  stepCodexSilentWatchdog,
  type CodexSilentWatchdogDecision,
  type CodexSilentWatchdogState,
} from "./app-server-silent-watchdog";
import {
  filterUncoveredReplayEntries,
  summarizeScannedTurnsFromReplay,
  type CodexCompletionRecoveryRequest,
  type CodexCompletionRecoveryResult,
} from "./completion-recovery";
export {
  computeNextCodexArtifactCursor,
  filterUncoveredReplayEntries,
  isCodexNativeSubAgentActivityEntry,
  isCodexTurnStatusSettled,
  mergePendingTranscriptRepairReplay,
  replayContainsCodexNativeSubAgent,
  summarizeScannedTurnsFromReplay,
  type CodexArtifactRecoveryCursor,
  type CodexCompletionRecoveryCoverage,
  type CodexCompletionRecoveryMetrics,
  type CodexCompletionRecoveryRequest,
  type CodexCompletionRecoveryResult,
  type CodexCompletionRecoveryScannedTurn,
} from "./completion-recovery";
import { mkdir } from "node:fs/promises";
import {
  checkTailBounds,
  compactWindowSummary,
  selectTail,
  tailCandidate,
  tailPieceBytes,
  type TailRequest,
  type TailResult,
} from "../history-tail";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  buildSubAgentActivityDetail,
  readCodexNativeSubAgentName,
  readSubAgentActivity,
  subAgentActivitySummaryParts,
  subAgentTargetLabel,
} from "@pwragent/shared/subagent-activity";
import { sortCodexModels } from "@pwragent/shared/codex-model-order";
import { codexMcpOutputFiles } from "@pwragent/shared/mcp-output-files";
import { formatCodexProviderModelId, parseCodexProviderModelId } from "@pwragent/shared/codex-model-providers";
import { OPENROUTER_ASSUMED_PRICING_CATALOG_ID } from "@pwragent/shared/openrouter-assumed-pricing";
import {
  BASE64_IMAGE_BLOB_PATTERN,
  extractDynamicToolCallImageParts as extractSharedDynamicToolCallImageParts,
  extractMcpToolResultContentImageParts as extractSharedMcpToolResultContentImageParts,
  isLegacyPwrSnapMediaUrl,
  MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS,
  MCP_RESOURCE_IMAGE_MIME_TYPES,
  normalizeRenderableDynamicToolImageUrl,
  pwrSnapResourceLinkImageParts,
} from "@pwragent/shared/transcript-image-sources";
import {
  estimateTokenUsageCost,
  formatTokenUsagePriceFactor,
  formatTokenUsageStandardRateSuffix,
  formatTokenUsageUsd,
  formatTokenUsageUsdPerMillion,
  resolveOpenAiPricingServiceTier,
  resolveTokenUsagePriceUnavailableReason,
  type ThreadUsageLineRecord,
  type ThreadPricingSnapshot,
  type ThreadUsageTokenBreakdown,
} from "@pwragent/shared/token-usage-pricing";
import {
  formatCommandLabel as formatSharedCommandLabel,
  formatExplorationSummary,
  formatSearchCommandActionLabel,
  describeWebSearchAction,
  normalizeCommandText,
  unwrapAutomaticTokenMiserCommand,
} from "@pwragent/shared/command-action-labels";
import {
  buildProviderResponseBlockEntry,
  detectProviderResponseBlock,
} from "@pwragent/shared/provider-response-block";
import { isCodexHardwareKeyReauthenticationRequired } from "@pwragent/shared/codex-authentication";
import { isToolManagedWorktreeRootPath } from "@pwragent/shared/worktree-paths";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { normalizeCodexAsyncQuestions } from "@pwragent/shared/codex-async-questions";
import { threadTurnError, turnFailureEntry } from "@pwragent/shared/turn-error";
import { parseCodexTurnErrorMessage } from "@pwragent/shared/codex-turn-error";
import {
  resolveHelperModel,
  type DesktopHelperModelSettings,
  type HelperModelId,
  type HelperModelResolution,
} from "@pwragent/shared/helper-models";
import {
  buildCodexHookPromptEntry,
  codexFileImagePlaceholder,
  codexItemTimes,
  codexMemoryCitation,
  buildCodexImageGenerationDetail,
  buildCodexReasoningEntry,
  buildCodexSleepDetail,
  hasReasoningEntryText,
} from "@pwragent/shared/codex-protocol-items";
import { ActivityGroupLifecycle } from "@pwragent/shared/activity-lifecycle";
import { shortenDerivedThreadTitle } from "@pwragent/shared/thread-titles";
import { shortSubAgentThreadId } from "@pwragent/shared/subagent-kind";
import type {
  AppServerApprovalPolicy,
  AppServerAvailableCommandSummary,
  AppServerFileInputItem,
  AppServerLocalFileInputItem,
  AppServerNotification,
  AppServerPendingRequestNotification,
  AppServerReasoningSummary,
  AppServerThreadCommandDetail,
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadActivityStatus,
  AppServerThreadEntry,
  AppServerThreadFilePart,
  AppServerThreadImagePart,
  AppServerThreadMessagePart,
  AppServerThreadMessage,
  AppServerThreadMessageEntry,
  AppServerTranscriptPhase,
  AppServerThreadPlanEntry,
  AppServerThreadReviewEntry,
  AppServerThreadPlanStep,
  AppServerThreadPlanStepStatus,
  AppServerThreadTurnMetadata,
  AppServerThreadTurnStatus,
  AppServerSkillSummary,
  AppServerThreadReplay,
  AppServerThreadReplayPagination,
  AppServerThreadStatus,
  AppServerThreadTitleSource,
  AppServerThreadSummary,
  AppServerTurnInputItem,
  AppServerReviewDelivery,
  AppServerReviewTarget,
  CodexThreadEnvironmentRuntime,
  LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CodexAppServerRestartStatus,
  BackendAccountSummary,
  BackendModelOption,
  BackendRateLimitSummary,
} from "@pwragent/shared/contracts/backend";
import type {
  AppServerCollaborationModeRequest,
  CodexHookMetadataSummary,
  CodexHooksListDirectoryEntry,
  CodexMcpInventoryDetail,
  CodexMcpServerSummary,
  ListCodexHooksResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  ClientRequest as CodexClientRequest,
  CollaborationMode as CodexCollaborationMode,
  InitializeParams as CodexInitializeParams,
  InitializeResponse as CodexInitializeResponse,
  ReasoningEffort as CodexReasoningEffort,
  ReasoningSummary as CodexReasoningSummary,
  ServerNotification as CodexServerNotification,
  ServerRequest as CodexServerRequest,
} from "@pwrdrvr/codex-app-server-protocol";
import type {
  ApprovalsReviewer,
  ConfigBatchWriteParams as CodexConfigBatchWriteParams,
  ConfigRequirementsReadResponse as CodexConfigRequirementsReadResponse,
  ConfigWriteResponse as CodexConfigWriteResponse,
  ConsumeAccountRateLimitResetCreditResponse as CodexConsumeAccountRateLimitResetCreditResponse,
  HooksListResponse as CodexHooksListResponse,
  ThreadSampleCancelParams as CodexThreadSampleCancelParams,
  ThreadSampleParams as CodexThreadSampleParams,
  ThreadSampleResponse as CodexThreadSampleResponse,
  TurnSettingsUpdateParams,
  TurnSettingsUpdateResponse,
  ConfigValueWriteParams as CodexConfigValueWriteParams,
  Model as CodexModel,
  ModelListParams as CodexModelListParams,
  ModelReroutedNotification as CodexModelReroutedNotification,
  ModelSafetyBufferingUpdatedNotification as CodexModelSafetyBufferingUpdatedNotification,
  ModelVerificationNotification as CodexModelVerificationNotification,
  ModelListResponse as CodexModelListResponse,
  SandboxMode as CodexSandboxMode,
  SandboxPolicy as CodexSandboxPolicy,
  ReviewStartParams as CodexReviewStartParams,
  SkillsListParams as CodexSkillsListParams,
  ThreadForkParams as CodexThreadForkParams,
  ThreadInjectItemsParams as CodexThreadInjectItemsParams,
  ThreadItem as CodexThreadItem,
  ThreadItemsListParams as CodexThreadItemsListParams,
  ThreadItemsListResponse as CodexThreadItemsListResponse,
  ThreadItemsReadParams as CodexThreadItemsReadParams,
  ThreadItemsReadResponse as CodexThreadItemsReadResponse,
  ThreadListParams as CodexThreadListParams,
  ThreadReadParams as CodexThreadReadParams,
  ThreadReadResponse as CodexThreadReadResponse,
  ThreadResumeParams as CodexThreadResumeParams,
  ThreadUnsubscribeResponse as CodexThreadUnsubscribeResponse,
  ThreadSettingsUpdateParams as CodexThreadSettingsUpdateParams,
  ThreadStartParams as CodexThreadStartParams,
  ThreadTurnsListParams as CodexThreadTurnsListParams,
  ThreadRevertParams as CodexThreadRevertParams,
  ThreadTurnsListResponse as CodexThreadTurnsListResponse,
  Turn as CodexTurn,
  TurnInterruptParams as CodexTurnInterruptParams,
  TurnStartParams as CodexTurnStartParams,
  TurnSteerParams as CodexTurnSteerParams,
  DynamicToolSpec as CodexDynamicToolSpec,
  DynamicToolCallResponse,
  UserInput as CodexUserInput,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import {
  JsonRpcConnection,
  type JsonRpcId,
  type JsonRpcObserver,
  type JsonRpcObserverDiagnostics,
  type JsonRpcObserverEvent,
} from "@pwrdrvr/agent-transport";
import { ModelStartRefused } from "../ordered-model-dispatch";
import { CodexStartRefusals } from "./start-refusals";
import { withAgentSetupVariablePolicy } from "../agent-setup-variables";
import {
  isCodexReviewPromptText,
  isPwrAgentInlineReviewPrompt,
  normalizeReviewDisplayText,
} from "@pwragent/shared/review-command";
import { normalizeReviewOutputRecord, parsePlainReview, reviewFieldsFromItem, reviewOutputFromItem } from "@pwragent/shared/review-output";
import {
  extractCodexBrowserUseDetail,
  formatCodexBrowserUseDetailLabel,
  isCodexBrowserBatchAuxiliaryTool,
  summarizeCodexBrowserUseDetails,
} from "@pwragent/shared/codex-browser-use";
import {
  formatDynamicToolOutput,
  formatMcpToolOutput,
  formatToolActivityTitle,
  formatToolIdentifier,
  formatToolInvocation,
} from "@pwragent/shared/tool-activity";
import {
  CodexAppServerRestartPolicy,
  type CodexAppServerRestartPolicyOptions,
} from "./app-server-restart-policy";
import {
  decideCodexAppServerRecycle,
  type CodexAppServerProcessSample,
  type CodexAppServerRecycleOutcome,
  type CodexAppServerRecycleSettings,
  type CodexAppServerRecycleStatus,
} from "./app-server-recycle-policy";
import type {
  CodexAppServerRetirementOutcome,
  CodexExecutableIdentity,
} from "./app-server-installation";
import type {
  ThreadTitleAdapterParams,
  ThreadTitleAdapterResult,
} from "../thread-title-generation-service";
import {
  codexVersionFromUserAgent,
  supportsCodexThreadListIdFilter,
  normalizeCompatibleApprovalPolicy,
  requiresInlineCodexReview,
  resolveCodexProtocolCompatibility,
  serializeCompatibleDynamicTools,
  usesGeneratedCodexModelListResponse,
  type CodexProtocolCompatibility,
  type CompatibleApprovalPolicy,
  type CompatibleDynamicToolSpec,
} from "./protocol-compatibility";
import { CodexModelProviderTranslator } from "./codex-model-provider-translation";
import { persistCodexFileInput } from "./codex-file-input-files";

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const CODEX_APP_SERVER_EXITED_MID_TURN =
  "The Codex app server stopped before this turn finished.";
// Codex gives client creation, initialization, and tool discovery separate
// 30-second startup budgets. Full inventory also lists resources with a
// 300-second request budget. Leave headroom for auth discovery and processing.
// These are bounded defaults, not a ceiling on configurable/paginated MCP work.
// Codex enforces each MCP server's configured tool timeout. The JSON-RPC
// transport requires a timer, so give execution the longest Node supports.
const MCP_TOOL_TRANSPORT_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MCP_INVENTORY_TIMEOUT_MS = 120_000;
const DEFAULT_FULL_MCP_INVENTORY_TIMEOUT_MS = 420_000;
const ARCHIVED_THREAD_METADATA_REFRESH_INTERVAL_MS = 60_000;
const MAX_ARCHIVED_METADATA_RETRY_FILTERS = 64;
const DEFAULT_CODEX_COLLABORATION_MODEL = "gpt-5.5";

const DEFAULT_CODEX_THREAD_TITLE_TIMEOUT_MS = 20_000;
const CODEX_THREAD_TITLE_CONFIG_READ_REASON = "thread-title-mcp-inventory";
/** Wire method Codex uses to invoke a dynamic tool the client advertised. */
const CODEX_DYNAMIC_TOOL_CALL_METHOD = "item/tool/call";
const CODEX_CONNECTION_MCP_CONFIG_READ_REASON = "connection-mcp-inventory";
const CODEX_SKILL_PROFILE_CONFIG_READ_REASON = "skill-profile-session-flags";
const CODEX_THREAD_MCP_RUNTIME_PREPARATION_REASON = "thread-mcp-runtime-preparation";
const CODEX_THREAD_TITLE_WORKSPACE_DIR = path.join(
  tmpdir(),
  "pwragent",
  "codex-title-helper",
);
const CODEX_THREAD_TITLE_CONFIG: NonNullable<CodexThreadStartParams["config"]> = {
  web_search: "disabled",
  include_permissions_instructions: false,
  include_apps_instructions: false,
  include_collaboration_mode_instructions: false,
  include_environment_context: false,
  project_doc_max_bytes: 0,
  skills: {
    include_instructions: false,
    bundled: { enabled: false },
  },
  features: {
    apps: false,
    code_mode: false,
    code_mode_only: false,
    current_time_reminder: false,
    deferred_executor: false,
    enable_fanout: false,
    goals: false,
    image_generation: false,
    memories: false,
    multi_agent: false,
    multi_agent_v2: false,
    plugins: false,
    standalone_web_search: false,
    token_budget: false,
    tool_suggest: false,
  },
  orchestrator: {
    mcp: { enabled: false },
    skills: { enabled: false },
  },
  tools: {
    experimental_request_user_input: { enabled: false },
  },
  hooks: {
    PreToolUse: [],
    PermissionRequest: [],
    PostToolUse: [],
    PreCompact: [],
    PostCompact: [],
    SessionStart: [],
    UserPromptSubmit: [],
    SubagentStart: [],
    SubagentStop: [],
    Stop: [],
  },
};
const LEGACY_CODEX_THREAD_TITLE_CONFIG: NonNullable<CodexThreadStartParams["config"]> = {
  web_search: "disabled",
  include_permissions_instructions: false,
  include_apps_instructions: false,
  include_collaboration_mode_instructions: false,
  include_environment_context: false,
  project_doc_max_bytes: 0,
  skills: {
    include_instructions: false,
  },
  features: {
    apps: false,
    plugins: false,
    tool_suggest: false,
    image_generation: false,
    multi_agent: false,
    goals: false,
  },
};
const CODEX_DEFAULT_MODE_REQUEST_USER_INPUT_CONFIG_KEY =
  "features.default_mode_request_user_input";
const MAX_INLINE_FILE_DIFF_CHARS = 512 * 1024;
const THREAD_METADATA_READ_RETRY_DELAYS_MS = [50, 150, 300] as const;

// A second profile runtime may browse through Codex's protocol. Every other
// request, including future protocol additions, requires the retained owner claim.
const PASSIVE_CODEX_REQUESTS = new Set([
  "initialize",
  "account/rateLimits/read",
  "account/read",
  "account/usage/read",
  "config/read",
  "configRequirements/read",
  "hooks/list",
  "mcpServerStatus/list",
  "model/list",
  "server/capabilities/read",
  "skills/list",
  "thread/backgroundTerminals/clean",
  "thread/backgroundTerminals/list",
  "thread/items/list",
  "thread/items/read",
  "thread/list",
  "thread/loaded/list",
  "thread/read",
  "thread/turns/items/list",
  "thread/turns/list",
  "thread/unsubscribe",
]);

/**
 * High-volume or host-internal Codex notifications that PwrAgent does not
 * consume. Declared via `initialize.capabilities.optOutNotificationMethods`
 * so Codex suppresses them at the server instead of writing them over stdio.
 * Note: `turn/diff/updated` is intentionally NOT opted out because PwrAgent
 * uses it for live turn diff activity.
 */
export const DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS = [
  "remoteControl/status/changed",
  "thread/readState/changed",
  "thread/queue/changed",
  "project/changed",
  "thread/project/updated",
  "thread/prediction/updated",
  "app/list/updated",
  "fs/changed",
] as const;

export type CodexClientOptions = {
  /** Override or extend `initialize.capabilities.optOutNotificationMethods`. */
  optOutNotificationMethods?: readonly string[];
  /** MCP extension settings declared in `initialize.capabilities.extensions`. */
  extensions?: NonNullable<NonNullable<CodexInitializeParams["capabilities"]>["extensions"]>;
  /** A host can constrain ephemeral helpers independently of interactive turns. */
  helperExecutionPolicy?: { approvalPolicy: "never"; sandbox: "read-only" };
  /** Identify ephemeral titles to a host-owned Responses transport. */
  tagTitleHelperThread?: boolean | (() => boolean);
  /** The host admits ownership before a mutating protocol request. */
  assertOwnerAdmission?: () => void;
  /** Restore owner-scoped configuration on any operation that loads a thread. */
  resolveThreadResumeConfig?: (
    threadId: string,
    config: CodexThreadResumeParams["config"],
  ) => Promise<CodexThreadResumeParams["config"]>;
  authenticationRecovery?: boolean;
  /** The profile's helper model settings, read per helper turn. */
  readHelperModelSettings?: () => DesktopHelperModelSettings | undefined;
  /** Captures the profile's explicit group or current protocol account. */
  resolveUsageAccountKey?: () => Promise<string | undefined>;
  /** Ids of the model providers PwrAgent configured, read per message. */
  resolveModelProviderIds?: () => ReadonlySet<string>;
  /**
   * Absolute folders of skills the host ships, registered with Codex through
   * `skills/extraRoots/set` after each handshake. A Codex without the method
   * starts anyway, without them.
   */
  resolveSkillExtraRoots?: () => Promise<readonly string[]> | readonly string[];
  env?: NodeJS.ProcessEnv;
  resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
  bundledToolsDirectory?: string;
  /**
   * Whether a thread's agent gets the shell variables its environment's
   * setup captured. Read at every thread start, fork, resume and turn. When
   * it answers false, the variables stay out of Codex's config; setup and
   * Run actions are unaffected.
   */
  passSetupVariablesToAgents?: () => boolean;
  directoryResolver?: (
    projectKey?: string
  ) => Promise<LinkedDirectorySummary[]>;
  threadDirectoryEnricher?: (
    projectKey?: string,
    caller?: DirectoryEnrichmentCaller,
  ) => Promise<ThreadDirectoryEnrichment>;
  connectionObserver?: JsonRpcObserver;
  requestTimeoutMs?: number;
  mcpInventoryTimeoutMs?: number;
  clientVersion?: string;
  resolvePwrdrvrTokenMiserActivationNonce?: () => string | undefined;
  /**
   * Gate predicate consulted on every `ensureInitialized` call. When it
   * returns true, the client refuses to spawn / connect the Codex CLI
   * subprocess and throws {@link CodexBootstrapDeferredError}. The
   * BackendRegistry wires this to `DesktopSettingsService
   * .isCodexBootstrapDeferred()` so a brand-new PwrAgent profile (or
   * one mid-wizard) doesn't slurp threads from an arbitrary Codex
   * identity AND, importantly, doesn't even attempt to spawn the
   * `codex` binary on machines that don't have it installed yet. The
   * gate is the architectural boundary between "we know what backend
   * the operator wants" and "fire it up."
   */
  isCodexBootstrapDeferred?: () => boolean;
  /** Test seam for the backoff and circuit breaker after unexpected exits. */
  appServerRestartPolicy?: CodexAppServerRestartPolicyOptions;
  /** Test seam: counts below the running app server for the idle recycle. */
  sampleAppServerProcessTree?: (
    process: CodexAppServerProcessInfo,
    options?: { includeDescendants?: boolean },
  ) => Promise<{ childProcessCount?: number; openFdCount?: number; ownRssBytes?: number }>;
  /** Test seam for the idle recycle and idle-thread unsubscribe clock. */
  now?: () => number;
};

/**
 * Thrown instead of starting Codex after it exited on its own too many times
 * in a row. Only an operator restart (`restartAppServer`) clears it.
 */
export class CodexAppServerStoppedError extends Error {
  constructor(exits: number, windowMs: number) {
    super(
      `Codex stopped unexpectedly ${exits} times in ${Math.round(windowMs / 60_000)} minutes,`
      + " so PwrAgent stopped restarting it. Restart Codex to try again.",
    );
    this.name = "CodexAppServerStoppedError";
  }
}

/**
 * Thrown by `ensureInitialized` when `isCodexBootstrapDeferred` returns
 * true. Callers catch this to surface a clean "backend deferred" state
 * (e.g. `describeCodexBackend` reports `available: false` with a
 * recognizable reason) instead of treating it as a Codex CLI error.
 */
export class CodexBootstrapDeferredError extends Error {
  constructor(message = "codex bootstrap deferred until onboarding completes") {
    super(message);
    this.name = "CodexBootstrapDeferredError";
  }
}

/** The provider rejected resume as busy before this client sent turn/start. */
export class CodexThreadBusyBeforeStartError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "CodexThreadBusyBeforeStartError";
  }
}

/**
 * The typed busy result for a `thread/resume` failure, or the error itself.
 * Only the provider's exact refusal to change Token Miser activation during
 * an active turn proves that no turn was admitted; every other failure,
 * including a transport timeout, keeps its original error.
 */
export function classifyCodexResumeError(error: unknown, threadId: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const refusal = `cannot change PwrAgent Token Miser activation while thread ${threadId} has an active turn`;
  return message === `json-rpc error (-32600): ${refusal}` ? new CodexThreadBusyBeforeStartError(error) : error;
}

type InitializeResult = Partial<CodexInitializeResponse>;

export type CodexServerCapabilities = {
  pwrdrvrTokenMiser?: {
    version: 1;
    identity: "pwrdrvr.pwragent.token-miser";
    initializeCapabilityField: "pwrdrvrTokenMiser";
    threadStartField: "pwrdrvrTokenMiser";
    threadResumeField: "pwrdrvrTokenMiser";
    descriptorEnvironmentVariable:
      "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH";
    descriptorVersion: 1;
    codeModeNestedPostToolUse?: false;
  };
  codeModeOutputReducer?: {
    actionableState?: {
      version: 1;
      reducerRequestField: "actionable_state";
      reducerResponseField: "actionable_state";
      modelOutputTag: "codex_actionable_state";
    };
    continuationGuidanceVersion?: number;
    deferredCompletion?: {
      version: 1;
      terminalOnly: true;
      preservesOriginalCallId: true;
      preservesCellId: true;
      waitToolName: "wait";
    };
    dynamicToolsResumeField?: "dynamicTools";
    intentContextVersion?: 1;
    modelGuidance?: {
      version: 1;
      toolDescriptionConfigKey:
        "features.code_mode.output_reducer.tool_description_guidance";
      continuationConfigKey:
        "features.code_mode.output_reducer.continuation_guidance";
      modelVisibleOverheadRequestField:
        "model_visible_overhead_characters";
    };
    postToolUseField?: "parent_intent";
    postToolUseGrouping?: {
      versionField: string;
      version: number;
      cellIdField: string;
      toolCallIdField: string;
    };
    postToolUseExactOutput?: {
      version: 1;
      versionField: "token_miser_exact_tool_response_version";
      responseField: "token_miser_exact_tool_response";
    };
    protocolVersion?: number;
    reducerRequestField?: "parent_intent";
  };
};

export type CodexPwrdrvrTokenMiserActivation = {
  version: 1;
  enabled: true;
};

type RawCodexThreadSummary = Omit<
  AppServerThreadSummary,
  "source" | "linkedDirectories"
> & {
  codexThreadSourceKind?: string;
  originator?: string;
  path?: string;
  projectKey?: string;
  gitOriginUrl?: string;
};

export type CodexThreadMigrationMetadata = AppServerThreadSummary & {
  rolloutPath?: string;
};

type RawCodexThreadListPage = {
  nextCursor?: string;
  threads: RawCodexThreadSummary[];
};

type CodexThreadStartPayload = Omit<
  CodexThreadStartParams,
  "approvalPolicy" | "dynamicTools"
> & {
  approvalPolicy?: CompatibleApprovalPolicy;
  dynamicTools?: CompatibleDynamicToolSpec[] | null;
  persistExtendedHistory?: boolean;
  pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation;
};

type CodexThreadResumePayload = Omit<
  CodexThreadResumeParams,
  "approvalPolicy" | "dynamicTools"
> & {
  approvalPolicy?: CompatibleApprovalPolicy;
  dynamicTools?: CompatibleDynamicToolSpec[] | null;
  persistExtendedHistory?: boolean;
  pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation | null;
};

type CodexThreadForkPayload = Omit<
  CodexThreadForkParams,
  "approvalPolicy"
> & {
  approvalPolicy?: CompatibleApprovalPolicy;
  persistExtendedHistory?: boolean;
};

type CodexTurnStartPayload = Omit<
  CodexTurnStartParams,
  "approvalPolicy"
> & {
  approvalPolicy?: CompatibleApprovalPolicy;
};

type SkillCatalogEntry = {
  commands?: AppServerAvailableCommandSummary[];
  cwd?: string;
  errors?: string[];
  skills: AppServerSkillSummary[];
};

type CodexThreadNameRecord = {
  id: string;
  threadName: string;
};

type CodexClientRequestMethod = CodexClientRequest["method"];
type CodexServerNotificationMethod = CodexServerNotification["method"];
type CodexServerRequestMethod = CodexServerRequest["method"];

type LiteralNotificationMethod<T> = T extends { method: infer Method }
  ? string extends Method
    ? never
    : Method
  : never;

type DirectCodexNotificationMethod = Extract<
  CodexServerNotificationMethod,
  LiteralNotificationMethod<AppServerNotification>
>;
type DefaultCodexOptOutNotificationMethod =
  (typeof DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS)[number];
type CodexNotificationDisposition =
  | "known"
  | "handled-early"
  | "opt-out"
  | "unmodeled";

/**
 * Exhaustive classification of every `@pwrdrvr/codex-app-server-protocol`
 * `ServerNotification` method:
 * - `known`: modeled directly or translated/handled by this client (no unknown warning).
 * - `handled-early`: consumed before `isKnownCodexNotificationMethod` (`deprecationNotice`, `thread/realtime/*`).
 * - `opt-out`: suppressed via `DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS`; still warns once if an older Codex sends it.
 * - `unmodeled`: not yet modeled by PwrAgent; warns once per connection so newly emitted payloads stay visible.
 *
 * TypeScript enforces that every protocol notification method is classified here,
 * every Codex method present in `AppServerNotification` is marked `known`, and
 * every default opt-out method is marked `opt-out`.
 */
const CODEX_SERVER_NOTIFICATION_DISPOSITIONS = {
  error: "known",
  warning: "known",
  configWarning: "known",
  "thread/started": "known",
  "turn/started": "known",
  "turn/completed": "known",
  "item/agentMessage/delta": "known",
  "item/started": "known",
  "item/completed": "known",
  "item/plan/delta": "known",
  "item/mcpToolCall/progress": "known",
  "item/reasoning/summaryTextDelta": "known",
  "item/reasoning/summaryPartAdded": "known",
  "item/reasoning/textDelta": "known",
  "turn/plan/updated": "known",
  "turn/diff/updated": "known",
  "serverRequest/resolved": "known",
  "thread/closed": "known",
  "thread/compacted": "known",
  "thread/reverted": "known",
  "thread/settings/updated": "known",
  "thread/archived": "known",
  "thread/deleted": "known",
  "thread/unarchived": "known",
  "skills/changed": "known",
  "thread/name/updated": "known",
  "thread/goal/updated": "known",
  "thread/goal/cleared": "known",
  "thread/status/changed": "known",
  "thread/tokenUsage/updated": "known",
  "account/updated": "known",
  "account/rateLimits/updated": "known",
  "item/commandExecution/outputDelta": "known",
  "item/commandExecution/terminalInteraction": "known",
  "item/fileChange/outputDelta": "known",
  "item/fileChange/patchUpdated": "known",
  "item/autoApprovalReview/started": "known",
  "item/autoApprovalReview/completed": "known",
  "autoApprovalReview/strictReviewRequired": "known",
  guardianWarning: "known",
  "hook/started": "known",
  "hook/completed": "known",
  "mcpServer/oauthLogin/completed": "known",
  "mcpServer/startupStatus/updated": "known",
  "model/safetyBuffering/updated": "known",
  "model/rerouted": "known",
  "model/verification": "known",
  "windows/worldWritableWarning": "known",
  deprecationNotice: "handled-early",
  "turn/moderationMetadata": "handled-early",
  "thread/realtime/started": "handled-early",
  "thread/realtime/itemAdded": "handled-early",
  "thread/realtime/item/started": "handled-early",
  "thread/realtime/item/transcript/delta": "handled-early",
  "thread/realtime/item/completed": "handled-early",
  "thread/realtime/transcript/delta": "handled-early",
  "thread/realtime/transcript/done": "handled-early",
  "thread/realtime/outputAudio/delta": "handled-early",
  "thread/realtime/sdp": "handled-early",
  "thread/realtime/error": "handled-early",
  "thread/realtime/closed": "handled-early",
  "remoteControl/status/changed": "opt-out",
  "thread/readState/changed": "opt-out",
  "thread/queue/changed": "opt-out",
  "project/changed": "opt-out",
  "thread/project/updated": "opt-out",
  "thread/prediction/updated": "opt-out",
  "app/list/updated": "opt-out",
  "fs/changed": "opt-out",
  "thread/search/partial": "unmodeled",
  "thread/section/changed": "unmodeled",
  "thread/attachment/updated": "unmodeled",
  "thread/environment/connected": "unmodeled",
  "thread/environment/disconnected": "unmodeled",
  "rawResponseItem/completed": "handled-early",
  "rawResponse/completed": "handled-early",
  "command/exec/outputDelta": "unmodeled",
  "process/outputDelta": "unmodeled",
  "process/exited": "unmodeled",
  "mcpServer/event/stream/notification": "unmodeled",
  "account/gatewayOAuth/changed": "unmodeled",
  "externalAgentConfig/import/progress": "unmodeled",
  "externalAgentConfig/import/completed": "unmodeled",
  "modelProvider/authRecoveryStarted": "unmodeled",
  "modelProvider/authRecoveryCompleted": "unmodeled",
  "fuzzyFileSearch/sessionUpdated": "unmodeled",
  "fuzzyFileSearch/sessionCompleted": "unmodeled",
  "windowsSandbox/setupCompleted": "unmodeled",
  "account/login/completed": "unmodeled",
} as const satisfies Record<CodexServerNotificationMethod, CodexNotificationDisposition>
  & Record<DirectCodexNotificationMethod, "known">
  & Record<DefaultCodexOptOutNotificationMethod, "opt-out">;

const GENERATED_CODEX_NOTIFICATION_METHODS = new Set<string>(
  Object.entries(CODEX_SERVER_NOTIFICATION_DISPOSITIONS)
    .filter(([, disposition]) => disposition === "known")
    .map(([method]) => method),
);
const GENERATED_CODEX_SERVER_REQUEST_METHODS = new Set<CodexServerRequestMethod>([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "item/permissions/requestApproval",
  "item/tool/call",
  "account/chatgptAuthTokens/refresh",
  "applyPatchApproval",
  "execCommandApproval",
]);
function logCodexClientDebug(codexClientLog: CodexClientLogger, event: string, payload: Record<string, unknown>): void {
  if (process.env.NODE_ENV === "production") {
    return;
  }

  codexClientLog.debug(event, payload);
}

function isApprovalLikeMethod(method: string): boolean {
  return method.endsWith("/requestApproval");
}

function isHandledServerRequestMethod(method: string): boolean {
  return (
    isApprovalLikeMethod(method) ||
    method === "applyPatchApproval" ||
    method === "execCommandApproval" ||
    method === "item/tool/requestUserInput" ||
    method === "mcpServer/elicitation/request" ||
    method === "item/tool/call"
  );
}

/** How long after a thread/name/set its echo is still recognized. */
const THREAD_NAME_ECHO_WINDOW_MS = 60_000;
/**
 * Bounded history of unsubscribed ephemeral helper threads on this connection
 * so asynchronous `thread/closed` and trailing turn notifications stay isolated
 * from downstream listeners without blocking idle recycling.
 */
const RETIRED_HELPER_THREAD_MAX_SIZE = 256;

function isKnownCodexNotificationMethod(
  method: string
): boolean {
  return GENERATED_CODEX_NOTIFICATION_METHODS.has(method);
}

function isKnownCodexServerRequestMethod(
  method: string
): method is CodexServerRequestMethod {
  return GENERATED_CODEX_SERVER_REQUEST_METHODS.has(
    method as CodexServerRequestMethod
  );
}

function isRequestLikeMethod(method: string): boolean {
  return method.includes("/request");
}

function describePayloadShape(payload: unknown): {
  payloadType: string;
  payloadKeys?: string[];
  payloadLength?: number;
} {
  if (payload === null) {
    return { payloadType: "null" };
  }

  if (payload === undefined) {
    return { payloadType: "undefined" };
  }

  if (Array.isArray(payload)) {
    return {
      payloadType: "array",
      payloadLength: payload.length,
    };
  }

  if (typeof payload === "object") {
    return {
      payloadType: "object",
      payloadKeys: Object.keys(payload as Record<string, unknown>).sort(),
    };
  }

  return { payloadType: typeof payload };
}

function logUnhandledCodexMessage(codexClientLog: CodexClientLogger, params: {
  kind: "notification" | "request";
  method: string;
  payload: unknown;
  /**
   * Methods this client has already warned about. Owned by the client rather
   * than the module so a reconnect re-warns once, and so one test's unknown
   * method cannot downgrade the next test's warning to a debug line.
   */
  reportedNotificationMethods: Set<string>;
}): void {
  if (params.kind === "request") {
    codexClientLog.error("unhandled inbound codex request", {
      method: params.method,
      payload: params.payload,
    });
    return;
  }

  if (isApprovalLikeMethod(params.method) || isRequestLikeMethod(params.method)) {
    codexClientLog.error("unhandled inbound codex notification", {
      method: params.method,
      payload: params.payload,
    });
    return;
  }

  // A method we do not model is worth one warning, not one per delivery: Codex
  // pushes some of these (remoteControl/status/changed) on every connect, and
  // repeats add nothing once the shape has been recorded.
  const alreadyReported = params.reportedNotificationMethods.has(params.method);
  params.reportedNotificationMethods.add(params.method);
  const details = {
    method: params.method,
    ...describePayloadShape(params.payload),
    payload: params.payload,
  };
  if (alreadyReported) {
    codexClientLog.debug("unknown codex notification", details);
    return;
  }

  codexClientLog.warn("unknown codex notification", details);
}

function logSkillsChangedNotification(codexClientLog: CodexClientLogger, params: {
  payload: unknown;
  listenerCount: number;
  initialized: boolean;
}): void {
  codexClientLog.warn("codex skills changed notification received", {
    method: "skills/changed",
    ...describePayloadShape(params.payload),
    listenerCount: params.listenerCount,
    initialized: params.initialized,
    expectedFollowup: "call skills/list when refreshed skill metadata is needed",
    payload: params.payload,
  });
}

/**
 * One line per MCP approval or login request, so a repeated prompt can be
 * traced to what Codex asked for. `_meta` carries the tool's arguments, which
 * can hold queries, paths, typed text, or tokenized URLs, so only the keys
 * and Codex's own descriptors are logged, never a parameter value or the URL.
 * Computer Use writes its own title ("Allow Computer Use to use "Electron"?"),
 * which names the app; any other server may put arguments in the title.
 */
function logMcpElicitationRequest(codexClientLog: CodexClientLogger, params: unknown, requestId: string | undefined): void {
  const record = asRecord(params);
  const meta = asRecord(record?.["_meta"]);
  const serverName = readStringFromRecord(record, "serverName");
  const persist = meta?.["persist"];
  const toolParamsDisplay = Array.isArray(meta?.["tool_params_display"])
    ? meta["tool_params_display"] as unknown[]
    : [];
  codexClientLog.info("MCP elicitation request", {
    threadId: readStringFromRecord(record, "threadId"),
    turnId: readStringFromRecord(record, "turnId"),
    requestId,
    serverName,
    mode: readStringFromRecord(record, "mode"),
    approvalKind: readStringFromRecord(meta, "codex_approval_kind"),
    connectorId: readStringFromRecord(meta, "connector_id"),
    connectorName: readStringFromRecord(meta, "connector_name"),
    riskLevel: readStringFromRecord(meta, "riskLevel"),
    persist: typeof persist === "string" ? [persist] : readStringArray(persist),
    paramNames: toolParamsDisplay.flatMap((entry) => {
      const name = pickString(asRecord(entry) ?? {}, ["name", "key", "label", "display_name"]);
      return name ? [name] : [];
    }),
    metaKeys: meta ? Object.keys(meta) : [],
    ...(serverName === "cua_repl"
      ? { message: readStringFromRecord(record, "message") }
      : {}),
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readCodexSkillLaunchRules(value: unknown): Array<
  { name: string; enabled: boolean } | { path: string; enabled: boolean }
> {
  const layers = asRecord(value)?.layers;
  if (!Array.isArray(layers)) {
    throw new Error("Codex did not report the configuration layers needed to apply the skill profile.");
  }
  const flags = layers.map(asRecord).find((layer) => asRecord(layer?.name)?.type === "sessionFlags");
  const config = asRecord(asRecord(flags?.config)?.skills)?.config;
  if (config === undefined) return [];
  if (!Array.isArray(config)) {
    throw new Error("Codex returned invalid skill launch rules.");
  }
  return config.flatMap((value): Array<{ name: string; enabled: boolean } | { path: string; enabled: boolean }> => {
    const rule = asRecord(value);
    if (!rule || typeof rule.enabled !== "boolean") return [];
    if (typeof rule.name === "string" && rule.path === undefined) {
      return [{ name: rule.name, enabled: rule.enabled }];
    }
    if (typeof rule.path === "string" && rule.name === undefined) {
      return [{ path: rule.path, enabled: rule.enabled }];
    }
    return [];
  });
}

/**
 * Codex recursively merges `mcp_servers`, so an empty table does not erase
 * servers configured in lower layers. Pin every inventoried server off in the
 * helper-thread overlay.
 */
function buildCodexHelperConfig(
  baseConfig: NonNullable<CodexThreadStartParams["config"]>,
  serverNames: string[],
  disableExecution = false,
): NonNullable<CodexThreadStartParams["config"]> {
  return {
    ...baseConfig,
    // Legacy notifications are independent of features.hooks and can receive
    // helper output. Keep both suppressions thread-local on the shared server.
    notify: [],
    // Apply to both config variants: trusted hooks run outside model-tool
    // approval/sandbox handling, including before the helper's first turn.
    features: {
      ...(asRecord(baseConfig.features) ?? {}),
      hooks: false,
      ...(disableExecution ? {
        shell_tool: false,
        unified_exec: false,
        js_repl: false,
        code_mode: false,
        code_mode_only: false,
        multi_agent: false,
        multi_agent_v2: false,
        enable_fanout: false,
      } : {}),
    },
    ...(serverNames.length > 0 ? {
      mcp_servers: Object.fromEntries(
        serverNames.map((name) => [name, { enabled: false }]),
      ),
    } : {}),
  };
}

function readConfiguredMcpServerNames(value: unknown): string[] {
  const effectiveConfig = asRecord(asRecord(value)?.config);
  if (!effectiveConfig) {
    throw new Error("codex_title_config_read_invalid_response");
  }
  const configuredServersValue = effectiveConfig.mcp_servers;
  if (configuredServersValue === undefined) {
    return [];
  }
  const configuredServers = asRecord(configuredServersValue);
  if (!configuredServers) {
    throw new Error("codex_title_config_read_invalid_mcp_servers");
  }
  return Object.keys(configuredServers).sort();
}

function createCodexObserverWithConfigReadRedaction(
  observer: JsonRpcObserver | undefined,
): JsonRpcObserver | undefined {
  if (!observer) {
    return undefined;
  }
  const sensitiveRequestIds = new Set<string>();

  return {
    onMessage: async (event) => {
      const redactedEvent = redactCodexThreadMcpCredentials(event);
      const requestId = redactedEvent.envelope.id;
      const requestKey = requestId === null || requestId === undefined
        ? undefined
        : String(requestId);
      if (
        redactedEvent.direction === "outbound"
        && redactedEvent.envelope.method === "config/read"
        && (
          redactedEvent.diagnostics?.callerReason === CODEX_THREAD_TITLE_CONFIG_READ_REASON
          || redactedEvent.diagnostics?.callerReason === CODEX_CONNECTION_MCP_CONFIG_READ_REASON
          || redactedEvent.diagnostics?.callerReason === CODEX_THREAD_MCP_RUNTIME_PREPARATION_REASON
          || redactedEvent.diagnostics?.callerReason === CODEX_SKILL_PROFILE_CONFIG_READ_REASON
        )
        && requestKey
      ) {
        sensitiveRequestIds.add(requestKey);
        await observer.onMessage(redactedEvent);
        return;
      }
      if (
        redactedEvent.direction !== "inbound"
        || !requestKey
        || !sensitiveRequestIds.delete(requestKey)
        || !Object.hasOwn(redactedEvent.envelope, "result")
      ) {
        await observer.onMessage(redactedEvent);
        return;
      }

      const names = readConfiguredMcpServerNames(redactedEvent.envelope.result);
      const envelope: JsonRpcObserverEvent["envelope"] = {
        ...redactedEvent.envelope,
        result: {
          config: {
            mcp_servers: Object.fromEntries(names.map((name) => [name, {}])),
          },
        },
      };
      await observer.onMessage({
        ...redactedEvent,
        envelope,
        raw: JSON.stringify(envelope),
      });
    },
  };
}

function redactCodexThreadMcpCredentials(
  event: JsonRpcObserverEvent,
): JsonRpcObserverEvent {
  if (
    event.direction !== "outbound"
    || (
      event.envelope.method !== "thread/start"
      && event.envelope.method !== "thread/resume"
      && event.envelope.method !== "thread/fork"
    )
  ) {
    return event;
  }
  const params = asRecord(event.envelope.params);
  const config = asRecord(params?.config);
  const servers = asRecord(config?.mcp_servers);
  if (!params || !config || !servers) {
    return event;
  }

  let redacted = false;
  const redactedServers = Object.fromEntries(
    Object.entries(servers).map(([name, value]) => {
      const server = asRecord(value);
      const headers = asRecord(server?.http_headers);
      const environment = asRecord(server?.env);
      if (!server || (!headers && !environment)) {
        return [name, value];
      }
      redacted = true;
      return [
        name,
        {
          ...server,
          ...(headers ? {
            http_headers: Object.fromEntries(Object.keys(headers).map((key) => [key, "[redacted]"])),
          } : {}),
          ...(environment ? {
            env: Object.fromEntries(Object.keys(environment).map((key) => [key, "[redacted]"])),
          } : {}),
        },
      ];
    }),
  );
  if (!redacted) {
    return event;
  }

  const envelope: JsonRpcObserverEvent["envelope"] = {
    ...event.envelope,
    params: {
      ...params,
      config: {
        ...config,
        mcp_servers: redactedServers,
      },
    },
  };
  return {
    ...event,
    envelope,
    raw: JSON.stringify(envelope),
  };
}

function readMcpServerInventoryPage(value: unknown): {
  names: string[];
  namesWithTools: string[];
  nextCursor?: string;
} {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.data)) {
    throw new Error("codex_title_mcp_inventory_invalid_response");
  }

  const namesWithTools: string[] = [];
  const names = record.data.map((item) => {
    const name = readStringFromRecord(item, "name");
    if (!name) {
      throw new Error("codex_title_mcp_inventory_invalid_server");
    }
    const tools = asRecord(asRecord(item)?.tools);
    if (!tools) {
      throw new Error("codex_title_mcp_inventory_invalid_tools");
    }
    if (Object.keys(tools).length > 0) {
      namesWithTools.push(name);
    }
    return name;
  });
  const nextCursorValue = record.nextCursor;
  if (nextCursorValue === null || nextCursorValue === undefined) {
    return { names, namesWithTools };
  }
  if (typeof nextCursorValue !== "string" || !nextCursorValue.trim()) {
    throw new Error("codex_title_mcp_inventory_invalid_cursor");
  }
  return { names, namesWithTools, nextCursor: nextCursorValue.trim() };
}

function readMcpAuthStatus(value: unknown): CodexMcpServerSummary["authStatus"] {
  if (value === "not_logged_in") return "notLoggedIn";
  if (
    value === "unknown"
    || value === "unsupported"
    || value === "notLoggedIn"
    || value === "bearerToken"
    || value === "oAuth"
  ) {
    return value;
  }
  throw new Error("codex_mcp_inventory_invalid_auth_status");
}

function readMcpResourceSummaries(
  value: unknown,
): NonNullable<CodexMcpServerSummary["resources"]> {
  if (!Array.isArray(value)) {
    throw new Error("codex_mcp_inventory_invalid_resources");
  }
  return value.map((item) => {
    const record = asRecord(item);
    const name = readStringFromRecord(record, "name");
    const uri = readStringFromRecord(record, "uri");
    if (!name || !uri) {
      throw new Error("codex_mcp_inventory_invalid_resource");
    }
    const title = readStringFromRecord(record, "title");
    return { name, uri, ...(title ? { title } : {}) };
  });
}

function readMcpResourceTemplateSummaries(
  value: unknown,
): NonNullable<CodexMcpServerSummary["resourceTemplates"]> {
  if (!Array.isArray(value)) {
    throw new Error("codex_mcp_inventory_invalid_resource_templates");
  }
  return value.map((item) => {
    const record = asRecord(item);
    const name = readStringFromRecord(record, "name");
    const uriTemplate = readStringFromRecord(record, "uriTemplate");
    if (!name || !uriTemplate) {
      throw new Error("codex_mcp_inventory_invalid_resource_template");
    }
    const title = readStringFromRecord(record, "title");
    return { name, uriTemplate, ...(title ? { title } : {}) };
  });
}

function readMcpServerStatusPage(
  value: unknown,
  detail: CodexMcpInventoryDetail,
): { servers: CodexMcpServerSummary[]; nextCursor?: string } {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.data)) {
    throw new Error("codex_mcp_inventory_invalid_response");
  }

  const servers = record.data.map((item) => {
    const server = asRecord(item);
    const name = readStringFromRecord(server, "name");
    const tools = asRecord(server?.tools);
    if (!name || !tools) {
      throw new Error("codex_mcp_inventory_invalid_server");
    }
    return {
      name,
      ...(typeof server?.environmentId === "string" || server?.environmentId === null ? { environmentId: server.environmentId } : {}),
      authStatus: readMcpAuthStatus(server?.authStatus),
      tools: Object.keys(tools).sort((left, right) => left.localeCompare(right)),
      ...(detail === "full"
        ? {
            resources: readMcpResourceSummaries(server?.resources),
            resourceTemplates: readMcpResourceTemplateSummaries(
              server?.resourceTemplates,
            ),
          }
        : {}),
    } satisfies CodexMcpServerSummary;
  });
  const nextCursorValue = record.nextCursor;
  if (nextCursorValue === null || nextCursorValue === undefined) {
    return { servers };
  }
  if (typeof nextCursorValue !== "string" || !nextCursorValue.trim()) {
    throw new Error("codex_mcp_inventory_invalid_cursor");
  }
  return { servers, nextCursor: nextCursorValue.trim() };
}

function readThreadInstructionSources(value: unknown): string[] | null {
  const sources = asRecord(value)?.instructionSources;
  if (!Array.isArray(sources)) {
    return null;
  }
  const normalized: string[] = [];
  for (const source of sources) {
    if (typeof source !== "string" || !source.trim()) {
      return null;
    }
    normalized.push(source.trim());
  }
  return normalized;
}

function pickString(
  record: Record<string, unknown>,
  keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function readStringFromRecord(value: unknown, key: string): string | undefined {
  const record = asRecord(value);
  return record ? pickString(record, [key]) : undefined;
}

function buildHelperTurnKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

function readHelperTokenUsage(params: unknown): unknown {
  const record = asRecord(params);
  if (!record) {
    return undefined;
  }
  const turn = asRecord(record.turn);
  return (
    record.tokenUsage ??
    record.token_usage ??
    record.usage ??
    turn?.tokenUsage ??
    turn?.token_usage ??
    turn?.usage
  );
}

function extractTurnIdFromNotificationParams(params: unknown): string | undefined {
  const directTurnId = readStringFromRecord(params, "turnId");
  if (directTurnId) {
    return directTurnId;
  }

  const turn = asRecord(params)?.turn;
  return readStringFromRecord(turn, "id");
}

function extractThreadIdFromNotification(
  notification: AppServerNotification,
  rawParams: unknown
): string | undefined {
  return (
    readStringFromRecord(notification.params, "threadId") ??
    extractThreadIdFromValue(rawParams)
  );
}

type StructuredRecordPredicate = (record: Record<string, unknown>) => boolean;

const TITLE_RECORD_PREDICATE: StructuredRecordPredicate = (record) =>
  isThreadTitleObject(record);

/**
 * Locate the structured-output record in a helper-turn result tree. The shape
 * is identified by a caller-supplied predicate (a `{title}` record for title
 * generation, an arbitrary-schema record for other one-shots), so the same
 * extraction serves both title generation and generic structured output.
 */
function findStructuredRecord(
  value: unknown,
  isMatch: StructuredRecordPredicate,
): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    const record = asRecord(parseStructuredValue(value));
    return record && isMatch(record) ? record : undefined;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findStructuredRecord(entry, isMatch);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  if (isMatch(record)) {
    return record;
  }

  for (const key of [
    "output",
    "content",
    "message",
    "text",
    "item",
    "items",
    "turn",
    "response",
    "result",
    "data",
  ]) {
    const found = findStructuredRecord(record[key], isMatch);
    if (found) {
      return found;
    }
  }

  return undefined;
}

function isThreadTitleObject(value: unknown): value is { title: string } {
  const record = asRecord(value);
  return typeof record?.title === "string" && record.title.trim().length > 0;
}

function pickRawString(
  record: Record<string, unknown>,
  keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function pickStringAllowEmpty(
  record: Record<string, unknown> | null | undefined,
  keys: string[]
): string | undefined {
  if (!record) {
    return undefined;
  }

  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function usageCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function pickNumber(
  record: Record<string, unknown>,
  keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function pickFiniteNumber(
  record: Record<string, unknown>,
  keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function pickFiniteNumericValue(
  record: Record<string, unknown>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function pickBoolean(
  record: Record<string, unknown>,
  keys: string[]
): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") {
      return value;
    }
  }
  return undefined;
}

function extractRequestMetadata(value: unknown): {
  threadId?: string;
  turnId?: string;
  requestId?: string;
} {
  const record = asRecord(value);
  if (!record) {
    return {};
  }

  const threadRecord = asRecord(record.thread) ?? asRecord(record.session);
  const turnRecord = asRecord(record.turn);

  return {
    threadId:
      pickString(record, ["threadId", "thread_id", "conversationId", "conversation_id"]) ??
      pickString(threadRecord ?? {}, ["id", "threadId", "thread_id", "conversationId"]),
    turnId:
      pickString(record, ["turnId", "turn_id", "runId", "run_id"]) ??
      pickString(turnRecord ?? {}, ["id", "turnId", "turn_id", "runId", "run_id"]),
    requestId:
      pickString(record, [
        "requestId",
        "request_id",
        "serverRequestId",
        "approvalId",
        "approval_id",
        "callId",
        "call_id",
        "id",
      ]) ??
      pickString(asRecord(record.serverRequest) ?? {}, ["id", "requestId", "request_id"]),
  };
}

function normalizePendingRequestNotification(
  method: string,
  params: unknown,
  rpcId?: JsonRpcId,
): AppServerPendingRequestNotification {
  const record = asRecord(params) ?? {};
  const metadata = extractRequestMetadata(params);
  const normalizedMode =
    method === "mcpServer/elicitation/request"
    && (record.mode === "openai/form" || record.mode === "openaiForm")
      ? "form"
      : undefined;

  return {
    method,
    params: {
      ...record,
      ...(normalizedMode ? { mode: normalizedMode } : {}),
      ...(metadata.threadId ? { threadId: metadata.threadId } : {}),
      ...(metadata.turnId ? { turnId: metadata.turnId } : {}),
      requestId: metadata.requestId ?? String(rpcId ?? `${method}-request`),
    } as AppServerPendingRequestNotification["params"],
  };
}

// Codex's auto-review circuit breaker interrupts a turn after too many
// denials. By default it reports that only through this guardianWarning text
// and then a plain interrupted turn/completed. With
// `auto_review.circuit_break_action = "strict"` the interrupted turn also
// carries `codexErrorInfo: "tooManyDenials"`.
const GUARDIAN_DENIAL_LIMIT_WARNING =
  /rejected too many approval requests[\s\S]*interrupting the turn/i;

function isGuardianDenialLimitWarning(message: string): boolean {
  return GUARDIAN_DENIAL_LIMIT_WARNING.test(message);
}

/**
 * Codex signals a failed turn through `turn/completed` with `turn.status` set
 * to "failed". Translate that into the normalized `turn/failed` notification the
 * rest of the app already understands, carrying a human-readable error message.
 * A turn that Codex interrupted at the auto-review denial limit fails the same
 * way. Returns undefined when the notification is not a failed `turn/completed`, in
 * which case the caller falls through to the generic passthrough normalizer.
 */
function normalizeFailedTurnCompletedNotification(
  method: string,
  record: Record<string, unknown>,
  metadata: { threadId?: string; turnId?: string },
  guardianDenialLimitMessage?: string,
  modelCatalog?: readonly BackendModelOption[],
): AppServerNotification | undefined {
  if (method !== "turn/completed") {
    return undefined;
  }
  const turn = asRecord(record.turn);
  if (!turn) return undefined;
  const turnId = pickString(turn, ["id", "turnId", "turn_id"]) ?? metadata.turnId;
  const status = pickString(turn, ["status"]);
  const completion = turnId ? failedTaskCompletion(turn, turnId) : undefined;
  const turnError = asRecord(turn.error) ?? asRecord(completion?.error);
  // Codex stopped this turn, not the operator, so report it as a failure.
  const deniedTooOften =
    status === "interrupted"
    && (pickString(turnError ?? {}, ["codexErrorInfo"]) === "tooManyDenials"
      || guardianDenialLimitMessage !== undefined);
  if (status !== "failed" && !deniedTooOften && !completion && !(status === "completed" && turnError)) {
    return undefined;
  }

  const threadId =
    metadata.threadId ?? pickString(record, ["threadId", "thread_id"]);
  if (!turnId || !threadId) {
    return undefined;
  }

  const providerMessage = parseCodexTurnErrorMessage(
    pickStringAllowEmpty(turnError, ["message"]) ?? guardianDenialLimitMessage,
  );
  // A model listed by this process can still be rejected on an individual
  // turn. Codex supplies the rejected ID only in the message. Never infer it
  // from a mutable thread selection or invalidate the catalog for other threads.
  const listedModelRejected = status === "failed" && turnError?.codexErrorInfo === "modelNotFound"
    && modelCatalog?.some(({ id }) => providerMessage.startsWith(`The '${id}' model is not supported when using Codex`));
  const message = listedModelRejected
    ? `Codex listed this model but rejected it for this turn. Try a new thread or choose another model.\n\n${providerMessage}`
    : providerMessage;
  const block = detectProviderResponseBlock(turnError);
  // The provider's text is the instruction; the tag only lets the owner offer
  // a fresh Codex sign-in beside it.
  const recovery = status === "failed" && isCodexHardwareKeyReauthenticationRequired(turnError)
    ? "codexHardwareKeySignIn" as const
    : undefined;
  const startedAt = normalizeEpochTimestamp(
    pickNumber(turn, ["startedAt", "started_at"]),
  );
  const completedAt = normalizeEpochTimestamp(
    pickNumber(turn, ["completedAt", "completed_at"]) ?? pickNumber(completion ?? {}, ["completed_at"]),
  );
  const durationMs = pickFiniteNumber(turn, ["durationMs", "duration_ms"]);

  const rawCodexErrorInfo = turnError?.codexErrorInfo ?? turnError?.codex_error_info;
  const sanitizedCodexErrorInfo = sanitizeCodexErrorInfoForTurnFailure(rawCodexErrorInfo);

  return {
    method: "turn/failed",
    params: {
      threadId,
      turnId,
      turn: {
        id: turnId,
        status: "failed",
        ...(typeof turn.rootTurnId === "string" || turn.rootTurnId === null
          ? { rootTurnId: turn.rootTurnId } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        error: {
          message,
          ...(sanitizedCodexErrorInfo !== undefined ? { codexErrorInfo: sanitizedCodexErrorInfo } : {}),
          ...(recovery ? { recovery } : {}),
          ...(block ? { block } : {}),
        },
      },
    },
  };
}

function sanitizeCodexErrorInfoForTurnFailure(value: unknown): unknown {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  const record = asRecord(value);
  if (!record) return undefined;
  const result: Record<string, unknown> = {};
  for (const key of [
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
    "activeTurnNotSteerable",
    "contentFilter",
  ] as const) {
    if (!(key in record)) continue;
    const inner = asRecord(record[key]);
    const status = inner && typeof inner.httpStatusCode === "number" && Number.isFinite(inner.httpStatusCode)
      ? inner.httpStatusCode
      : null;
    result[key] = inner ? { httpStatusCode: status } : {};
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Codex's model-routing notifications, aliased to PwrAgent's turn notices.
 * Each reports something different about one turn:
 * - `model/safetyBuffering/updated`: output is held for a safety review, or
 *   the hold ended. `fasterModel` is only a hint; nothing switches models.
 * - `model/rerouted`: a different model answered than the one requested.
 * - `model/verification`: the account is asked to complete a verification.
 * A payload without its thread, turn, or required fields is dropped rather
 * than forwarded half-formed.
 */
function normalizeModelRoutingNotification(
  method: string,
  record: Record<string, unknown>,
): AppServerNotification | null | undefined {
  if (
    method !== "model/safetyBuffering/updated"
    && method !== "model/rerouted"
    && method !== "model/verification"
  ) {
    return undefined;
  }
  const threadId = pickString(record, ["threadId"]);
  const turnId = pickString(record, ["turnId"]);
  if (!threadId || !turnId) return null;
  if (method === "model/safetyBuffering/updated") {
    const params = record as Partial<CodexModelSafetyBufferingUpdatedNotification>;
    const model = typeof params.model === "string" ? params.model.trim() : "";
    if (!model || typeof params.showBufferingUi !== "boolean") return null;
    const fasterModel = typeof params.fasterModel === "string" ? params.fasterModel.trim() : "";
    return {
      method: "turn/safetyBuffering/updated",
      params: {
        threadId,
        turnId,
        model,
        buffering: params.showBufferingUi,
        ...(fasterModel ? { fasterModel } : {}),
      },
    };
  }
  if (method === "model/rerouted") {
    const params = record as Partial<CodexModelReroutedNotification>;
    const fromModel = typeof params.fromModel === "string" ? params.fromModel.trim() : "";
    const toModel = typeof params.toModel === "string" ? params.toModel.trim() : "";
    if (!fromModel || !toModel) return null;
    return {
      method: "turn/modelRerouted",
      params: {
        threadId,
        turnId,
        fromModel,
        toModel,
        reason: typeof params.reason === "string" ? params.reason : "",
      },
    };
  }
  const params = record as Partial<CodexModelVerificationNotification>;
  const verifications = Array.isArray(params.verifications)
    // Kept as strings: a newer Codex can send values this schema lacks.
    ? [...new Set((params.verifications as unknown[]).filter(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    ))]
    : [];
  if (verifications.length === 0) return null;
  return {
    method: "turn/verificationRequested",
    params: { threadId, turnId, verifications },
  };
}

/**
 * Codex reports a provider's content filter as a stream error: on a retry the
 * message is "Reconnecting... n/N", which reads as a network fault. Returns the
 * error tagged with the block so every consumer can name it instead.
 */
function tagProviderBlockedError(
  method: string,
  record: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (method !== "error") return undefined;
  const error = asRecord(record.error);
  const block = detectProviderResponseBlock(error);
  return error && block ? { ...error, block } : undefined;
}

type LiveItemMetadata = {
  threadId: string;
  turnId?: string;
  phase?: AppServerTranscriptPhase;
  startedAtMs?: number;
};

function decodeThreadGoal(value: unknown, threadId: string): ThreadGoalView {
  const goal = asRecord(value) as Partial<ThreadGoal> | null;
  if (!goal || goal.threadId !== threadId || typeof goal.objective !== "string"
    || (goal.status !== "active" && goal.status !== "paused" && goal.status !== "blocked"
      && goal.status !== "usageLimited" && goal.status !== "budgetLimited" && goal.status !== "complete")
    || (goal.tokenBudget !== null && typeof goal.tokenBudget !== "number")
    || typeof goal.tokensUsed !== "number" || typeof goal.timeUsedSeconds !== "number"
    || typeof goal.updatedAt !== "number") {
    throw new Error("Codex returned an invalid thread goal.");
  }
  const { objective, status, tokenBudget, tokensUsed, timeUsedSeconds, updatedAt } = goal;
  return { threadId, objective, status, tokenBudget, tokensUsed, timeUsedSeconds, updatedAt };
}

function normalizeGoalNotification(
  method: "thread/goal/updated" | "thread/goal/cleared",
  params: unknown,
): AppServerNotification | null {
  const record = asRecord(params);
  if (typeof record?.threadId !== "string") return null;
  const { threadId } = record;
  if (method === "thread/goal/cleared") return { method, params: { threadId } };
  try {
    return { method, params: { threadId, goal: decodeThreadGoal(record.goal, threadId) } };
  } catch {
    return null;
  }
}

function normalizeWindowsWorldWritableWarningNotification(
  record: Record<string, unknown>,
): AppServerNotification {
  const samplePaths = Array.isArray(record.samplePaths)
    ? record.samplePaths.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const extraCount = typeof record.extraCount === "number" && Number.isFinite(record.extraCount) && record.extraCount > 0
    ? Math.floor(record.extraCount)
    : 0;
  const failedScan = record.failedScan === true;
  const parts: string[] = [];
  if (failedScan) {
    parts.push("Windows sandbox warning: could not finish scanning workspace for world-writable directories.");
  } else {
    parts.push("Windows sandbox warning: world-writable directories detected.");
  }
  if (samplePaths.length > 0) {
    const suffix = extraCount > 0 ? ` (+${extraCount} more)` : "";
    parts.push(`Paths: ${samplePaths.join(", ")}${suffix}`);
  } else if (extraCount > 0) {
    parts.push(`${extraCount} additional path${extraCount === 1 ? "" : "s"} affected.`);
  }
  return {
    method: "warning",
    params: {
      ...(typeof record.threadId === "string" ? { threadId: record.threadId } : {}),
      message: parts.join(" "),
      source: "windows/worldWritableWarning",
      samplePaths,
      extraCount,
      failedScan,
    },
  };
}

function normalizeServerNotification(
  method: string,
  params: unknown,
  liveMessageMetadata: Map<string, LiveItemMetadata>,
  liveToolStarts: Map<string, LiveItemMetadata>,
  holdAgentText: boolean,
  guardianDenialLimitMessage?: string,
  modelCatalog?: readonly BackendModelOption[],
): AppServerNotification {
  const autoReview = normalizeAutoReviewNotification(method, params);
  if (autoReview) return autoReview;
  if (method === "thread/settings/updated") {
    return normalizeThreadSettingsUpdatedNotification(params);
  }

  const record = asRecord(params) ?? {};
  const metadata = extractRequestMetadata(params);
  if (
    metadata.threadId
    && (method === "turn/completed" || method === "turn/failed" || method === "thread/closed")
  ) {
    for (const [key, value] of liveMessageMetadata) {
      if (
        value.threadId === metadata.threadId
        && (method === "thread/closed" || value.turnId === metadata.turnId)
      ) {
        liveMessageMetadata.delete(key);
      }
    }
  }
  if (method === "thread/closed" && metadata.threadId) {
    for (const [key, value] of liveToolStarts) {
      if (value.threadId === metadata.threadId) liveToolStarts.delete(key);
    }
  }
  // A revert from any client replaces the thread's history. Downstream
  // consumers already reload a thread on PwrAgent's provider-neutral rewind.
  if (method === "thread/reverted" && typeof record.threadId === "string") {
    return {
      method: "thread/rewound",
      params: { threadId: record.threadId, updatedAt: Date.now() },
    };
  }
  if (method === "windows/worldWritableWarning") {
    return normalizeWindowsWorldWritableWarningNotification(record);
  }
  if (method === "guardianWarning" && typeof record.message === "string") {
    return { method: "warning", params: {
      ...(typeof record.threadId === "string" ? { threadId: record.threadId } : {}),
      message: record.message,
      // Guardian emits routine review decisions as warnings. Preserve them in
      // thread activity without promoting each decision to a global toast.
      presentation: "activity-only",
    } };
  }
  // Codex reports a failed turn as `turn/completed` whose `turn.status` is
  // "failed" (with the provider error in `turn.error`), not as a distinct
  // `turn/failed` method. Re-map it here, at the adapter boundary, so the rest
  // of the app sees a single, uniform `turn/failed` notification — the renderer
  // session-error banner, messaging delivery, and headless-automation error
  // extraction all already key on `turn/failed`. Doing the alias here keeps the
  // Codex-specific shape out of every downstream consumer.
  const turnRecord = asRecord(record.turn);
  const turnWithSafeItems = turnRecord && projectNotificationTurn(reconcileAnswerCopies([turnRecord])[0]!);
  const thread = asRecord(record.thread);
  const threadWithSafeTurns = thread && Array.isArray(thread.turns)
    ? { ...thread, turns: reconcileAnswerCopies(thread.turns).map((turn) => {
      const wrapped = asRecord(turn);
      return wrapped ? projectNotificationTurn(wrapped) : turn;
    }) }
    : undefined;
  const failedTurn = normalizeFailedTurnCompletedNotification(
    method,
    turnWithSafeItems ? { ...record, turn: turnWithSafeItems } : record,
    metadata,
    guardianDenialLimitMessage,
    modelCatalog,
  );
  if (failedTurn) {
    return failedTurn;
  }

  const itemRecord = asRecord(record.item);
  const normalizedItem =
    itemRecord && (method === "item/started" || method === "item/completed")
      ? normalizeLiveNotificationItem(method === "item/started" && holdAgentText && itemRecord.type === "agentMessage"
        ? withAnswerText(itemRecord, "") : itemRecord)
      : undefined;
  // Some lifecycle envelopes date only their own edge. Deltas omit the
  // message phase and start time. Keep those fields scoped to this item.
  const itemId = normalizedItem ? pickString(normalizedItem, ["id"])
    : method === "item/agentMessage/delta" ? pickString(record, ["itemId"]) : undefined;
  const key = metadata.threadId && itemId
    ? JSON.stringify([metadata.threadId, metadata.turnId, itemId])
    : undefined;
  // Tool completions can be redelivered or arrive after turn/completed.
  // Keep their starts bounded separately from turn-scoped message phases.
  const liveItemMetadata = normalizedItem && normalizedItem.type !== "agentMessage"
    ? liveToolStarts
    : liveMessageMetadata;
  const previous = key ? liveItemMetadata.get(key) : undefined;
  const phase = normalizeAgentMessagePhase(pickString(normalizedItem ?? record, ["phase"])) ?? previous?.phase;
  const times = normalizedItem ? codexItemTimes(normalizedItem, record) : undefined;
  const startedAtMs = times?.startedAtMs ?? previous?.startedAtMs;
  if (key && metadata.threadId && (phase || startedAtMs !== undefined)
    && (!previous || previous.phase !== phase || previous.startedAtMs !== startedAtMs)) {
    rememberBoundedMap(liveItemMetadata, key, { threadId: metadata.threadId, turnId: metadata.turnId, phase, startedAtMs }, 1_000);
  }
  if (normalizedItem && times) {
    Object.assign(normalizedItem, times);
    if (startedAtMs !== undefined) normalizedItem.startedAtMs = startedAtMs;
  }

  const configWarningMetadata =
    method === "configWarning"
      ? extractConfigWarningMetadata(record)
      : undefined;
  const blockedError = tagProviderBlockedError(method, record);

  return {
    method: method as AppServerNotification["method"],
    params: {
      ...record,
      ...(turnWithSafeItems ? { turn: turnWithSafeItems } : {}),
      ...(threadWithSafeTurns ? { thread: threadWithSafeTurns } : {}),
      ...(configWarningMetadata ?? {}),
      ...(blockedError ? { error: blockedError } : {}),
      ...(normalizedItem ? {
        item: normalizedItem.type === "agentMessage" && phase
          ? { ...normalizedItem, phase }
          : normalizedItem,
      } : {}),
      ...(method === "item/agentMessage/delta" && phase ? { phase } : {}),
      ...(method === "item/agentMessage/delta" && startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(metadata.threadId ? { threadId: metadata.threadId } : {}),
      ...(metadata.turnId ? { turnId: metadata.turnId } : {}),
      ...(metadata.requestId ? { requestId: metadata.requestId } : {}),
    } as AppServerNotification["params"],
  } as AppServerNotification;
}

function normalizeThreadSettingsUpdatedNotification(
  params: unknown,
): AppServerNotification {
  const record = asRecord(params) ?? {};
  const settings = asRecord(record.threadSettings) ?? asRecord(record.thread_settings) ?? {};
  // Null explicitly resets Fast. Only an absent field admits the legacy fallback.
  const tier = readNullableString(settings, ["serviceTier", "service_tier"]);
  const rawServiceTier = tier === undefined
    ? readNullableString(record, ["serviceTier", "service_tier"])
    : tier;
  const normalizedServiceTier = normalizeObservedCodexServiceTier(rawServiceTier);
  const threadId =
    pickString(record, ["threadId", "thread_id"]) ??
    pickString(settings, ["threadId", "thread_id"]);
  return {
    method: "thread/codexSettings/observed",
    params: {
      ...(threadId ? { threadId } : {}),
      ...pickOptionalString(settings, "model", ["model"]),
      ...pickOptionalString(settings, "reasoningEffort", ["reasoningEffort", "effort"]),
      ...(rawServiceTier !== undefined ? { rawServiceTier } : {}),
      ...(normalizedServiceTier !== undefined
        ? { serviceTier: normalizedServiceTier }
        : {}),
      ...observedFastModeFromCodexServiceTier(rawServiceTier),
    },
  } as AppServerNotification;
}

function readNullableString(
  record: Record<string, unknown>,
  keys: string[],
): string | null | undefined {
  for (const key of keys) {
    const value = record[key];
    if (value === null) {
      return null;
    }
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function pickOptionalString(
  record: Record<string, unknown>,
  outputKey: string,
  inputKeys: string[],
): Record<string, string> {
  const value = pickString(record, inputKeys);
  return value ? { [outputKey]: value } : {};
}

function normalizeObservedCodexServiceTier(
  serviceTier: string | null | undefined,
): string | null | undefined {
  if (serviceTier === null) {
    return null;
  }
  const normalized = serviceTier?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "priority") {
    return "fast";
  }
  if (normalized === "default") {
    return null;
  }
  return normalized;
}

function observedFastModeFromCodexServiceTier(
  serviceTier: string | null | undefined,
): { fastMode?: boolean } {
  const normalized = normalizeObservedCodexServiceTier(serviceTier);
  if (normalized === undefined) {
    return {};
  }
  return { fastMode: normalized === "fast" };
}

function extractConfigWarningMetadata(
  record: Record<string, unknown>,
): { trustedProjectPath?: string; configPath?: string } | undefined {
  const summary = pickString(record, ["summary"]);
  if (!summary) {
    return undefined;
  }

  const trustLine = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /as a trusted project in/i.test(line));
  const trustMatch = trustLine?.match(
    /add\s+(.+?)\s+as a trusted project in\s+(.+?)\s*\.?$/i,
  );
  if (!trustMatch) {
    return undefined;
  }

  const trustedProjectPath = trustMatch[1]?.trim();
  const configPath = trustMatch[2]?.trim();
  return {
    ...(trustedProjectPath ? { trustedProjectPath } : {}),
    ...(configPath ? { configPath } : {}),
  };
}

function hasTypedAnswerDecision(value: unknown): value is Record<string, unknown> & { type: "agentMessage" } {
  const item = asRecord(value);
  return item?.type === "agentMessage" && item.moderation != null;
}

type ReviewAnswerDisplay = { text: string; restricted: boolean };

function reviewRoot(turn: Record<string, unknown>): string | Record<string, unknown> {
  return pickString(turn, ["rootTurnId", "root_turn_id", "id", "turnId", "turn_id"]) ?? turn;
}

/** Resolve copies before either replay reader or a live snapshot can traverse their bodies.
 * Native review answers and exits may occupy separate turns with the same root. */
function reconcileAnswerCopies(turns: Record<string, unknown>[]): Record<string, unknown>[];
function reconcileAnswerCopies(turns: unknown[]): unknown[];
function reconcileAnswerCopies(turns: unknown[]): unknown[] {
  const groups = new Map<ReturnType<typeof reviewRoot>, {
    ids: Set<string>;
    answers: Record<string, unknown>[];
    reviews?: Map<string, ReviewAnswerDisplay>;
  }>();
  for (const value of turns) {
    const turn = asRecord(value);
    if (!Array.isArray(turn?.items)) continue;
    for (const candidate of turn.items) {
      if (!hasTypedAnswerDecision(candidate)) continue;
      const item = candidate;
      const root = reviewRoot(turn);
      let group = groups.get(root);
      if (!group) {
        group = { ids: new Set(), answers: [] };
        groups.set(root, group);
      }
      if (typeof item.id === "string") group.ids.add(item.id);
      group.answers.push(item);
    }
  }
  if (!groups.size) return turns;
  return turns.map((value) => {
    const turn = asRecord(value);
    if (!Array.isArray(turn?.items)) return value;
    const group = groups.get(reviewRoot(turn));
    if (!group) return value;
    const items = turn.items.flatMap((candidate: unknown) => {
      const item = asRecord(candidate);
      if (!item) return [candidate];
      const message = item.type === "event_msg" || item.type === "response_item" ? asRecord(item.payload) : item;
      if (message && !hasTypedAnswerDecision(message)) {
        const role = normalizeConversationRole(pickString(message, ["role", "author", "speaker", "source", "type"]));
        const id = pickString(message, ["id", "messageId", "message_id", "itemId", "item_id"]);
        if (role === "assistant" && (id ? group.ids.has(id) : message.type !== "agentMessage")) return [];
      }
      const review = normalizeReviewEventItem(item);
      if (review?.event !== "exitedreviewmode") return [item];
      group.reviews ??= indexReviewAnswers(group.answers);
      return [presentReviewCopy(item, review.item, group.reviews)];
    });
    // An output alias can also be on the outer half of a split review.
    const result: Record<string, unknown> = { ...turn, items };
    delete result.output;
    return result;
  });
}

function indexReviewAnswers(answers: Record<string, unknown>[]): Map<string, ReviewAnswerDisplay> {
  // A review artifact can carry the answer, just its summary, or both plain
  // and structured copies. A restriction wins when two source texts coincide.
  const decisions = new Map<string, ReviewAnswerDisplay>();
  for (const item of answers) {
    const { moderation, ...ordinary } = item;
    const decision = readAnswerDisplay(moderation);
    if (!decision) continue;
    const body = buildMessageContent(ordinary).text;
    const shown = "replacement" in decision
      ? { text: decision.replacement, restricted: true }
      : { text: [body, decision.annotation].filter(Boolean).join("\n\n"), restricted: false };
    for (const text of new Set([item.text, body, parsePlainReview(body).explanation])) {
      if (typeof text !== "string" || !text.trim()) continue;
      const key = normalizeSuppressionText(text);
      if (shown.restricted || !decisions.has(key)) decisions.set(key, shown);
    }
  }
  return decisions;
}

function presentReviewCopy(
  item: Record<string, unknown>,
  review: Record<string, unknown>,
  decisions: Map<string, ReviewAnswerDisplay>,
): Record<string, unknown> {
  const rawText = pickRawString(review, ["review", "text"]) ?? "";
  const fields = reviewFieldsFromItem(review, rawText);
  const matches = [rawText, fields.review, fields.output?.overall_explanation].map((text) =>
    text ? decisions.get(normalizeSuppressionText(text)) : undefined);
  const shown = matches.find((match) => match?.restricted) ?? matches.find((match) => match !== undefined);
  if (shown === undefined) return item;
  return {
    ...withAnswerText(item, shown.text),
    type: "exitedReviewMode",
    id: pickString(item, ["id", "itemId", "item_id"]) ?? pickString(review, ["id", "itemId", "item_id"]),
    review: shown.text,
    ...(!shown.restricted && fields.output ? { reviewOutput: fields.output } : {}),
    ...(!shown.restricted && fields.couldNotRun ? { data: { couldNotRun: fields.couldNotRun } } : {}),
  };
}

function projectNotificationTurn(turn: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(turn.items)) return turn;
  const items = turn.items.map((value) => {
    const item = asRecord(value);
    if (!item) return value;
    return withoutAgentMemoryInput(presentCodexAgentMessage(item));
  });
  return { ...turn, items };
}

function normalizeLiveNotificationItem(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const item = withoutAgentMemoryInput(presentCodexAgentMessage(raw));
  const normalized = { ...item };
  if (item.type === "agentMessage") {
    const phase = normalizeAgentMessagePhase(pickString(item, ["phase"]));
    if (phase) normalized.phase = phase;
  }
  const functionName =
    pickString(item, ["toolName", "tool_name", "name"]) ??
    undefined;
  if (functionName && typeof normalized.toolName !== "string") {
    normalized.toolName = functionName;
  }

  const parsedArguments = parseStructuredValue(item.arguments);
  if (parsedArguments && typeof parsedArguments === "object" && !Array.isArray(parsedArguments)) {
    normalized.arguments = parsedArguments;
  }

  return normalized;
}

function normalizeEpochTimestamp(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value < 1_000_000_000_000 ? value * 1_000 : value;
}

function findFirstNestedValue(value: unknown, keys: string[], depth = 0): unknown {
  if (depth > 8) {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = findFirstNestedValue(entry, keys, depth + 1);
      if (nested !== undefined) {
        return nested;
      }
    }
    return undefined;
  }
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    if (record[key] !== undefined) {
      return record[key];
    }
  }
  for (const child of Object.values(record)) {
    const nested = findFirstNestedValue(child, keys, depth + 1);
    if (nested !== undefined) {
      return nested;
    }
  }
  return undefined;
}

export function formatRateLimitWindowName(params: {
  limitId?: string;
  limitName?: string;
  windowKey: "primary" | "secondary";
  windowMinutes?: number;
}): string {
  const rawId = params.limitId?.trim();
  const rawName = params.limitName?.trim();
  let windowLabel: string;
  const minutes = params.windowMinutes;
  if (typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0) {
    if (minutes === 10_080) {
      windowLabel = "Weekly limit";
    } else if (minutes % 1440 === 0) {
      windowLabel = `${Math.round(minutes / 1440)}d limit`;
    } else if (minutes % 60 === 0) {
      windowLabel = `${Math.round(minutes / 60)}h limit`;
    } else {
      windowLabel = `${minutes}m limit`;
    }
  } else {
    windowLabel = params.windowKey === "primary" ? "Primary limit" : "Secondary limit";
  }
  if (!rawId || rawId.toLowerCase() === "codex") {
    return windowLabel;
  }
  return `${rawName ?? rawId} ${windowLabel}`.trim();
}

const CREDITS_RATE_LIMIT_NAME = "Credits";
const CREDITS_RATE_LIMIT_ID = "credits";

export function extractRateLimitSummaries(
  value: unknown,
): BackendRateLimitSummary[] {
  const out = new Map<string, BackendRateLimitSummary>();
  const addCredits = (snapshot: Record<string, unknown>): void => {
    const credits = extractCreditsRateLimit(snapshot);
    if (!credits) {
      return;
    }
    const existing = out.get(CREDITS_RATE_LIMIT_NAME);
    out.set(
      CREDITS_RATE_LIMIT_NAME,
      existing ? preferCreditsRateLimit(existing, credits) : credits,
    );
  };
  const addWindow = (
    windowValue: unknown,
    params: { limitId?: string; limitName?: string; windowKey: "primary" | "secondary" }
  ): void => {
    const window = asRecord(windowValue);
    if (!window) {
      return;
    }
    const usedPercent = pickFiniteNumber(window, ["usedPercent", "used_percent"]);
    const windowMinutes = pickFiniteNumber(window, [
      "windowDurationMins",
      "window_duration_mins",
      "windowMinutes",
      "window_minutes",
    ]);
    const name = formatRateLimitWindowName({
      limitId: params.limitId,
      limitName: params.limitName,
      windowKey: params.windowKey,
      windowMinutes,
    });
    out.set(name, {
      name,
      limitId: params.limitId,
      limitName: params.limitName,
      windowKey: params.windowKey,
      usedPercent,
      remaining:
        typeof usedPercent === "number" ? Math.max(0, Math.round(100 - usedPercent)) : undefined,
      resetAt: normalizeEpochTimestamp(
        pickNumber(window, ["resetsAt", "resets_at", "resetAt", "reset_at"])
      ),
      windowSeconds: typeof windowMinutes === "number" ? Math.round(windowMinutes * 60) : undefined,
      windowMinutes,
    });
  };
  const addIndividualLimit = (
    limitValue: unknown,
    params: { limitId?: string; limitName?: string },
  ): void => {
    const individualLimit = asRecord(limitValue);
    if (!individualLimit) {
      return;
    }
    const limit = pickFiniteNumericValue(individualLimit, ["limit", "max", "capacity"]);
    const used = pickFiniteNumericValue(individualLimit, ["used", "consumed"]);
    const remainingPercent = pickFiniteNumericValue(individualLimit, [
      "remainingPercent",
      "remaining_percent",
    ]);
    const usedPercent = typeof remainingPercent === "number"
      ? Math.max(0, Math.min(100, 100 - remainingPercent))
      : typeof used === "number" && typeof limit === "number" && limit > 0
        ? Math.max(0, Math.min(100, (used / limit) * 100))
        : undefined;
    const rawId = params.limitId?.trim();
    const rawName = params.limitName?.trim();
    const name = !rawId || rawId.toLowerCase() === "codex"
      ? "Individual limit"
      : `${rawName ?? rawId} Individual limit`;
    out.set(name, {
      name,
      limitId: params.limitId,
      limitName: params.limitName,
      windowKey: "individual",
      limit,
      used,
      remaining:
        typeof limit === "number" && typeof used === "number"
          ? Math.max(0, limit - used)
          : undefined,
      usedPercent,
      resetAt: normalizeEpochTimestamp(
        pickNumber(individualLimit, ["resetsAt", "resets_at", "resetAt", "reset_at"]),
      ),
    });
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach((entry) => visit(entry));
      return;
    }
    const record = asRecord(node);
    if (!record) {
      return;
    }
    if ("primary" in record || "secondary" in record || "credits" in record) {
      const limitId = pickString(record, ["limitId", "limit_id", "id"]);
      const limitName = pickString(record, ["limitName", "limit_name", "name", "label"]);
      addWindow(record.primary, { limitId, limitName, windowKey: "primary" });
      addWindow(record.secondary, { limitId, limitName, windowKey: "secondary" });
      addIndividualLimit(record.individualLimit ?? record.individual_limit, {
        limitId,
        limitName,
      });
      addCredits(record);
    }
    const byLimitId = asRecord(record.rateLimitsByLimitId ?? record.rate_limits_by_limit_id);
    if (byLimitId) {
      for (const [limitId, snapshot] of Object.entries(byLimitId)) {
        const snapshotRecord = asRecord(snapshot);
        if (!snapshotRecord) {
          continue;
        }
        const limitName = pickString(snapshotRecord, ["limitName", "limit_name", "name", "label"]);
        addWindow(snapshotRecord.primary, { limitId, limitName, windowKey: "primary" });
        addWindow(snapshotRecord.secondary, { limitId, limitName, windowKey: "secondary" });
        addIndividualLimit(
          snapshotRecord.individualLimit ?? snapshotRecord.individual_limit,
          { limitId, limitName },
        );
        addCredits(snapshotRecord);
      }
    }
    const remaining = pickFiniteNumber(record, [
      "remaining",
      "remainingCount",
      "remaining_count",
      "available",
    ]);
    const limit = pickFiniteNumber(record, ["limit", "max", "quota", "capacity"]);
    const used = pickFiniteNumber(record, ["used", "consumed", "count"]);
    const resetAt = pickNumber(record, [
      "resetAt",
      "reset_at",
      "resetsAt",
      "resets_at",
      "nextResetAt",
    ]);
    const windowSeconds = pickFiniteNumber(record, [
      "windowSeconds",
      "window_seconds",
      "resetInSeconds",
      "retryAfterSeconds",
    ]);
    const name =
      pickString(record, ["name", "label", "scope", "resource", "model", "id"]) ??
      (typeof remaining === "number" ||
      typeof limit === "number" ||
      typeof used === "number" ||
      typeof resetAt === "number"
        ? `limit-${out.size + 1}`
        : undefined);
    if (name) {
      const existing = out.get(name);
      out.set(name, {
        name,
        limitId: existing?.limitId,
        limitName: existing?.limitName,
        windowKey: existing?.windowKey,
        remaining: remaining ?? existing?.remaining,
        limit: limit ?? existing?.limit,
        used: used ?? existing?.used,
        usedPercent: existing?.usedPercent,
        resetAt: normalizeEpochTimestamp(resetAt) ?? existing?.resetAt,
        windowSeconds: windowSeconds ?? existing?.windowSeconds,
        windowMinutes: existing?.windowMinutes,
      });
    }
    for (const key of [
      "limits",
      "items",
      "data",
      "results",
      "entries",
      "buckets",
      "rateLimits",
      "rate_limits",
      "rateLimitsByLimitId",
      "rate_limits_by_limit_id",
    ]) {
      visit(record[key]);
    }
  };
  visit(value);
  return [...out.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function extractCreditsRateLimit(
  snapshot: Record<string, unknown>,
): BackendRateLimitSummary | undefined {
  const credits = asRecord(snapshot.credits);
  if (!credits) {
    return undefined;
  }
  const hasCredits = pickBoolean(credits, ["hasCredits", "has_credits"]);
  const unlimited = pickBoolean(credits, ["unlimited"]);
  if (hasCredits === undefined && unlimited === undefined) {
    // Reset-credit ledgers also use a `credits` array/object. Account balance
    // snapshots always carry the boolean flags from CreditsSnapshot.
    return undefined;
  }
  return {
    name: CREDITS_RATE_LIMIT_NAME,
    limitId: CREDITS_RATE_LIMIT_ID,
    windowKey: "credits",
    hasCredits: hasCredits === true,
    unlimited: unlimited === true,
    remaining: parseCreditBalance(pickString(credits, ["balance"])),
  };
}

function preferCreditsRateLimit(
  current: BackendRateLimitSummary,
  next: BackendRateLimitSummary,
): BackendRateLimitSummary {
  if (next.unlimited && !current.unlimited) {
    return next;
  }
  if (current.unlimited && !next.unlimited) {
    return current;
  }
  const currentRemaining = current.remaining ?? Number.NEGATIVE_INFINITY;
  const nextRemaining = next.remaining ?? Number.NEGATIVE_INFINITY;
  if (nextRemaining !== currentRemaining) {
    return nextRemaining > currentRemaining ? next : current;
  }
  if (next.hasCredits && !current.hasCredits) {
    return next;
  }
  return current;
}

function parseCreditBalance(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.replace(/^\$/, "").replace(/,/g, "").trim();
  if (!trimmed) {
    return undefined;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function extractAccountSummary(value: unknown): BackendAccountSummary {
  const root = asRecord(value) ?? {};
  const account =
    asRecord(findFirstNestedValue(value, ["account"])) ?? asRecord(root.account) ?? undefined;
  const type = pickString(account ?? {}, ["type"]);
  const routing = asRecord(root.workspaceRouting ?? root.workspace_routing);
  const accountId = pickString(routing ?? {}, ["chatgptAccountId", "chatgpt_account_id"]);
  return {
    type: type === "apiKey" || type === "chatgpt" ? type : undefined,
    ...(accountId ? { accountId } : {}),
    email: pickString(account ?? {}, ["email"]),
    planType: pickString(account ?? {}, ["planType", "plan_type"]),
    requiresOpenaiAuth: pickBoolean(root, ["requiresOpenaiAuth", "requires_openai_auth"]),
  };
}

function collectText(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectText(entry));
  }
  const record = asRecord(value);
  if (!record) {
    return [];
  }

  const directKeys = [
    "text",
    "message",
    "summary",
    "title",
    "content",
    "description",
    "reason"
  ];

  const output = directKeys.flatMap((key) => collectText(record[key]));
  for (const nestedKey of ["item", "thread", "response", "result", "data"]) {
    output.push(...collectText(record[nestedKey]));
  }
  return output;
}

function dedupeJoinedText(parts: string[]): string | undefined {
  const unique = [...new Set(parts.map((value) => value.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return undefined;
  }
  return unique.join("\n\n");
}

function isCodexImageBoundaryText(value: string): boolean {
  const trimmed = value.trim();
  return /^<image\b[^>]*>$/i.test(trimmed) || /^<\/image>$/i.test(trimmed);
}

function normalizeThreadSummary(value: string | undefined): string | undefined {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  if (!trimmed) {
    return undefined;
  }

  if (
    trimmed.length > 160 ||
    trimmed.startsWith("[$") ||
    trimmed.includes("](/") ||
    trimmed.includes("/Users/")
  ) {
    return undefined;
  }

  return trimmed;
}

function measureThreadPreviewBytes(thread: RawCodexThreadSummary): number {
  const record = asRecord(thread);
  if (!record) {
    return 0;
  }
  const preview = pickString(record, [
    "preview",
    "summary",
    "snippet",
    "firstUserMessage",
    "first_user_message",
  ]);
  return preview ? Buffer.byteLength(preview) : 0;
}

function normalizeSessionOriginator(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized || undefined;
}

function isAllowedCodexSessionOriginator(value: string | undefined): boolean {
  const normalized = normalizeSessionOriginator(value);
  if (!normalized) {
    return true;
  }

  return (
    normalized.startsWith("codex") ||
    normalized === "pwragent-desktop" ||
    normalized === "pwragnt-desktop"
  );
}

function normalizeComparableFilesystemPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  return path.resolve(trimmed).replace(/[\\/]+$/, "").replaceAll("\\", "/");
}

function isPwrSnapChatWorkspacePath(value: string | undefined): boolean {
  const normalized = normalizeComparableFilesystemPath(value);
  return Boolean(normalized?.match(/\/Documents\/PwrSnap\/Chats(?:\/|$)/));
}

function isPwrSnapRuntimeContext(value: string | undefined): boolean {
  return Boolean(value?.trim().startsWith('<runtime_context source="pwrsnap"'));
}

function isKnownCompanionAppCodexThread(thread: RawCodexThreadSummary): boolean {
  if (isPwrSnapChatWorkspacePath(thread.projectKey)) {
    return true;
  }

  if (thread.title.trim() === "PwrSnap Capture Metadata Worker") {
    return true;
  }

  return isPwrSnapRuntimeContext(thread.title) || isPwrSnapRuntimeContext(thread.summary);
}

function isVisibleCodexThreadSource(thread: RawCodexThreadSummary): boolean {
  const sourceKind = thread.codexThreadSourceKind?.trim().toLowerCase();
  // Native Codex subagents appear on their originating thread as activity and
  // PwrAgent-managed workers have an inspection-only transcript. Neither is a
  // durable navigation thread. Codex source-kind variants use camelCase while
  // the durable ThreadSource marker is the lowercase string "subagent".
  return sourceKind !== "guardian_review" && !sourceKind?.startsWith("subagent");
}

function filterVisibleCodexThreads(
  threads: RawCodexThreadSummary[]
): RawCodexThreadSummary[] {
  return threads.filter(
    (thread) =>
      isAllowedCodexSessionOriginator(thread.originator) &&
      isVisibleCodexThreadSource(thread) &&
      !isKnownCompanionAppCodexThread(thread),
  );
}

function isPlaceholderThreadTitle(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "untitled thread";
}

function normalizeTitleForComparison(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function getThreadTitleInfo(rawExplicitTitle: string | undefined, derivedTitle: string | undefined): {
  title: string;
  titleSource: AppServerThreadTitleSource;
} {
  const explicitTitle = normalizeExplicitThreadName(rawExplicitTitle);
  const shortenedDerivedTitle = shortenDerivedThreadTitle(derivedTitle) ?? derivedTitle;

  if (explicitTitle && !isPlaceholderThreadTitle(explicitTitle)) {
    if (
      derivedTitle &&
      (normalizeTitleForComparison(explicitTitle) === normalizeTitleForComparison(derivedTitle) ||
        (shortenedDerivedTitle &&
          normalizeTitleForComparison(explicitTitle) ===
            normalizeTitleForComparison(shortenedDerivedTitle)))
    ) {
      return {
        title: shortenedDerivedTitle ?? explicitTitle,
        titleSource: "derived",
      };
    }

    return {
      title: explicitTitle,
      titleSource: "explicit",
    };
  }

  if (derivedTitle) {
    return {
      title: shortenedDerivedTitle ?? derivedTitle,
      titleSource: "derived",
    };
  }

  return {
    title: "Untitled thread",
    titleSource: "fallback",
  };
}

function normalizeExplicitThreadName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || isPlaceholderThreadTitle(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function isPlaceholderThreadName(value: string | undefined): boolean {
  return isPlaceholderThreadTitle(value);
}

function deriveThreadNameFromInput(input: AppServerTurnInputItem[]): string | undefined {
  const text = input
    .filter((item): item is Extract<AppServerTurnInputItem, { type: "text" }> => item.type === "text")
    .map((item) => item.text.trim())
    .filter(Boolean)
    .join("\n");

  return (shortenDerivedThreadTitle(text) ?? text) || undefined;
}

async function resolveThreadProjectKey(
  thread: RawCodexThreadSummary
): Promise<string | undefined> {
  const projectKey = thread.projectKey?.trim();
  return projectKey || undefined;
}

function buildProjectKeyLinkedDirectories(
  projectKey: string | undefined
): LinkedDirectorySummary[] {
  const directoryPath = projectKey?.trim();
  if (!directoryPath) {
    return [];
  }

  const resolvedPath = path.isAbsolute(directoryPath)
    ? directoryPath
    : path.resolve(directoryPath);
  const isWorktree = isToolManagedWorktreeRootPath(resolvedPath);

  return [
    {
      id: resolvedPath,
      label: path.basename(resolvedPath) || resolvedPath,
      path: resolvedPath,
      ...(isWorktree ? { worktreePath: resolvedPath } : {}),
      kind: isWorktree ? "worktree" : "local",
    },
  ];
}

function normalizeConversationRole(
  value: string | undefined
): "user" | "assistant" | undefined {
  const normalized = value?.trim().replace(/[-_\s]/g, "").toLowerCase();
  if (normalized === "user" || normalized === "usermessage") {
    return "user";
  }
  if (
    normalized === "assistant" ||
    normalized === "agentmessage" ||
    normalized === "assistantmessage"
  ) {
    return "assistant";
  }
  return undefined;
}

function normalizeAgentMessagePhase(
  value: string | undefined
): AppServerTranscriptPhase | undefined {
  if (value === "commentary") {
    return "commentary";
  }
  if (value === "partial" || value === "partial_answer") {
    return "partial";
  }
  if (value === "final" || value === "final_answer") {
    return "final";
  }
  return undefined;
}

function collectLegacyMessageText(record: Record<string, unknown>): string {
  return (
    dedupeJoinedText([
      ...collectText(record.content),
      ...collectText(record.text),
      ...collectText(record.message),
      ...collectText(record.messages),
      ...collectText(record.input),
      ...collectText(record.output),
      ...collectText(record.parts)
    ]) ?? ""
  );
}

function isReviewActionText(text: string): boolean {
  return text.includes("<user_action>") && text.includes("<action>review</action>");
}

function isPlainReviewFindingText(text: string): boolean {
  return (
    /\b(?:full\s+)?review comments?:/i.test(text) &&
    /(?:^|\n)\s*-\s*\[P[0-3]\]\s+.+(?:\s+—\s+|\s+-\s+).+:\d+/u.test(text)
  );
}

function shouldUseAssistantReviewText(params: {
  assistantText: string;
  reviewText: string;
}): boolean {
  if (!isPlainReviewFindingText(params.assistantText)) {
    return false;
  }

  const normalizedAssistant = normalizeSuppressionText(params.assistantText);
  const normalizedReview = normalizeSuppressionText(params.reviewText);
  return (
    !normalizedReview ||
    normalizedAssistant === normalizedReview ||
    normalizedAssistant.startsWith(normalizedReview) ||
    normalizedAssistant.includes(normalizedReview)
  );
}

function normalizeSuppressionText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function collectReviewSuppressionTexts(
  value: unknown,
  displayedAnswers?: Map<string, Record<string, unknown>>,
): Set<string> {
  const output = new Set<string>();

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach((entry) => visit(entry));
      return;
    }

    const raw = asRecord(node);
    if (!raw) return;
    const record = presentCodexAgentMessage(raw);
    if (record !== raw && typeof record.id === "string") displayedAnswers?.set(record.id, record);

    const role = normalizeConversationRole(
      pickString(record, ["role", "author", "speaker", "source", "type"])
    );
    if (role === "assistant") {
      const text = collectLegacyMessageText(record);
      if (isPlainReviewFindingText(text)) {
        output.add(normalizeSuppressionText(text));
      }
    }

    const report = normalizeReviewOutputRecord(reviewOutputFromItem(record));
    if (report?.overall_explanation) {
      output.add(normalizeSuppressionText(report.overall_explanation));
    }
    const reviewEvent = normalizeReviewEventItem(record);
    if (reviewEvent?.event === "exitedreviewmode") {
      const review = pickRawString(reviewEvent.item, ["review", "text"]);
      if (review) {
        output.add(normalizeSuppressionText(review));
      }
    }

    for (const key of [
      "items",
      "messages",
      "content",
      "parts",
      "entries",
      "data",
      "results",
      "turns",
      "events",
      "payload",
      "item",
      "message",
      "thread",
      "response",
      "result"
    ]) {
      visit(record[key]);
    }
  };

  visit(value);
  return output;
}

function collectAssistantReviewTexts(items: Record<string, unknown>[]): string[] {
  const output: string[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const role = normalizeConversationRole(
      pickString(item, ["role", "author", "speaker", "source", "type"])
    );
    if (role !== "assistant") {
      continue;
    }

    const text = buildMessageContent(item).text;
    if (!isPlainReviewFindingText(text)) {
      continue;
    }

    const key = normalizeSuppressionText(text);
    if (!seen.has(key)) {
      seen.add(key);
      output.push(text);
    }
  }

  return output;
}

function collectNativeReviewTurnIds(value: unknown): Set<string> {
  const output = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }

    const record = asRecord(node);
    if (!record) {
      return;
    }

    const items = Array.isArray(record.items) ? record.items : undefined;
    if (
      items?.some((item) => {
        const candidate = asRecord(item);
        return candidate !== null && normalizeReviewEventItem(candidate) !== undefined;
      })
    ) {
      const turnId = pickString(record, ["id", "turnId", "turn_id", "runId", "run_id"]);
      if (turnId) {
        output.add(turnId);
      }
    }

    for (const key of [
      "turns",
      "entries",
      "data",
      "results",
      "events",
      "payload",
      "thread",
      "response",
      "result",
    ]) {
      visit(record[key]);
    }
  };

  visit(value);
  return output;
}

function shouldSuppressConversationMessage(
  record: Record<string, unknown>,
  suppressedAssistantTexts = new Set<string>(),
  nativeReviewTurn = false,
): boolean {
  const text = collectLegacyMessageText(record);
  const role = normalizeConversationRole(
    pickString(record, ["role", "author", "speaker", "source", "type"])
  );
  return (
    isReviewActionText(text) ||
    (role === "user" && isPwrAgentInlineReviewPrompt(text)) ||
    (nativeReviewTurn && role === "user" && !record.origin && isCodexReviewPromptText(text)) ||
    (role === "assistant" && suppressedAssistantTexts.has(normalizeSuppressionText(text)))
  );
}

function normalizeRenderableImageUrl(value: string | undefined): string | undefined {
  return normalizeRenderableDynamicToolImageUrl(value, process.platform === "win32");
}

function buildImagePartFromUrl(value: string | undefined): AppServerThreadImagePart | undefined {
  const url = normalizeRenderableImageUrl(value);
  return url ? { type: "image", url } : undefined;
}

function extractDynamicToolCallImageParts(
  item: Record<string, unknown>,
  toolName: string,
): AppServerThreadImagePart[] {
  return extractSharedDynamicToolCallImageParts(item, toolName, {
    normalizeImageUrl: normalizeRenderableImageUrl,
  });
}

function extractImagePartsFromValue(value: unknown): AppServerThreadImagePart[] {
  if (typeof value === "string") {
    const part = buildImagePartFromUrl(value);
    return part ? [part] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractImagePartsFromValue(entry));
  }

  const record = asRecord(value);
  if (!record) {
    return [];
  }

  const part = buildImagePartFromUrl(
    pickString(record, [
      "image_url",
      "imageUrl",
      "url",
      "src",
      "uri",
      "path",
      "localPath",
      "local_path"
    ])
  );
  if (!part) {
    return [];
  }

  const alt = pickString(record, ["alt", "altText", "alt_text", "title", "name"]);
  if (alt) {
    part.alt = alt;
  }
  return [part];
}

function extractDirectImageParts(record: Record<string, unknown>): AppServerThreadImagePart[] {
  return [
    ...extractImagePartsFromValue(record.local_images),
    ...extractImagePartsFromValue(record.localImages),
    ...extractImagePartsFromValue(record.images),
    ...extractImagePartsFromValue(record.image_urls),
    ...extractImagePartsFromValue(record.imageUrls)
  ];
}

/**
 * Drop the generated file preamble from an echoed user message and keep each
 * referenced path's declared type, which the `mention` item does not carry.
 */
function withoutCodexFileReferencePreamble(item: Record<string, unknown>): {
  item: Record<string, unknown>;
  mimeTypes: Map<string, string>;
} {
  const mimeTypes = new Map<string, string>();
  const role = normalizeConversationRole(pickString(item, ["type"]))
    ?? normalizeConversationRole(pickString(item, ["role", "author", "speaker", "source"]));
  if (role !== "user") return { item, mimeTypes };
  const preambleText = (value: unknown): string | undefined => {
    const part = asRecord(value);
    const text = typeof value === "string" ? value
      : (part?.type === "text" || part?.type === "input_text") && typeof part.text === "string"
        ? part.text : undefined;
    return text !== undefined && isCodexFileReferencePreamble(text) ? text : undefined;
  };
  const result = { ...item };
  for (const field of ["content", "parts"]) {
    const value = result[field];
    if (!Array.isArray(value)) continue;
    result[field] = value.filter((part) => {
      const text = preambleText(part);
      if (text === undefined) return true;
      for (const [filePath, mimeType] of codexFileReferenceMimeTypes(text)) {
        mimeTypes.set(filePath, mimeType);
      }
      return false;
    });
  }
  return { item: result, mimeTypes };
}

function extractStructuredMessageParts(value: unknown): AppServerThreadMessagePart[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractStructuredMessageParts(entry));
  }

  const record = asRecord(value);
  if (!record) {
    return [];
  }

  const normalizedType = pickString(record, ["type", "contentType", "content_type"])
    ?.trim()
    .toLowerCase();

  if (
    normalizedType === "text" ||
    normalizedType === "input_text" ||
    normalizedType === "output_text"
  ) {
    const text = pickString(record, ["text", "value", "content"]);
    if (text && isCodexImageBoundaryText(text)) {
      return [];
    }
    return text ? [{ type: "text", text }] : [];
  }

  const audio = codexAudioFilePart(record);
  if (audio) return [audio];

  const imagePart = buildImagePartFromUrl(
    pickString(record, [
      "image_url",
      "imageUrl",
      "url",
      "src",
      "uri",
      "path",
      "localPath",
      "local_path"
    ])
  );
  if (
    imagePart &&
    (normalizedType === "image" ||
      normalizedType === "input_image" ||
      normalizedType === "localimage" ||
      normalizedType === "local_image" ||
      normalizedType === "output_image" ||
      normalizedType === "image_url" ||
      "image_url" in record ||
      "imageUrl" in record)
  ) {
    const alt = pickString(record, ["alt", "altText", "alt_text", "title", "name"]);
    if (alt) {
      imagePart.alt = alt;
    }
    return [imagePart];
  }

  const placeholder = codexFileImagePlaceholder(record);
  if (placeholder) return [placeholder];

  if (normalizedType === "mention") {
    const filePart = codexMentionFilePart(record);
    return filePart ? [filePart] : [];
  }

  if (normalizedType === "file" || normalizedType === "input_file") {
    const name = pickString(record, ["name", "filename", "fileName", "file_name"]);
    if (!name) {
      return [];
    }
    const part: AppServerThreadFilePart = {
      type: "file",
      name,
    };
    const mimeType = pickString(record, ["mimeType", "mime_type", "mediaType", "media_type"]);
    if (mimeType) {
      part.mimeType = mimeType;
    }
    const sizeBytes = pickNumber(record, ["sizeBytes", "size_bytes", "bytes"]);
    if (sizeBytes !== undefined) {
      part.sizeBytes = sizeBytes;
    }
    return [part];
  }

  for (const nestedKey of ["content", "parts", "input", "output", "data"]) {
    const nestedParts = extractStructuredMessageParts(record[nestedKey]);
    if (nestedParts.length > 0) {
      return nestedParts;
    }
  }

  return [];
}

function stripAgentMemoryText(text: string): string {
  return stripAgentMemoryChunk(text).text.trim();
}

function withoutAgentMemoryInput(item: Record<string, unknown>): Record<string, unknown> {
  const role = normalizeConversationRole(pickString(item, ["type"]))
    ?? normalizeConversationRole(pickString(item, ["role", "author", "speaker", "source"]));
  if (role !== "user") return item;
  const isSynthetic = (value: unknown) => {
    const part = asRecord(value);
    return typeof value === "string" ? isAgentMemoryContext(value)
      : (part?.type === "text" || part?.type === "input_text")
        && typeof part.text === "string" && isAgentMemoryContext(part.text);
  };
  const result = { ...item };
  for (const field of ["content", "parts", "input", "text", "message", "messages"]) {
    const value = result[field];
    if (Array.isArray(value)) result[field] = value.filter((part) => !isSynthetic(part));
    else if (isSynthetic(value)) delete result[field];
  }
  return result;
}

function presentCodexAgentMessage(item: Record<string, unknown>): Record<string, unknown> {
  if (item.type !== "agentMessage" || item.moderation == null) return item;
  const { moderation, ...ordinary } = item;
  const decision = readAnswerDisplay(moderation);
  if (!decision) return ordinary;
  if ("replacement" in decision) return withAnswerText(item, decision.replacement);

  // Preserve attachments and the provider's part shapes. A structured body
  // takes precedence over top-level text in exactly the same way on replay.
  const structuredText = messagePartsText(structuredMessageParts(ordinary));
  const body = structuredText ?? collectLegacyMessageText(ordinary);
  const text = [body, decision.annotation].filter(Boolean).join("\n\n");
  if (ordinary.content == null && ordinary.parts == null) return { ...ordinary, text };
  const parts = Array.isArray(ordinary.parts) ? ordinary.parts : ordinary.parts == null ? [] : [ordinary.parts];
  return { ...ordinary, text, parts: [...parts, { type: "text", text: structuredText ? decision.annotation : text }] };
}

function structuredMessageParts(record: Record<string, unknown>): AppServerThreadMessagePart[] {
  return [...extractStructuredMessageParts(record.content), ...extractStructuredMessageParts(record.parts)];
}

function messagePartsText(parts: AppServerThreadMessagePart[]): string | undefined {
  return dedupeJoinedText(parts.flatMap((part) => part.type === "text" ? [part.text] : []));
}

/** The text and parts a replay message gets from one raw message item. */
export function buildMessageContent(item: Record<string, unknown>): {
  parts?: AppServerThreadMessagePart[];
  text: string;
} {
  const { item: record, mimeTypes } = withoutCodexFileReferencePreamble(withoutAgentMemoryInput(presentCodexAgentMessage(item)));
  const structuredParts = [
    ...structuredMessageParts(record),
    ...extractDirectImageParts(record)
  ].map((part) => {
    const mimeType = part.type === "file" && !part.mimeType && part.path
      ? mimeTypes.get(part.path)
      : undefined;
    return mimeType ? { ...part, mimeType } : part;
  });

  if (structuredParts.length > 0) {
    const text = messagePartsText(structuredParts) ?? collectLegacyMessageText(record);
    const parts =
      structuredParts.some((part) => part.type === "text") || !text
        ? structuredParts
        : [{ type: "text" as const, text }, ...structuredParts];

    return {
      parts,
      text
    };
  }

  const text = collectLegacyMessageText(record);
  return { text };
}

function extractConversationMessages(value: unknown): AppServerThreadReplay["messages"] {
  const output = new ReplayConversationMessages();
  const displayedAnswers = new Map<string, Record<string, unknown>>();
  const suppressedAssistantTexts = collectReviewSuppressionTexts(value, displayedAnswers);
  const emittedAnswers = new Set<string>();
  const nativeReviewTurnIds = collectNativeReviewTurnIds(value);
  const timestampKeys = [
    "createdAt",
    "created_at",
    "startedAt",
    "started_at",
    "timestamp",
    "time",
  ];

  const visit = (
    node: unknown, inheritedCreatedAt?: number, nativeReviewTurn = false,
    hasTypedAnswers = displayedAnswers.size > 0,
  ): void => {
    if (Array.isArray(node)) {
      node.forEach((entry) => visit(entry, inheritedCreatedAt, nativeReviewTurn, hasTypedAnswers));
      return;
    }

    const raw = asRecord(node);
    if (!raw) return;
    // Legacy message mirrors can omit the typed item decision. Resolve them by
    // id before visiting their parts; equal replacement text is not identity.
    const role = normalizeConversationRole(pickString(raw, ["role", "author", "speaker", "source", "type"]));
    const messageId = role ? pickString(raw, ["id", "messageId", "message_id", "itemId", "item_id"]) : undefined;
    if (hasTypedAnswers && role === "assistant" && !messageId && raw.type !== "agentMessage") return;
    const answer = role === "assistant" && messageId ? displayedAnswers.get(messageId) : undefined;
    if (answer && messageId && (raw.moderation == null || emittedAnswers.has(messageId))) return;
    const record = answer ?? presentCodexAgentMessage(raw);
    const times = codexItemTimes(record);
    const recordCreatedAt = times.startedAtMs ?? times.completedAtMs ?? normalizeEpochTimestamp(
      pickNumber(record, timestampKeys)
    );
    const createdAt = recordCreatedAt ?? inheritedCreatedAt;

    const items = Array.isArray(record.items) ? record.items : [];
    // A legacy-only turn still owns its messages when another turn on the page
    // carries a typed decision. Unscoped mirrors cannot override a typed page.
    const childHasTypedAnswers = Array.isArray(record.items)
      ? items.some(hasTypedAnswerDecision)
      : hasTypedAnswers;
    const recordRootTurnId = pickString(record, ["rootTurnId", "root_turn_id"]);
    const isReviewTurn =
      nativeReviewTurn
      || items.some((item) => {
        const candidate = asRecord(item);
        return candidate && normalizeReviewEventItem(candidate) !== undefined;
      })
      || (recordRootTurnId !== undefined && nativeReviewTurnIds.has(recordRootTurnId));
    const citation = role === "assistant" ? codexMemoryCitation(record.memoryCitation) : {};
    const content = role ? buildMessageContent(record) : undefined;
    if (
      role && content &&
      (content.text || content.parts?.length || citation.memoryCitation) &&
      ((answer && readAnswerDisplay(raw.moderation))
        || !shouldSuppressConversationMessage(record, suppressedAssistantTexts, isReviewTurn))
    ) {
      const message: AppServerThreadMessage = {
        id: messageId ?? `message-${output.messages.length + 1}`,
        role,
        text: content.text,
        ...times,
        ...citation,
        ...(role === "assistant" ? asyncQuestionMetadata(record) : {}),
        ...(content.parts ? { parts: content.parts } : {}),
        createdAt,
      };
      if (answer) {
        emittedAnswers.add(message.id);
        output.messages.push(message);
      } else {
        const protocolItem = typeof record.id === "string" && record.id.length > 0
          && (record.type === "agentMessage" || record.type === "userMessage");
        output.append(message, protocolItem);
      }
    }

    for (const key of [
      "items",
      "messages",
      "content",
      "parts",
      "entries",
      "data",
      "results",
      "turns",
      "events",
      "payload",
      "item",
      "message",
      "thread",
      "response",
      "result"
    ]) {
      visit(record[key], createdAt, isReviewTurn, childHasTypedAnswers);
    }
  };

  visit(value);
  return output.messages;
}

function asyncQuestionMetadata(record: Record<string, unknown>): Pick<
  AppServerThreadMessageEntry,
  "delivery" | "questions"
> {
  if (record.delivery !== "async") {
    return {};
  }
  const questions = normalizeCodexAsyncQuestions(record.questions);
  return {
    delivery: "async",
    ...(questions ? { questions } : {}),
  };
}

function normalizeActivityStatus(
  value: string | undefined
): AppServerThreadActivityStatus | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "inprogress") {
    return "in_progress";
  }
  if (
    normalized === "in_progress" ||
    normalized === "completed" ||
    normalized === "failed" ||
    normalized === "cancelled"
  ) {
    return normalized;
  }
  return undefined;
}

function normalizeTurnStatus(value: string | undefined): AppServerThreadTurnStatus | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "inprogress") {
    return "in_progress";
  }
  if (
    normalized === "in_progress" ||
    normalized === "completed" ||
    normalized === "failed" ||
    normalized === "cancelled" ||
    normalized === "interrupted"
  ) {
    return normalized;
  }
  return undefined;
}

function normalizeThreadStatus(value: string | undefined): AppServerThreadStatus | undefined {
  const normalized = value?.trim().replace(/[-_\s]/g, "").toLowerCase();
  if (normalized === "active") {
    return "active";
  }
  if (normalized === "idle") {
    return "idle";
  }
  if (normalized === "notloaded") {
    return "notLoaded";
  }
  if (normalized === "unknown") {
    return "unknown";
  }
  return undefined;
}

function readThreadStatus(value: unknown): AppServerThreadStatus | undefined {
  if (typeof value === "string") {
    return normalizeThreadStatus(value);
  }

  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const statusRecord = asRecord(record.status);
  const threadRecord = asRecord(record.thread) ?? asRecord(record.session);
  const threadStatusRecord = asRecord(threadRecord?.status);

  return normalizeThreadStatus(
    pickString(statusRecord ?? {}, ["type", "status", "state"]) ??
      pickString(threadStatusRecord ?? {}, ["type", "status", "state"]) ??
      pickString(record, ["status", "state"]) ??
      pickString(threadRecord ?? {}, ["status", "state"])
  );
}

// Some App Server replay items carry the terminal event instead of a
// Turn.error. Only accept a completion for this turn, never a nested worker.
function failedTaskCompletion(turn: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  if (turn.type === "task_complete" && turn.turn_id === id && asRecord(turn.error)) return turn;
  if (!Array.isArray(turn.items)) return undefined;
  for (let index = turn.items.length - 1; index >= 0; index--) {
    const item = asRecord(turn.items[index]);
    const payload = item?.type === "event_msg" ? asRecord(item.payload) : item;
    if (payload?.type === "task_complete" && payload.turn_id === id && asRecord(payload.error)) return payload;
  }
  return undefined;
}

function extractTurnMetadata(
  turn: Record<string, unknown>
): AppServerThreadTurnMetadata | undefined {
  const id = pickString(turn, ["id", "turnId", "turn_id", "runId", "run_id"]);
  if (!id) {
    return undefined;
  }

  const startedAt = normalizeEpochTimestamp(
    pickNumber(turn, ["startedAt", "started_at", "createdAt", "timestamp", "time"])
  );
  const completedAt = normalizeEpochTimestamp(
    pickNumber(turn, ["completedAt", "completed_at"])
  );
  const durationMs = pickNumber(turn, ["durationMs", "duration_ms"]);
  const status = normalizeTurnStatus(pickString(turn, ["status"]));

  const rawRootTurnId = "rootTurnId" in turn ? turn.rootTurnId : turn.root_turn_id;

  return {
    id,
    ...(status ? { status } : {}),
    ...(typeof rawRootTurnId === "string" || rawRootTurnId === null
      ? { rootTurnId: rawRootTurnId } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(typeof durationMs === "number" ? { durationMs } : {}),
  };
}

function normalizePlanStepStatus(
  value: string | undefined
): AppServerThreadPlanStepStatus | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "inprogress") {
    return "in_progress";
  }
  if (
    normalized === "pending" ||
    normalized === "in_progress" ||
    normalized === "completed"
  ) {
    return normalized;
  }
  return undefined;
}

function collectPlanLines(text: string): AppServerThreadPlanStep[] {
  const steps = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line): AppServerThreadPlanStep[] => {
      const completedMatch = line.match(/^[-*]\s+\[(x|X)\]\s+(.+)$/);
      if (completedMatch) {
        return [{ step: completedMatch[2].trim(), status: "completed" }];
      }

      const pendingMatch = line.match(/^[-*]\s+\[\s?\]\s+(.+)$/);
      if (pendingMatch) {
        return [{ step: pendingMatch[1].trim(), status: "pending" }];
      }

      const bulletMatch = line.match(/^([-*]|\d+\.)\s+(.+)$/);
      if (bulletMatch) {
        return [{ step: bulletMatch[2].trim(), status: "pending" }];
      }

      return [];
    })
    .filter((step) => step.step.length > 0);

  const deduped = new Map<string, AppServerThreadPlanStep>();
  for (const step of steps) {
    deduped.set(`${step.status}:${step.step}`, step);
  }
  return [...deduped.values()];
}

function normalizePlanSteps(value: unknown): AppServerThreadPlanStep[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry): AppServerThreadPlanStep[] => {
    const record = asRecord(entry);
    if (!record) {
      return [];
    }

    const step = pickString(record, ["step", "title", "text", "label"]);
    const status = normalizePlanStepStatus(pickString(record, ["status", "state"]));
    if (!step || !status) {
      return [];
    }

    return [{ step, status }];
  });
}

function normalizePlanPayload(value: unknown): {
  explanation?: string;
  markdown?: string;
  steps: AppServerThreadPlanStep[];
} | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const directSteps = normalizePlanSteps(record.steps);
  const nestedPlanRecord = asRecord(record.plan);
  const nestedPlanSteps = normalizePlanSteps(record.plan);
  const nestedRecordSteps = normalizePlanSteps(nestedPlanRecord?.steps);
  const steps =
    directSteps.length > 0
      ? directSteps
      : nestedPlanSteps.length > 0
        ? nestedPlanSteps
        : nestedRecordSteps;
  const explanation =
    pickString(record, ["explanation", "summary"]) ??
    pickString(nestedPlanRecord ?? {}, ["explanation", "summary"]);
  const markdown =
    pickRawString(record, ["markdown"]) ??
    pickRawString(nestedPlanRecord ?? {}, ["markdown"]) ??
    collectLegacyMessageText(record);

  if (steps.length === 0 && !explanation && !markdown.trim()) {
    return undefined;
  }

  return {
    ...(explanation ? { explanation } : {}),
    ...(markdown.trim() ? { markdown: markdown.trim() } : {}),
    steps,
  };
}

function parseStructuredValue(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function extractNestedPlanEntryFromItem(
  item: Record<string, unknown>,
  createdAt?: number,
  turn?: AppServerThreadTurnMetadata
): AppServerThreadPlanEntry | undefined {
  for (const key of ["payload", "item", "responseItem", "response_item"]) {
    const nestedItem = asRecord(item[key]);
    if (!nestedItem) {
      continue;
    }

    const nestedPlanEntry = extractPlanEntryFromItem(
      {
        ...nestedItem,
        id:
          pickString(item, ["id", "itemId", "item_id"]) ??
          pickString(nestedItem, ["id", "itemId", "item_id", "call_id"])
      },
      createdAt,
      turn
    );
    if (nestedPlanEntry) {
      return nestedPlanEntry;
    }
  }

  return undefined;
}

function extractPlanEntryFromItem(
  item: Record<string, unknown>,
  createdAt?: number,
  turn?: AppServerThreadTurnMetadata
): AppServerThreadPlanEntry | undefined {
  const itemType = pickString(item, ["type"]);
  const normalizedItemType = itemType?.trim().toLowerCase();
  const itemId =
    pickString(item, ["id", "itemId", "item_id", "call_id"]) ?? `plan-${createdAt ?? turn?.startedAt ?? 0}`;
  const nestedPlanEntry = extractNestedPlanEntryFromItem(item, createdAt, turn);
  if (nestedPlanEntry) {
    return nestedPlanEntry;
  }

  if (normalizedItemType === "plan") {
    const normalizedPayload = normalizePlanPayload(item);
    const textSteps = collectPlanLines(collectLegacyMessageText(item));
    const steps = normalizedPayload?.steps.length
      ? normalizedPayload.steps
      : textSteps;
    const explanation = normalizedPayload?.explanation;

    if (steps.length === 0 && !explanation) {
      return undefined;
    }

    return {
      type: "plan",
      id: itemId,
      createdAt,
      ...(turn ? { turn } : {}),
      ...(explanation ? { explanation } : {}),
      ...(normalizedPayload?.markdown ? { markdown: normalizedPayload.markdown } : {}),
      steps,
    };
  }

  const functionLikeTypes = new Set([
    "functioncall",
    "function_call",
    "dynamictoolcall",
    "dynamic_tool_call",
  ]);
  const normalizedCollapsedType = normalizedItemType?.replace(/[-_\s]/g, "");
  if (!normalizedCollapsedType || !functionLikeTypes.has(normalizedCollapsedType)) {
    return undefined;
  }

  const functionName = pickString(item, ["name", "toolName", "tool_name", "text"]);
  if (functionName !== "update_plan") {
    return undefined;
  }

  const payload =
    parseStructuredValue(item.arguments) ??
    parseStructuredValue(item.input) ??
    parseStructuredValue(item.output) ??
    asRecord(item.arguments) ??
    asRecord(item.input) ??
    asRecord(item.output);
  const normalizedPayload = normalizePlanPayload(payload);
  if (!normalizedPayload) {
    return undefined;
  }

  return {
    type: "plan",
    id: itemId,
    createdAt,
    ...(turn ? { turn } : {}),
    ...(normalizedPayload.explanation
      ? { explanation: normalizedPayload.explanation }
      : {}),
    ...(normalizedPayload.markdown ? { markdown: normalizedPayload.markdown } : {}),
    steps: normalizedPayload.steps,
  };
}

function extractReviewEntryFromItem(
  item: Record<string, unknown>,
  timestamps: {
    itemCreatedAt?: number;
    turnCreatedAt?: number;
  },
  turn?: AppServerThreadTurnMetadata,
): AppServerThreadReviewEntry | undefined {
  const reviewEvent = normalizeReviewEventItem(item);
  if (!reviewEvent) {
    return undefined;
  }

  const { event, item: reviewItem, parent } = reviewEvent;
  const createdAt =
    timestamps.itemCreatedAt ??
    (event === "exitedreviewmode" ? turn?.completedAt : timestamps.turnCreatedAt);
  const text = pickRawString(reviewItem, ["review", "text"]) ?? "";
  const fields = reviewFieldsFromItem(reviewItem, text);

  return {
    type: "review",
    id:
      pickString(parent, ["id", "itemId", "item_id"]) ??
      pickString(reviewItem, ["id", "itemId", "item_id"]) ??
      `review-${event}`,
    ...fields,
    displayText:
      event === "enteredreviewmode"
        ? reviewDisplayText(reviewItem) || "Code review started"
        : undefined,
    ...(createdAt ? { createdAt } : {}),
    ...(turn ? { turn } : {}),
  };
}

function normalizeReviewEventItem(
  item: Record<string, unknown>
): {
  event: "enteredreviewmode" | "exitedreviewmode";
  item: Record<string, unknown>;
  parent: Record<string, unknown>;
} | undefined {
  if (
    normalizeItemType(pickString(item, ["type"])) === "enteredreviewmode" ||
    normalizeItemType(pickString(item, ["type"])) === "exitedreviewmode"
  ) {
    return {
      event: normalizeItemType(pickString(item, ["type"])) as
        | "enteredreviewmode"
        | "exitedreviewmode",
      item,
      parent: item,
    };
  }

  for (const key of ["payload", "item", "responseItem", "response_item", "data"]) {
    const nested = asRecord(item[key]);
    const nestedType = normalizeItemType(pickString(nested ?? {}, ["type"]));
    if (nested && (nestedType === "enteredreviewmode" || nestedType === "exitedreviewmode")) {
      return {
        event: nestedType,
        item: nested,
        parent: item,
      };
    }
  }

  return undefined;
}

function reviewDisplayText(item: Record<string, unknown>): string | undefined {
  const direct = pickRawString(item, ["review", "text"]);
  if (direct) {
    return normalizeReviewDisplayText(direct);
  }

  const hint = pickString(item, ["user_facing_hint", "userFacingHint"]);
  if (hint) {
    return normalizeReviewDisplayText(hint);
  }

  const target = asRecord(item.target);
  const targetType = pickString(target ?? {}, ["type"]);
  if (targetType === "uncommittedChanges" || targetType === "uncommitted_changes") {
    return "Review current changes";
  }
  if (targetType === "baseBranch" || targetType === "base_branch") {
    const branch = pickString(target ?? {}, ["branch", "baseBranch", "base_branch"]);
    return branch
      ? normalizeReviewDisplayText(`changes against ${branch}`)
      : "Review changes";
  }
  if (targetType === "commit") {
    const sha = pickString(target ?? {}, ["sha", "commit"]);
    return sha ? `Review commit ${sha}` : "Review commit";
  }

  return undefined;
}

function pushActivityDetail(
  details: AppServerThreadActivityDetail[],
  detailsByKey: Map<string, AppServerThreadActivityDetail>,
  detail: AppServerThreadActivityDetail,
  preserveItemId: boolean,
): void {
  const keepItemId = preserveItemId || detail.startedAtMs !== undefined || detail.completedAtMs !== undefined
    || Boolean(detail.images?.length || detail.browserUse || detail.mcpAppResourceUri);
  const key = JSON.stringify(keepItemId ? ["item", detail.id] : ["label", detail.label]);
  const existing = detailsByKey.get(key);
  if (existing) {
    if (!existing.status || existing.status === "completed") {
      existing.status = detail.status ?? existing.status;
    }
    return;
  }
  details.push(detail);
  detailsByKey.set(key, detail);
}

function normalizeFileChangeKind(
  value: string | undefined
): "add" | "delete" | "update" {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "add" || normalized === "delete" || normalized === "update") {
    return normalized;
  }
  return "update";
}

function extractDiffText(change: Record<string, unknown>): string | undefined {
  const directDiff = pickString(change, ["diff", "patch", "unifiedDiff", "unified_diff"]);
  if (directDiff) {
    return directDiff;
  }

  const diffRecord = asRecord(change.diff);
  if (diffRecord) {
    return pickString(diffRecord, ["text", "patch", "diff", "unifiedDiff", "unified_diff"]);
  }

  return undefined;
}

type FileChangeText = {
  source: "content" | "diff";
  text: string;
};

function extractFileChangeText(params: {
  change: Record<string, unknown>;
  changeKind: Record<string, unknown> | null;
  changeType: "add" | "delete" | "update";
}): FileChangeText | undefined {
  if (params.changeType === "add" || params.changeType === "delete") {
    const content =
      pickStringAllowEmpty(params.changeKind, ["content"]) ??
      pickStringAllowEmpty(params.change, ["content"]);
    if (content !== undefined) {
      return { source: "content", text: content };
    }

    const diff = extractDiffText(params.change);
    if (diff === undefined) {
      return undefined;
    }
    return looksLikeUnifiedDiff(diff)
      ? { source: "diff", text: diff }
      : { source: "content", text: diff };
  }

  const diff =
    pickStringAllowEmpty(params.changeKind, ["unified_diff", "unifiedDiff"]) ??
    extractDiffText(params.change);
  return diff !== undefined ? { source: "diff", text: diff } : undefined;
}

function looksLikeUnifiedDiff(text: string): boolean {
  let lineStart = 0;
  while (lineStart <= text.length && lineStart < 4096) {
    const lineEnd = text.indexOf("\n", lineStart);
    const end = lineEnd === -1 ? text.length : lineEnd;
    const line = text.slice(lineStart, end).trim();
    if (!line) {
      lineStart = lineEnd === -1 ? text.length + 1 : lineEnd + 1;
      continue;
    }

    if (
      line.startsWith("diff --git ") ||
      line.startsWith("--- ") ||
      line.startsWith("@@ ")
    ) {
      return true;
    }

    if (!isUnifiedDiffMetadataLine(line)) {
      return false;
    }

    lineStart = lineEnd === -1 ? text.length + 1 : lineEnd + 1;
  }

  return false;
}

function isUnifiedDiffMetadataLine(line: string): boolean {
  return (
    line.startsWith("Index: ") ||
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("copy from ") ||
    line.startsWith("copy to ") ||
    line.startsWith("Binary files ") ||
    line === "GIT binary patch" ||
    /^=+$/.test(line)
  );
}

function summarizeDiff(diff: string): { additions: number; removals: number } {
  let additions = 0;
  let removals = 0;

  let lineStart = 0;
  while (lineStart <= diff.length) {
    const lineEnd = diff.indexOf("\n", lineStart);
    const end = lineEnd === -1 ? diff.length : lineEnd;
    if (lineEnd === -1 && end === lineStart) {
      break;
    }

    if (
      end === lineStart ||
      diff.startsWith("+++", lineStart) ||
      diff.startsWith("---", lineStart) ||
      diff.startsWith("@@", lineStart) ||
      diff.startsWith("\\", lineStart)
    ) {
      lineStart = lineEnd === -1 ? diff.length + 1 : lineEnd + 1;
      continue;
    }

    if (diff.charCodeAt(lineStart) === 43) {
      additions += 1;
    } else if (diff.charCodeAt(lineStart) === 45) {
      removals += 1;
    }

    lineStart = lineEnd === -1 ? diff.length + 1 : lineEnd + 1;
  }

  return { additions, removals };
}

function countContentLines(content: string): number {
  if (content.length === 0) {
    return 0;
  }

  let lines = content.endsWith("\n") ? 0 : 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return lines;
}

function splitFileContentLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }

  const lines = content.split("\n");
  if (content.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

function summarizeFileChangeText(params: {
  changeType: "add" | "delete" | "update",
  text: FileChangeText;
}): { additions: number; removals: number } {
  if (params.text.source === "diff") {
    return summarizeDiff(params.text.text);
  }

  if (params.changeType === "add") {
    return { additions: countContentLines(params.text.text), removals: 0 };
  }

  if (params.changeType === "delete") {
    return { additions: 0, removals: countContentLines(params.text.text) };
  }

  return summarizeDiff(params.text.text);
}

function buildContentDiff(params: {
  changeType: "add" | "delete" | "update";
  content: string;
  path?: string;
}): string {
  if (params.changeType === "update") {
    return params.content;
  }

  const lines = splitFileContentLines(params.content);
  const path = params.path?.replace(/^\/+/, "") ?? "file";
  const hunkLineCount = lines.length;
  const header =
    params.changeType === "add"
      ? [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +1,${hunkLineCount} @@`]
      : [`--- a/${path}`, `+++ /dev/null`, `@@ -1,${hunkLineCount} +0,0 @@`];
  const prefix = params.changeType === "add" ? "+" : "-";
  return [...header, ...lines.map((line) => `${prefix}${line}`)].join("\n");
}

function buildFileChangeDiff(params: {
  changeType: "add" | "delete" | "update";
  text: FileChangeText;
  path?: string;
}): { diff: string; omittedReason?: string; originalLength?: number } {
  if (params.text.text.length > MAX_INLINE_FILE_DIFF_CHARS) {
    return {
      diff: "",
      omittedReason: `Large file diff omitted from transcript view (${formatByteSize(
        params.text.text.length
      )}).`,
      originalLength: params.text.text.length
    };
  }

  if (params.text.source === "diff") {
    return { diff: params.text.text };
  }

  return {
    diff: buildContentDiff({
      changeType: params.changeType,
      content: params.text.text,
      path: params.path
    })
  };
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function formatCommandLabel(command: string | undefined): string {
  return formatSharedCommandLabel(command);
}

/**
 * Extracts a bounded one-line summary for a non-message Codex item during
 * `readHistoryTailPage` without reading command output, diff bodies, or
 * reasoning content.
 */
function codexTailDeferredSummary(item: Record<string, unknown>): string | undefined {
  const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
  if (type === "commandexecution") {
    const rawCommand = pickString(item, ["command"]);
    const unwrapped = rawCommand ? unwrapAutomaticTokenMiserCommand(rawCommand) : undefined;
    const command = unwrapped ?? rawCommand;
    const actions = unwrapped !== undefined
      ? []
      : Array.isArray(item.commandActions)
        ? item.commandActions
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
        : [];
    const first = actions[0];
    if (first) {
      const actionType = pickString(first, ["type"]);
      const actionPath = pickString(first, ["path"]);
      const actionQuery = pickString(first, ["query"]);
      if (actionType === "read" && actionPath) {
        return compactWindowSummary(`Read ${path.basename(actionPath) || actionPath}`);
      }
      if (actionType === "search") {
        return compactWindowSummary(formatSearchCommandActionLabel({ path: actionPath, query: actionQuery }));
      }
      if (actionType === "listFiles") {
        return compactWindowSummary(actionPath ? `Listed ${path.basename(actionPath) || actionPath}` : "Listed files");
      }
      const actionName = pickString(first, ["name"]);
      if (actionName) {
        return compactWindowSummary(actionName);
      }
    }
    return command ? compactWindowSummary(formatCommandLabel(command)) : undefined;
  }
  if (type === "filechange") {
    const changes = Array.isArray(item.changes)
      ? item.changes
          .map((entry) => asRecord(entry))
          .filter((entry): entry is Record<string, unknown> => entry !== null)
      : [];
    const paths = changes
      .map((change) => pickString(change, ["path"]))
      .filter((entry): entry is string => Boolean(entry));
    if (paths.length === 1) {
      return compactWindowSummary(`Edited ${path.basename(paths[0]!) || paths[0]!}`);
    }
    if (paths.length > 1) {
      const firstBase = path.basename(paths[0]!) || paths[0]!;
      return compactWindowSummary(`Edited ${firstBase} (+${paths.length - 1} more)`);
    }
    return undefined;
  }
  if (type === "mcptoolcall") {
    const title = pickString(item, ["toolTitle"]);
    if (title) return compactWindowSummary(title);
    const server = pickString(item, ["connectorName", "server"]);
    const tool = pickString(item, ["tool", "toolName"]);
    if (server && tool) return compactWindowSummary(`${server}/${tool}`);
    return tool ? compactWindowSummary(tool) : undefined;
  }
  if (type === "websearch") {
    const query = pickString(item, ["query"]) ?? pickString(asRecord(item.action) ?? {}, ["query"]);
    return compactWindowSummary(query ? `Searched web: ${query}` : "Web search");
  }
  if (type === "reasoning") {
    if (Array.isArray(item.summary)) {
      const firstSummary = item.summary.find((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
      if (firstSummary) return compactWindowSummary(firstSummary);
    }
    return undefined;
  }
  if (type === "plan") {
    const text = pickString(item, ["text"]);
    if (!text) return undefined;
    for (const line of text.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed) return compactWindowSummary(trimmed);
    }
    return undefined;
  }
  if (type === "enteredreviewmode" || type === "exitedreviewmode") {
    return compactWindowSummary(pickString(item, ["review"]));
  }
  if (type === "contextcompaction") {
    return "Compacted context";
  }
  return undefined;
}

function stripShellWrapper(command: string | undefined): string | undefined {
  if (!command) {
    return undefined;
  }

  return normalizeCommandText(command) || undefined;
}

/**
 * Same separator as the live summary (`summarizeLiveActivity`), so a header
 * does not change when the turn is read back. Not a comma: "Edited 2 files,
 * +10, -3" already has commas inside it.
 */
function formatActivitySummary(parts: string[]): string {
  return parts.join(" · ");
}

function formatElapsedMs(elapsedMs: number): string {
  if (elapsedMs < 1_000) {
    return `${elapsedMs}ms`;
  }
  const seconds = elapsedMs / 1_000;
  return seconds >= 10 ? `${seconds.toFixed(0)}s` : `${seconds.toFixed(1)}s`;
}

type TokenUsageBreakdown = {
  cacheWriteInputTokens?: number;
  cachedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
};

type TokenUsageScope = "latest-request" | "total";

type NormalizedTokenUsage = {
  scope: TokenUsageScope;
  tokens: TokenUsageBreakdown;
};

type TokenUsagePricingContext = {
  fastMode?: boolean;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
};

function readTokenUsageBreakdown(
  record: Record<string, unknown>
): TokenUsageBreakdown | undefined {
  const explicitTotal = pickNumber(record, ["totalTokens", "total_tokens"]);
  const inputTokens = pickNumber(record, ["inputTokens", "input_tokens"]);
  const cacheWriteInputTokens = pickNumber(record, [
    "cacheWriteInputTokens",
    "cache_write_input_tokens",
    "cache_write_tokens",
  ]);
  const cachedInputTokens = pickNumber(record, [
    "cachedInputTokens",
    "cached_input_tokens",
  ]);
  const outputTokens = pickNumber(record, ["outputTokens", "output_tokens"]);
  const reasoningOutputTokens = pickNumber(record, [
    "reasoningOutputTokens",
    "reasoning_output_tokens",
  ]);
  const derivedTotal =
    (inputTokens ?? 0) + (outputTokens ?? 0) + (reasoningOutputTokens ?? 0);
  const totalTokens = explicitTotal ?? (derivedTotal > 0 ? derivedTotal : undefined);

  if (
    totalTokens === undefined &&
    inputTokens === undefined &&
    cacheWriteInputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined &&
    reasoningOutputTokens === undefined
  ) {
    return undefined;
  }

  return {
    cacheWriteInputTokens,
    cachedInputTokens,
    inputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function normalizeTokenUsagePayload(
  record: Record<string, unknown>
): NormalizedTokenUsage | undefined {
  const root =
    asRecord(record.tokenUsage) ??
    asRecord(record.token_usage) ??
    asRecord(record.info) ??
    record;
  const latestUsage =
    asRecord(root.last) ??
    asRecord(root.last_token_usage);
  const totalUsage =
    asRecord(root.total) ??
    asRecord(root.total_token_usage);
  const currentUsage = latestUsage ?? totalUsage ?? root;
  const tokens = readTokenUsageBreakdown(currentUsage);
  if (!tokens) {
    return undefined;
  }

  return {
    scope: latestUsage ? "latest-request" : "total",
    tokens,
  };
}

function formatTokenCount(value: number): string {
  return Math.round(value).toLocaleString();
}

function readTokenUsageFastMode(record: Record<string, unknown>): boolean | undefined {
  const value = record.fastMode ?? record.fast_mode;
  return typeof value === "boolean" ? value : undefined;
}

function readTokenUsagePricingContext(
  record: Record<string, unknown>
): TokenUsagePricingContext {
  const payload = asRecord(record.payload);
  const settings =
    asRecord(asRecord(record.collaboration_mode)?.settings) ??
    asRecord(asRecord(payload?.collaboration_mode)?.settings);
  return {
    fastMode:
      readTokenUsageFastMode(record) ??
      readTokenUsageFastMode(payload ?? {}) ??
      readTokenUsageFastMode(settings ?? {}),
    model:
      pickString(record, ["model", "modelId", "model_id"]) ??
      pickString(payload ?? {}, ["model", "modelId", "model_id"]) ??
      pickString(settings ?? {}, ["model", "modelId", "model_id"]),
    reasoningEffort:
      pickString(record, ["reasoningEffort", "reasoning_effort", "effort"]) ??
      pickString(payload ?? {}, [
        "reasoningEffort",
        "reasoning_effort",
        "effort",
      ]) ??
      pickString(settings ?? {}, [
        "reasoningEffort",
        "reasoning_effort",
        "effort",
      ]),
    serviceTier:
      pickString(record, ["serviceTier", "service_tier"]) ??
      pickString(payload ?? {}, ["serviceTier", "service_tier"]) ??
      pickString(settings ?? {}, ["serviceTier", "service_tier"]),
  };
}

function mergeTokenUsagePricingContext(
  primary: TokenUsagePricingContext,
  fallback?: TokenUsagePricingContext
): TokenUsagePricingContext {
  return {
    fastMode: primary.fastMode ?? fallback?.fastMode,
    model: primary.model ?? fallback?.model,
    reasoningEffort: primary.reasoningEffort ?? fallback?.reasoningEffort,
    serviceTier: primary.serviceTier ?? fallback?.serviceTier,
  };
}

function hasTokenUsagePricingContext(context: TokenUsagePricingContext): boolean {
  return Boolean(
    context.model
    || context.reasoningEffort
    || context.serviceTier
    || context.fastMode !== undefined
  );
}

function extractTokenUsagePricingContext(value: unknown): TokenUsagePricingContext | undefined {
  const visit = (node: unknown): TokenUsagePricingContext | undefined => {
    if (Array.isArray(node)) {
      for (const entry of node) {
        const context = visit(entry);
        if (context) {
          return context;
        }
      }
      return undefined;
    }

    const record = asRecord(node);
    if (!record) {
      return undefined;
    }

    const normalizedType = normalizeItemType(pickString(record, ["type"]));
    if (normalizedType === "turncontext") {
      const context = readTokenUsagePricingContext(record);
      if (hasTokenUsagePricingContext(context)) {
        return context;
      }
    }

    for (const key of [
      "events",
      "items",
      "payload",
      "item",
      "data",
      "thread",
      "response",
      "result",
    ]) {
      const context = visit(record[key]);
      if (context) {
        return context;
      }
    }
    return undefined;
  };

  return visit(value);
}

function summarizeTokenUsageActivity(
  record: Record<string, unknown>,
  createdAt?: number,
  turn?: AppServerThreadTurnMetadata,
  pricingContext?: TokenUsagePricingContext,
  threadId?: string
): AppServerThreadActivityEntry | undefined {
  const normalizedType = normalizeItemType(pickString(record, ["type"]));
  if (normalizedType !== "tokencount" && normalizedType !== "tokenusage") {
    return undefined;
  }

  const normalized = normalizeTokenUsagePayload(record);
  if (!normalized) {
    return undefined;
  }

  const { scope, tokens } = normalized;
  const cachedInputTokens = Math.max(0, tokens.cachedInputTokens ?? 0);
  const inputTokens = Math.max(0, tokens.inputTokens ?? 0);
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const cacheWriteInputTokens = Math.min(
    uncachedInputTokens,
    Math.max(0, tokens.cacheWriteInputTokens ?? 0),
  );
  const regularInputTokens = uncachedInputTokens - cacheWriteInputTokens;
  const outputTokens = Math.max(0, tokens.outputTokens ?? 0);
  const reasoningOutputTokens = Math.max(0, tokens.reasoningOutputTokens ?? 0);
  const billedOutputTokens = outputTokens + reasoningOutputTokens;
  const resolvedPricingContext = mergeTokenUsagePricingContext(
    readTokenUsagePricingContext(record),
    pricingContext
  );
  const cost = estimateTokenUsageCost({
    cacheWriteInputTokens,
    cachedInputTokens,
    at: createdAt,
    fastMode: resolvedPricingContext.fastMode,
    inputTokenScope: scope === "latest-request" ? "request" : "aggregate",
    model: resolvedPricingContext.model,
    outputTokens,
    reasoningOutputTokens,
    serviceTier: resolvedPricingContext.serviceTier,
    uncachedInputTokens,
  });
  const idSuffix = typeof createdAt === "number" ? Math.round(createdAt) : "unknown";
  const summaryParts = [
    `${formatTokenCount(uncachedInputTokens)} uncached in`,
    cacheWriteInputTokens > 0
      ? `${formatTokenCount(cacheWriteInputTokens)} cache writes`
      : undefined,
    `${formatTokenCount(cachedInputTokens)} cached`,
    reasoningOutputTokens > 0
      ? `${formatTokenCount(outputTokens)} out (${formatTokenCount(reasoningOutputTokens)} reasoning)`
      : `${formatTokenCount(outputTokens)} out`,
    cost ? `${formatTokenUsageUsd(cost.totalUsd)} ${cost.catalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID ? "assumed OpenRouter price" : "list price"}` : undefined,
  ];
  const summaryPrefix = scope === "latest-request" ? "Latest request usage" : "Usage";
  const totalTokens = Math.max(
    0,
    tokens.totalTokens ?? inputTokens + outputTokens + reasoningOutputTokens,
  );
  const sourceItemId =
    pickString(record, ["id", "itemId", "item_id", "callId", "call_id"]) ??
    `${idSuffix}`;
  const priceUnavailableReason: ThreadUsageLineRecord["priceUnavailableReason"] | undefined =
    cost
      ? undefined
      : resolveTokenUsagePriceUnavailableReason({
          at: createdAt,
          cachedInputTokens,
          fastMode: resolvedPricingContext.fastMode,
          inputTokenScope: scope === "latest-request" ? "request" : "aggregate",
          model: resolvedPricingContext.model,
          serviceTier: resolvedPricingContext.serviceTier,
          uncachedInputTokens,
        });
  const pricingServiceTier = resolveOpenAiPricingServiceTier(
    resolvedPricingContext,
  );
  const usageLine: ThreadUsageLineRecord | undefined = threadId
    ? {
        backend: "codex",
        cacheWriteInputCostMicros: cost?.cacheWriteInputCostMicros ?? 0,
        cacheWriteInputTokens,
        cachedInputCostMicros: cost?.cachedInputCostMicros ?? 0,
        cachedInputTokens,
        ...(typeof turn?.completedAt === "number" ? { completedAt: turn.completedAt } : {}),
        createdAt: createdAt ?? turn?.completedAt ?? Date.now(),
        currency: cost?.currency ?? "USD",
        ...(resolvedPricingContext.fastMode !== undefined
          ? { fastMode: resolvedPricingContext.fastMode }
          : {}),
        inputTokens,
        ...(resolvedPricingContext.model ? { model: resolvedPricingContext.model } : {}),
        outputCostMicros: cost?.outputCostMicros ?? 0,
        outputTokens,
        priceStatus: cost ? "priced" : "unpriced",
        ...(priceUnavailableReason ? { priceUnavailableReason } : {}),
        provider: cost?.provider ?? "openai",
        ...(cost?.catalogId ? { pricingCatalogId: cost.catalogId } : {}),
        ...(cost?.catalogVersion ? { pricingCatalogVersion: cost.catalogVersion } : {}),
        ...(cost?.rateId ? { pricingRateId: cost.rateId } : {}),
        ...(resolvedPricingContext.reasoningEffort
          ? { reasoningEffort: resolvedPricingContext.reasoningEffort }
          : {}),
        reasoningOutputTokens,
        scope: scope === "latest-request" ? "latest-request" : "total",
        ...(resolvedPricingContext.serviceTier
          ? { serviceTier: resolvedPricingContext.serviceTier }
          : pricingServiceTier
            ? { serviceTier: pricingServiceTier }
            : {}),
        settingsConfidence: resolvedPricingContext.model ? "exact" : "unknown",
        settingsSource: "turn-context",
        source: "hydration",
        sourceItemId,
        ...(typeof turn?.startedAt === "number" ? { startedAt: turn.startedAt } : {}),
        status: "finalized",
        threadId,
        totalCostMicros: cost?.totalCostMicros ?? 0,
        totalTokens,
        ...(turn?.id ? { turnId: turn.id } : {}),
        uncachedInputCostMicros: cost?.uncachedInputCostMicros ?? 0,
        uncachedInputTokens,
        usageLineId: [
          "codex",
          threadId,
          turn?.id ?? "no-turn",
          scope,
          sourceItemId,
        ].join(":"),
      }
    : undefined;
  const details: AppServerThreadActivityDetail[] = [
    {
      id: `token-usage-${idSuffix}-input`,
      kind: "read",
      label: `Input: ${formatTokenCount(inputTokens)} tokens (${formatTokenCount(
        uncachedInputTokens
      )} uncached, ${formatTokenCount(cachedInputTokens)} cached)`,
      status: "completed",
    },
    {
      id: `token-usage-${idSuffix}-output`,
      kind: "read",
      label: `Output: ${formatTokenCount(outputTokens)} tokens${
        reasoningOutputTokens > 0
          ? `, including ${formatTokenCount(reasoningOutputTokens)} reasoning`
          : ""
      }`,
      status: "completed",
    },
  ];
  if (cost) {
    details.push(
      {
        id: `token-usage-${idSuffix}-uncached-input-cost`,
        kind: "read",
        label: `Uncached input cost: ${formatTokenCount(
          regularInputTokens
        )} tokens at ${formatTokenUsageUsdPerMillion(
          cost.inputUsdPerMillion
        )}/M${formatTokenUsageStandardRateSuffix(
          cost.standardInputRateMultiplier
        )} = ${formatTokenUsageUsd(cost.uncachedInputUsd)}`,
        status: "completed",
      },
      {
        id: `token-usage-${idSuffix}-cached-input-cost`,
        kind: "read",
        label: `Cached input cost: ${formatTokenCount(
          cachedInputTokens
        )} tokens at ${formatTokenUsageUsdPerMillion(
          cost.cachedInputUsdPerMillion
        )}/M (${formatTokenUsagePriceFactor(
          cost.cachedInputUsdPerMillion,
          cost.inputUsdPerMillion
        )} uncached${formatTokenUsageStandardRateSuffix(
          cost.standardCachedInputRateMultiplier,
          ", "
        )}) = ${formatTokenUsageUsd(cost.cachedInputUsd)}`,
        status: "completed",
      },
      {
        id: `token-usage-${idSuffix}-output-cost`,
        kind: "read",
        label: `Output cost: ${formatTokenCount(billedOutputTokens)} tokens at ${formatTokenUsageUsdPerMillion(
          cost.outputUsdPerMillion
        )}/M${formatTokenUsageStandardRateSuffix(
          cost.standardOutputRateMultiplier
        )} = ${formatTokenUsageUsd(cost.outputUsd)}`,
        status: "completed",
      }
    );
    if (
      cacheWriteInputTokens > 0
      && cost.cacheWriteInputUsdPerMillion !== undefined
    ) {
      details.push({
        id: `token-usage-${idSuffix}-cache-write-input-cost`,
        kind: "read",
        label: `Cache write cost: ${formatTokenCount(
          cacheWriteInputTokens
        )} tokens at ${formatTokenUsageUsdPerMillion(
          cost.cacheWriteInputUsdPerMillion
        )}/M = ${formatTokenUsageUsd(cost.cacheWriteInputUsd)}`,
        status: "completed",
      });
    }
    details.push({
      id: `token-usage-${idSuffix}-cost`,
      kind: "read",
      label: `Cost: ${formatTokenUsageUsd(cost.totalUsd)} list price for ${cost.displayName}`,
      status: "completed",
    });
  } else if (resolvedPricingContext.model) {
    details.push({
      id: `token-usage-${idSuffix}-cost-unavailable`,
      kind: "read",
      label: `Cost unavailable: no local pricing entry for ${formatUnpricedTokenUsageModelName(
        resolvedPricingContext
      )}`,
      status: "completed",
    });
  }

  return {
    type: "activity",
    id: `live-token-usage-${turn?.id ?? idSuffix}`,
    createdAt,
    summary: `${summaryPrefix}: ${summaryParts.filter(Boolean).join(" · ")}`,
    status: "completed",
    details,
    ...(turn ? { turn } : {}),
    ...(usageLine ? { usageLine } : {}),
  };
}

function formatUnpricedTokenUsageModelName(context: TokenUsagePricingContext): string {
  const serviceTier = resolveOpenAiPricingServiceTier(context);
  return [
    context.model,
    serviceTier === "priority" ? "Fast/Priority" : undefined,
    serviceTier === undefined && context.serviceTier
      ? `service tier ${context.serviceTier}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

function readActivityElapsedMs(item: Record<string, unknown>): number | undefined {
  const data = asRecord(item.data);
  const direct =
    pickNumber(item, ["durationMs", "duration_ms", "elapsedMs", "elapsed_ms"]) ??
    pickNumber(data ?? {}, ["durationMs", "duration_ms", "elapsedMs", "elapsed_ms"]);
  if (typeof direct === "number") {
    return direct;
  }

  const startedAt = pickFiniteNumber(item, ["startedAtMs"]) ?? normalizeEpochTimestamp(
    pickNumber(item, ["startedAt", "started_at"])
  );
  const completedAt = pickFiniteNumber(item, ["completedAtMs"]) ?? normalizeEpochTimestamp(
    pickNumber(item, ["completedAt", "completed_at"])
  );
  return typeof startedAt === "number" &&
    typeof completedAt === "number" &&
    completedAt >= startedAt
    ? completedAt - startedAt
    : undefined;
}

function appendElapsedLabel(label: string, elapsedMs: number | undefined): string {
  return typeof elapsedMs === "number" ? `${label} (${formatElapsedMs(elapsedMs)})` : label;
}

function normalizeItemType(value: string | undefined): string | undefined {
  return value?.replace(/[-_\s]/g, "").toLowerCase();
}

function isActivityItemType(itemType: string | undefined): boolean {
  const normalized = normalizeItemType(itemType);
  return (
    normalized === "commandexecution" ||
    normalized === "filechange" ||
    normalized === "functioncall" ||
    normalized === "mcptoolcall" ||
    normalized === "dynamictoolcall" ||
    normalized === "collabagenttoolcall" ||
    normalized === "subagentactivity" ||
    normalized === "websearch" ||
    normalized === "imageview" ||
    normalized === "imagegeneration" ||
    normalized === "sleep"
  );
}

const MAX_COMPACTION_DETAIL_LABEL_CHARS = 4_000;

function readContextCompactionErrorText(record: Record<string, unknown>): string | undefined {
  return (
    pickString(record, ["error"]) ??
    pickString(asRecord(record.error) ?? {}, ["message", "text"])
  );
}

function readContextCompactionDetailText(record: Record<string, unknown>): string | undefined {
  return pickString(record, ["summary", "message", "text"]);
}

function extractContextCompactionItemFromReplayItem(
  item: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (normalizeItemType(pickString(item, ["type"])) === "contextcompaction") {
    return item;
  }

  for (const key of ["payload", "item", "responseItem", "response_item"]) {
    const nestedItem = asRecord(item[key]);
    if (
      !nestedItem ||
      normalizeItemType(pickString(nestedItem, ["type"])) !== "contextcompaction"
    ) {
      continue;
    }

    const id =
      pickString(nestedItem, ["id", "itemId", "item_id"]) ??
      pickString(item, ["id", "itemId", "item_id"]);
    const status =
      pickString(nestedItem, ["status"]) ??
      pickString(item, ["status"]);
    const error =
      readContextCompactionErrorText(nestedItem) ??
      readContextCompactionErrorText(item);
    const detailText =
      readContextCompactionDetailText(nestedItem) ??
      readContextCompactionDetailText(item);
    const createdAt = timestampFromRecord(nestedItem);

    return {
      type: nestedItem.type,
      ...(id ? { id } : {}),
      ...(status ? { status } : {}),
      ...(error ? { error } : {}),
      ...(detailText ? { summary: detailText } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  }

  return undefined;
}

function normalizeContextCompactionStatus(
  value: string | undefined
): AppServerThreadActivityStatus {
  const normalized = value?.trim().replace(/[-_\s]/g, "").toLowerCase();
  if (normalized === "inprogress" || normalized === "running" || normalized === "started") {
    return "in_progress";
  }
  if (normalized === "failed" || normalized === "error") {
    return "failed";
  }
  if (
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "interrupted" ||
    normalized === "aborted"
  ) {
    return "cancelled";
  }
  return "completed";
}

function allocateUniqueEntryId(
  baseId: string,
  usedEntryIds: Set<string>,
  nextIdSuffixByBase: Map<string, number>
): string {
  if (!usedEntryIds.has(baseId)) {
    usedEntryIds.add(baseId);
    return baseId;
  }
  let suffix = nextIdSuffixByBase.get(baseId) ?? 2;
  let candidate = `${baseId}-${suffix}`;
  while (usedEntryIds.has(candidate)) {
    suffix += 1;
    candidate = `${baseId}-${suffix}`;
  }
  nextIdSuffixByBase.set(baseId, suffix + 1);
  usedEntryIds.add(candidate);
  return candidate;
}

function summarizeContextCompactionActivity(
  item: Record<string, unknown>,
  createdAt?: number,
  turn?: AppServerThreadTurnMetadata,
  fallbackIndex = 1,
  usedEntryIds?: Set<string>,
  nextIdSuffixByBase?: Map<string, number>
): AppServerThreadActivityEntry {
  const status = normalizeContextCompactionStatus(pickString(item, ["status"]));
  const summary =
    status === "completed"
      ? "Compacted context"
      : status === "failed"
        ? "Context compaction failed"
        : status === "cancelled"
          ? "Context compaction stopped"
          : "Compacting context";
  const rawId = pickString(item, ["id", "itemId", "item_id"]);
  const baseId = rawId
    ? `context-compaction-${rawId}`
    : `context-compaction-${turn?.id ? `${turn.id}-` : ""}${fallbackIndex}`;
  const id =
    usedEntryIds && nextIdSuffixByBase
      ? allocateUniqueEntryId(baseId, usedEntryIds, nextIdSuffixByBase)
      : baseId;
  const errorText = status === "failed" ? readContextCompactionErrorText(item) : undefined;
  const detailText = readContextCompactionDetailText(item);
  const rawLabel =
    errorText ??
    detailText ??
    (status === "completed"
      ? "Older context was summarized"
      : status === "failed"
        ? "Context compaction failed"
        : status === "cancelled"
          ? "Context compaction stopped"
          : "Summarizing conversation history");
  const label = truncateActivityText(rawLabel, MAX_COMPACTION_DETAIL_LABEL_CHARS);
  const entryCreatedAt = createdAt ?? timestampFromRecord(item);

  return {
    type: "activity",
    id,
    summary,
    ...codexItemTimes(item),
    ...(entryCreatedAt !== undefined ? { createdAt: entryCreatedAt } : {}),
    status,
    ...(status === "failed" ? { tone: "warning" as const } : {}),
    details: [
      {
        id: `${id}:detail`,
        kind: "read",
        label,
        status,
      },
    ],
    ...(turn ? { turn } : {}),
  };
}

function extractActivityItemFromReplayItem(
  item: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (isActivityItemType(pickString(item, ["type"]))) {
    return item;
  }

  for (const key of ["payload", "item", "responseItem", "response_item"]) {
    const nestedItem = asRecord(item[key]);
    if (!nestedItem || !isActivityItemType(pickString(nestedItem, ["type"]))) {
      continue;
    }

    const normalizedNestedItemType = normalizeItemType(pickString(nestedItem, ["type"]));
    return {
      ...nestedItem,
      id:
        normalizedNestedItemType === "functioncall"
          ? pickString(nestedItem, ["call_id", "callId", "id", "itemId", "item_id"]) ??
            pickString(item, ["id", "itemId", "item_id"])
          : pickString(nestedItem, ["id", "itemId", "item_id", "call_id", "callId"]) ??
            pickString(item, ["id", "itemId", "item_id"])
    };
  }

  return undefined;
}

function extractFunctionCallOutputFromReplayItem(
  item: Record<string, unknown>
): { callId: string; output: string } | undefined {
  const candidates = [item];
  for (const key of ["payload", "item", "responseItem", "response_item"]) {
    const nestedItem = asRecord(item[key]);
    if (nestedItem) {
      candidates.push(nestedItem);
    }
  }

  for (const candidate of candidates) {
    if (normalizeItemType(pickString(candidate, ["type"])) !== "functioncalloutput") {
      continue;
    }
    const callId = pickString(candidate, ["call_id", "callId", "id", "itemId", "item_id"]);
    const output =
      pickString(candidate, ["output", "text", "result"]) ??
      pickString(asRecord(candidate.data) ?? {}, ["output", "text", "result"]);
    if (callId && output !== undefined) {
      return { callId, output };
    }
  }

  return undefined;
}

function extractCustomToolOutputImagePartsFromReplayItem(
  item: Record<string, unknown>
): AppServerThreadImagePart[] {
  const candidates = [item];
  for (const key of ["payload", "item", "responseItem", "response_item"]) {
    const nestedItem = asRecord(item[key]);
    if (nestedItem) {
      candidates.push(nestedItem);
    }
  }

  return dedupeImageParts(
    candidates.flatMap((candidate) => {
      if (normalizeItemType(pickString(candidate, ["type"])) !== "customtoolcalloutput") {
        return [];
      }

      return extractCustomToolOutputImageParts(candidate.output);
    }),
  );
}

function extractCustomToolOutputImageParts(value: unknown): AppServerThreadImagePart[] {
  const parsed = parseStructuredValue(value);
  const parts = [
    ...extractStructuredMessageParts(value),
    ...extractImagePartsFromValue(value),
    ...(parsed === value
      ? []
      : [
          ...extractStructuredMessageParts(parsed),
          ...extractImagePartsFromValue(parsed),
        ]),
  ];

  return parts.filter(
    (part): part is AppServerThreadImagePart => part.type === "image",
  );
}

function extractMcpToolResultImagePartsFromReplayItem(
  item: Record<string, unknown>
): AppServerThreadImagePart[] {
  const candidates = [item];
  for (const key of ["payload", "item", "responseItem", "response_item"]) {
    const nestedItem = asRecord(item[key]);
    if (nestedItem) {
      candidates.push(nestedItem);
    }
  }

  return dedupeImageParts(
    candidates.flatMap((candidate) => {
      if (normalizeItemType(pickString(candidate, ["type"])) !== "mcptoolcall") {
        return [];
      }

      const result = asRecord(candidate.result);
      const structuredContent =
        asRecord(result?.structuredContent) ??
        asRecord(result?.structured_content);
      const structuredImageParts = structuredContent
        ? extractStructuredMessageParts(structuredContent).filter(
            (part): part is AppServerThreadImagePart => part.type === "image",
          )
        : [];
      const signedImagePart = structuredContent
        ? buildMcpSignedImagePart(structuredContent)
        : undefined;
      const toolName =
        pickString(candidate, ["tool", "toolName", "tool_name"])
        ?? "Tool";
      const contentImageParts = extractMcpToolResultContentImageParts(candidate, toolName);
      const resourceImageParts = extractMcpResourceImageParts(result?.content);
      return [
        ...structuredImageParts,
        ...contentImageParts,
        ...(signedImagePart ? [signedImagePart] : []),
        ...resourceImageParts,
      ];
    }),
  );
}

function extractMcpToolResultContentImageParts(
  item: Record<string, unknown>,
  toolName: string,
): AppServerThreadImagePart[] {
  return extractSharedMcpToolResultContentImageParts(item, toolName);
}

/**
 * PwrSnap before 1.3 put a signed loopback URL in `structuredContent`. The
 * part is kept so the transcript can say the image is unavailable; nothing
 * requests that URL.
 */
function buildMcpSignedImagePart(
  structuredContent: Record<string, unknown>,
): AppServerThreadImagePart | undefined {
  const signedUrl = pickString(structuredContent, ["signedUrl", "signed_url"]);
  const mimeType = pickString(structuredContent, ["mimeType", "mime_type"]);
  if (
    !signedUrl
    || !mimeType?.toLowerCase().startsWith("image/")
    || !isLegacyPwrSnapMediaUrl(signedUrl)
  ) {
    return undefined;
  }

  const imagePart: AppServerThreadImagePart = { type: "image", url: signedUrl };

  const alt = pickString(structuredContent, ["alt", "altText", "alt_text", "title", "name"]);
  if (alt) {
    imagePart.alt = alt;
  }
  return imagePart;
}

function extractMcpResourceImageParts(content: unknown): AppServerThreadImagePart[] {
  const contentBlocks = Array.isArray(content) ? content : [content];
  return dedupeImageParts(
    contentBlocks.flatMap((contentBlock) => {
      const contentRecord = asRecord(contentBlock);
      const parsedText = parseStructuredValue(
        typeof contentBlock === "string"
          ? contentBlock
          : pickString(contentRecord ?? {}, ["text"]),
      );
      const resourceCandidates = [
        contentRecord,
        asRecord(contentRecord?.resource),
        asRecord(parsedText),
      ];

      return resourceCandidates.flatMap((candidate) => {
        if (!candidate) {
          return [];
        }

        const resources = Array.isArray(candidate.contents)
          ? candidate.contents
          : [candidate];
        return resources.flatMap((resource) => {
          const imagePart = buildMcpResourceImagePart(asRecord(resource) ?? undefined);
          return imagePart ? [imagePart] : [];
        });
      });
    }),
  );
}

function buildMcpResourceImagePart(
  resource: Record<string, unknown> | undefined,
): AppServerThreadImagePart | undefined {
  const mimeType = pickString(resource ?? {}, ["mimeType", "mime_type"])
    ?.trim()
    .toLowerCase();
  const blob = pickString(resource ?? {}, ["blob"]);
  if (
    !mimeType
    || !MCP_RESOURCE_IMAGE_MIME_TYPES.has(mimeType)
    || !blob
    || blob.length > MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS
    || blob.length % 4 === 1
    || !BASE64_IMAGE_BLOB_PATTERN.test(blob)
  ) {
    return undefined;
  }

  return {
    type: "image",
    url: `data:${mimeType};base64,${blob}`,
  };
}

function dedupeImageParts(
  imageParts: AppServerThreadImagePart[]
): AppServerThreadImagePart[] {
  const seenUrls = new Set<string>();
  return imageParts.filter((imagePart) => {
    if (seenUrls.has(imagePart.url)) {
      return false;
    }
    seenUrls.add(imagePart.url);
    return true;
  });
}

function appendImagePartsToMessage<T extends {
  parts?: AppServerThreadMessagePart[];
  text: string;
}>(
  message: T,
  imageParts: AppServerThreadImagePart[],
): T {
  const existingImageUrls = new Set(
    (message.parts ?? [])
      .filter((part): part is AppServerThreadImagePart => part.type === "image")
      .map((part) => part.url),
  );
  const missingImageParts = imageParts.filter((imagePart) => {
    if (existingImageUrls.has(imagePart.url)) {
      return false;
    }
    existingImageUrls.add(imagePart.url);
    return true;
  });
  if (missingImageParts.length === 0) {
    return message;
  }

  return {
    ...message,
    parts: [
      ...(message.parts ?? (message.text ? [{ type: "text", text: message.text }] : [])),
      ...missingImageParts,
    ],
  };
}

function attachCustomToolOutputImagesToTurn(params: {
  createdAt?: number;
  entries: AppServerThreadEntry[];
  imageParts: AppServerThreadImagePart[];
  startIndex: number;
  turn?: AppServerThreadTurnMetadata;
}): void {
  if (params.imageParts.length === 0) {
    return;
  }

  let fallbackAssistantIndex: number | undefined;
  for (let index = params.entries.length - 1; index >= params.startIndex; index -= 1) {
    const entry = params.entries[index];
    if (entry?.type !== "message" || entry.role !== "assistant") {
      continue;
    }
    if (entry.phase === "final") {
      params.entries[index] = appendImagePartsToMessage(entry, params.imageParts);
      return;
    }
    fallbackAssistantIndex ??= index;
  }

  if (fallbackAssistantIndex !== undefined) {
    const entry = params.entries[fallbackAssistantIndex];
    if (entry?.type === "message") {
      params.entries[fallbackAssistantIndex] = appendImagePartsToMessage(entry, params.imageParts);
    }
    return;
  }

  params.entries.push({
    type: "message",
    id: `tool-output-images-${params.turn?.id ?? params.entries.length + 1}`,
    role: "assistant",
    text: "",
    parts: params.imageParts,
    createdAt: params.createdAt,
    ...(params.turn ? { turn: params.turn } : {}),
  });
}

function mergeEntryMetadataIntoReplayMessages(
  messages: AppServerThreadReplay["messages"],
  entries: AppServerThreadEntry[],
): AppServerThreadReplay["messages"] {
  const entriesById = new Map(
    entries.flatMap((entry) =>
      entry.type === "message"
        ? [[entry.id, entry] as const]
        : [],
    ),
  );

  return messages.map((message) => {
    const entry = entriesById.get(message.id);
    if (!entry || entry.role !== message.role) {
      return message;
    }

    const imageParts = entry.parts?.filter(
      (part): part is AppServerThreadImagePart => part.type === "image",
    ) ?? [];
    return appendImagePartsToMessage({ ...message, createdAt: entry.createdAt }, imageParts);
  });
}

function parseToolArguments(item: Record<string, unknown>): Record<string, unknown> | undefined {
  return (
    asRecord(parseStructuredValue(item.arguments)) ??
    asRecord(parseStructuredValue(item.input)) ??
    asRecord(item.arguments) ??
    asRecord(item.input) ??
    undefined
  );
}

function buildMcpToolCommandDetail(params: {
  item: Record<string, unknown>;
  toolName: string;
  elapsedMs: number | undefined;
}): AppServerThreadCommandDetail {
  const identifier = formatToolIdentifier(
    pickString(params.item, ["server", "serverName", "server_name"]),
    params.toolName,
  );
  const args = parseToolArguments(params.item);
  const output = formatMcpToolOutput({
    error: params.item.error,
    result: params.item.result,
  });
  return {
    displayCommand: formatToolInvocation(identifier, args),
    rawCommand: identifier,
    source: "tool",
    ...(output ? { output } : {}),
    ...(typeof params.elapsedMs === "number" ? { durationMs: params.elapsedMs } : {}),
  };
}

/** Undefined when the call has neither arguments nor a result: there is nothing to expand. */
function buildDynamicToolCommandDetail(params: {
  item: Record<string, unknown>;
  toolName: string;
  elapsedMs: number | undefined;
}): AppServerThreadCommandDetail | undefined {
  const identifier = formatToolIdentifier(
    pickString(params.item, ["namespace", "toolNamespace", "tool_namespace"]),
    params.toolName,
  );
  const args = parseToolArguments(params.item);
  const output = formatDynamicToolOutput(
    params.item.contentItems ?? params.item.content_items,
  );
  if (!output && (!args || Object.keys(args).length === 0)) {
    return undefined;
  }
  return {
    displayCommand: formatToolInvocation(identifier, args),
    rawCommand: identifier,
    source: "tool",
    ...(output ? { output } : {}),
    ...(typeof params.elapsedMs === "number" ? { durationMs: params.elapsedMs } : {}),
  };
}

function readActivityOutputText(item: Record<string, unknown>): string | undefined {
  const data = asRecord(item.data);
  return (
    pickString(item, [
      "aggregatedOutput",
      "aggregated_output",
      "functionCallOutput",
      "output",
      "text",
    ]) ??
    pickString(data ?? {}, ["aggregatedOutput", "aggregated_output", "output", "text"])
  );
}

function readActivityExitCode(item: Record<string, unknown>): number | undefined {
  const data = asRecord(item.data);
  return (
    pickNumber(item, ["exitCode", "exit_code"]) ??
    pickNumber(data ?? {}, ["exitCode", "exit_code"])
  );
}

function buildCommandDetail(params: {
  item: Record<string, unknown>;
  command: string | undefined;
  elapsedMs: number | undefined;
}): AppServerThreadCommandDetail | undefined {
  const displayCommand = stripShellWrapper(params.command);
  if (!displayCommand) {
    return undefined;
  }

  const cwd = pickString(params.item, ["cwd", "workingDirectory", "working_directory"]);
  const output = readActivityOutputText(params.item)
    ?? (typeof params.item.aggregatedOutput === "string" ? params.item.aggregatedOutput : undefined);
  const exitCode = readActivityExitCode(params.item);
  return {
    displayCommand,
    ...(params.item.outputDeferred === true ? { outputDeferred: true } : {}),
    ...(params.command ? { rawCommand: params.command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(output ? { output } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    ...(typeof params.elapsedMs === "number" ? { durationMs: params.elapsedMs } : {}),
  };
}

function summarizeActivityItems(
  items: Record<string, unknown>[],
  createdAt?: number,
  turn?: AppServerThreadTurnMetadata,
  threadId?: string,
  resolvingOutput = false,
): AppServerThreadActivityEntry | undefined {
  if (items.length === 0) {
    return undefined;
  }

  const details: AppServerThreadActivityDetail[] = [];
  const detailsByKey = new Map<string, AppServerThreadActivityDetail>();
  const readPaths = new Set<string>();
  let searches = 0;
  let listings = 0;
  let openedPages = 0;
  let commandsRun = 0;
  let changedFiles = 0;
  let changedFileAdditions = 0;
  let changedFileRemovals = 0;
  let toolCalls = 0;
  let browserAuxiliaryToolCalls = 0;
  let spawnedAgents = 0;
  let waitedAgents = 0;
  let failedCollabCalls = 0;
  const lifecycle = new ActivityGroupLifecycle();

  for (const item of items) {
    const times = codexItemTimes(item);
    const hasWebAction = item.type === "webSearch" && Boolean(asRecord(item.action));
    const pushDetail = (detail: AppServerThreadActivityDetail, byInvocation = false): void => {
      Object.assign(detail, times);
      pushActivityDetail(details, detailsByKey, detail, hasWebAction || byInvocation);
    };
    // Path-based worker reports. The renderer's live transcript builds the
    // same row from the same shared builder, so the two merge by id.
    const subAgentActivity = readSubAgentActivity(item);
    if (subAgentActivity) {
      lifecycle.include("completed", times);
      pushDetail(
        buildSubAgentActivityDetail(subAgentActivity),
      );
      continue;
    }

    const itemId =
      pickString(item, ["id", "itemId", "item_id"]) ?? `activity-${details.length + 1}`;
    const itemType = pickString(item, ["type"]);
    const normalizedItemType = normalizeItemType(itemType);
    if (normalizedItemType === "imagegeneration" || normalizedItemType === "sleep") {
      const detail = normalizedItemType === "sleep"
        ? buildCodexSleepDetail(item)
        : buildCodexImageGenerationDetail(item, { toFileUrl: (absolutePath) => pathToFileURL(absolutePath).toString() });
      toolCalls += 1;
      lifecycle.include(detail.status, times);
      pushDetail(detail);
      continue;
    }
    const itemStatus = normalizeActivityStatus(pickString(item, ["status"]))
      ?? (item.type === "webSearch" && times.completedAtMs !== undefined ? "completed"
        : item.type === "webSearch" && times.startedAtMs !== undefined && turn?.status === "in_progress" ? "in_progress"
        : undefined);
    lifecycle.include(itemStatus, times);

    const elapsedMs = readActivityElapsedMs(item);
    if (normalizedItemType === "commandexecution") {
      const rawCommand = pickString(item, ["command"]);
      const unwrappedTokenMiserCommand = rawCommand
        ? unwrapAutomaticTokenMiserCommand(rawCommand)
        : undefined;
      const command = unwrappedTokenMiserCommand ?? rawCommand;
      const actions = unwrappedTokenMiserCommand !== undefined
        ? []
        : Array.isArray(item.commandActions)
          ? item.commandActions
              .map((entry) => asRecord(entry))
              .filter((entry): entry is Record<string, unknown> => entry !== null)
          : [];

      // Distinct invocations may have the same label but different bodies or failures.
      const byInvocation = resolvingOutput || item.outputDeferred === true || itemStatus === "failed";
      if (actions.length === 0) {
        commandsRun += 1;
        pushDetail({
          id: itemId,
          kind: "command",
          label: appendElapsedLabel(formatCommandLabel(command), elapsedMs),
          command: buildCommandDetail({ item, command, elapsedMs }),
          status: itemStatus
        }, byInvocation);
        continue;
      }

      let commandAttached = false;
      for (const [index, action] of actions.entries()) {
        const actionType = pickString(action, ["type"]);
        const actionPath = pickString(action, ["path"]);
        const actionQuery = pickString(action, ["query"]);
        const detail: AppServerThreadActivityDetail = {
          id: `${itemId}-${index + 1}`,
          kind: "read",
          label: "",
          ...(actionPath ? { path: actionPath } : {}),
          status: itemStatus,
        };

        if (actionType === "read" && actionPath) {
          readPaths.add(actionPath);
          detail.label = `Read ${path.basename(actionPath) || actionPath}`;
        } else if (actionType === "search") {
          searches += 1;
          detail.label = formatSearchCommandActionLabel({ path: actionPath, query: actionQuery });
        } else if (actionType === "listFiles") {
          listings += 1;
          detail.label = actionPath ? `Listed ${path.basename(actionPath) || actionPath}` : "Listed files";
        } else {
          commandsRun += 1;
          detail.kind = "command";
          detail.label = pickString(action, ["name"]) ?? formatCommandLabel(command);
        }
        detail.label = appendElapsedLabel(detail.label, elapsedMs);
        // The shell returns one aggregate result for the whole invocation.
        // Ordinary exploration rows retain their label-only presentation.
        if (!commandAttached && (byInvocation || detail.kind === "command")) {
          detail.command = buildCommandDetail({ item, command, elapsedMs });
          commandAttached = true;
        }
        pushDetail(detail, byInvocation);
      }
      continue;
    }

    if (normalizedItemType === "filechange") {
      const changes = Array.isArray(item.changes)
        ? item.changes
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
        : [];

      for (const [index, change] of changes.entries()) {
        const changePath = pickString(change, ["path"]);
        const changeKind = asRecord(change.kind);
        const changeType = normalizeFileChangeKind(
          pickString(changeKind ?? {}, ["type"]) ?? pickString(change, ["kind"])
        );
        const changeText = extractFileChangeText({ change, changeKind, changeType });
        const diffSummary =
          changeText !== undefined
            ? summarizeFileChangeText({ changeType, text: changeText })
            : undefined;
        const diffPayload =
          changeText !== undefined
            ? buildFileChangeDiff({
                changeType,
                text: changeText,
                path: changePath
              })
            : undefined;
        changedFiles += 1;
        changedFileAdditions += diffSummary?.additions ?? 0;
        changedFileRemovals += diffSummary?.removals ?? 0;
        pushDetail({
          id: `${itemId}-${index + 1}`,
          kind: "write",
          label: `${changeType[0]?.toUpperCase() ?? "U"}${changeType.slice(1)} ${
            changePath ? path.basename(changePath) || changePath : "file"
          }`,
          path: changePath,
          status: itemStatus,
          ...(diffPayload !== undefined && diffSummary
            ? {
                fileDiff: {
                  kind: changeType,
                  diff: diffPayload.diff,
                  additions: diffSummary.additions,
                  removals: diffSummary.removals,
                  ...(diffPayload.omittedReason
                    ? { omittedReason: diffPayload.omittedReason }
                    : {}),
                  ...(diffPayload.originalLength !== undefined
                    ? { originalLength: diffPayload.originalLength }
                    : {})
                }
              }
            : {})
        });
      }
      continue;
    }

    if (normalizedItemType === "functioncall") {
      toolCalls += 1;
      const functionName =
        pickString(item, ["name", "toolName", "tool_name", "tool", "text"]) ?? "Used tool";
      const args = parseToolArguments(item);
      const command = args ? pickString(args, ["cmd", "command", "displayCommand"]) : undefined;
      const commandDetail = functionName === "exec_command"
        ? buildCommandDetail({ item, command, elapsedMs })
        : undefined;
      pushDetail({
        id: itemId,
        kind: "command",
        label: appendElapsedLabel(
          functionName === "exec_command" ? formatCommandLabel(command) : functionName,
          elapsedMs
        ),
        ...(commandDetail ? { command: commandDetail } : {}),
        status: itemStatus
      });
      continue;
    }

    if (normalizedItemType === "collabagenttoolcall") {
      const receiverThreadIds = readStringArray(item.receiverThreadIds);
      const tool = pickString(item, ["tool"]) ?? "collabAgent";
      if (tool === "spawnAgent" && itemStatus !== "failed") {
        spawnedAgents += receiverThreadIds.length || 1;
      } else if (tool === "wait") {
        waitedAgents += receiverThreadIds.length;
      }
      if (itemStatus === "failed") {
        failedCollabCalls += 1;
      }

      const agents = collabAgentDetails(item, receiverThreadIds);
      const label = formatCollabAgentToolLabel({ agents, tool, receiverThreadIds, status: itemStatus });
      const commandDetail = buildCollabAgentCommandDetail({
        item,
        label,
        operation: collabAgentOperation(tool),
        receiverThreadIds,
        tool,
      });
      pushDetail({
        id: itemId,
        kind: "command",
        label: appendElapsedLabel(label, elapsedMs),
        command: commandDetail,
        status: itemStatus
      });
      continue;
    }

    if (
      normalizedItemType === "mcptoolcall" ||
      normalizedItemType === "dynamictoolcall" ||
      normalizedItemType === "websearch" ||
      normalizedItemType === "imageview"
    ) {
      const mcpAppResourceUri = codexMcpAppResourceUri(item);
      const browserUse =
        normalizedItemType === "mcptoolcall"
          ? extractCodexBrowserUseDetail(item)
          : undefined;
      const toolName =
        pickString(item, ["tool", "toolName", "tool_name", "name"]) ??
        (normalizedItemType === "imageview" ? `View image: ${pickString(item, ["path"]) ?? "unknown image"}` : undefined);
      const mcpIdentifier =
        normalizedItemType === "mcptoolcall" && toolName
          ? formatToolIdentifier(
              pickString(item, ["server", "serverName", "server_name"]),
              toolName,
            )
          : undefined;
      const args = parseToolArguments(item);
      const query = pickString(item, ["query"]) ?? pickString(args ?? {}, ["query", "q"]);
      const webAction = normalizedItemType === "websearch"
        ? describeWebSearchAction(item.action, query, itemStatus === "in_progress")
        : undefined;
      // A web search explores, as its live row does: it counts as a search,
      // not a tool, so the header reads the same after the turn is read back.
      if (webAction) {
        if (webAction.pageOpen) openedPages += 1;
        else searches += 1;
      } else if (!browserUse) {
        if (isCodexBrowserBatchAuxiliaryTool(mcpIdentifier)) {
          browserAuxiliaryToolCalls += 1;
        } else {
          toolCalls += 1;
        }
      }
      const subject = webAction?.subject ?? query;
      const explicitTitle = pickString(args ?? {}, ["title"]);
      const outputFiles = normalizedItemType === "mcptoolcall" ? codexMcpOutputFiles(item) : undefined;
      const mcpCommandDetail =
        normalizedItemType === "mcptoolcall" && toolName
          ? buildMcpToolCommandDetail({ item, toolName, elapsedMs })
          : undefined;
      const dynamicCommandDetail =
        normalizedItemType === "dynamictoolcall" && toolName
          ? buildDynamicToolCommandDetail({ item, toolName, elapsedMs })
          : undefined;
      const images =
        normalizedItemType === "dynamictoolcall"
          ? extractDynamicToolCallImageParts(item, toolName ?? "Tool")
          : normalizedItemType === "mcptoolcall"
            ? dedupeImageParts([
                ...extractMcpToolResultContentImageParts(item, toolName ?? "Tool"),
                ...pwrSnapResourceLinkImageParts(item.result),
              ])
          : normalizedItemType === "imageview" && typeof item.path === "string" && path.isAbsolute(item.path)
            ? [{ type: "image" as const, url: pathToFileURL(item.path).toString(), sourceUrl: pathToFileURL(item.path).toString(), alt: path.basename(item.path) }]
          : [];
      const label =
        webAction
        ? webAction.label
        : browserUse
          ? formatCodexBrowserUseDetailLabel(browserUse, explicitTitle)
        : (normalizedItemType === "mcptoolcall" || normalizedItemType === "dynamictoolcall")
        && explicitTitle
        ? formatToolActivityTitle(explicitTitle)
        : normalizedItemType === "mcptoolcall" && toolName
          ? `Used MCP ${formatToolIdentifier(
              pickString(item, ["server", "serverName", "server_name"]),
              toolName,
            )}`
          : toolName ?? "Used tool";
      pushDetail({
        id: itemId,
        kind: normalizedItemType === "websearch" ? "read" : "command",
        label: [
          appendElapsedLabel(label, elapsedMs),
          subject ? `: ${subject}` : "",
        ].join(""),
        ...(images.length > 0 ? { images } : {}),
        ...(outputFiles?.length ? { outputFiles } : {}),
        ...(mcpCommandDetail || dynamicCommandDetail
          ? { command: mcpCommandDetail ?? dynamicCommandDetail }
          : {}),
        ...(mcpAppResourceUri ? { mcpAppResourceUri } : {}),
        ...(browserUse ? { browserUse } : {}),
        status: itemStatus
      }, normalizedItemType === "mcptoolcall");
    }
  }

  const summaryParts: string[] = [];
  const exploration = formatExplorationSummary({
    files: readPaths.size,
    searches,
    lists: listings,
    items: openedPages,
  });
  if (exploration) {
    summaryParts.push(exploration);
  }
  if (commandsRun > 0) {
    summaryParts.push(`Ran ${commandsRun} command${commandsRun === 1 ? "" : "s"}`);
  }
  if (changedFiles > 0) {
    summaryParts.push(
      [
        `Edited ${changedFiles} file${changedFiles === 1 ? "" : "s"}`,
        changedFileAdditions > 0 || changedFileRemovals > 0
          ? `+${changedFileAdditions.toLocaleString()}, -${changedFileRemovals.toLocaleString()}`
          : "",
      ].filter(Boolean).join(", ")
    );
  }
  const browserSummary = summarizeCodexBrowserUseDetails(details);
  const effectiveToolCalls = browserSummary
    ? toolCalls
    : toolCalls + browserAuxiliaryToolCalls;
  if (effectiveToolCalls > 0) {
    summaryParts.push(`Used ${effectiveToolCalls} tool${effectiveToolCalls === 1 ? "" : "s"}`);
  }
  if (browserSummary) {
    summaryParts.push(browserSummary);
  }
  if (spawnedAgents > 0) {
    summaryParts.push(`Spawned ${spawnedAgents} agent${spawnedAgents === 1 ? "" : "s"}`);
  }
  if (waitedAgents > 0) {
    summaryParts.push(`Waited on ${waitedAgents} agent${waitedAgents === 1 ? "" : "s"}`);
  }
  summaryParts.push(...subAgentActivitySummaryParts(details));
  if (failedCollabCalls > 0) {
    summaryParts.push(
      `${failedCollabCalls} collaboration tool${failedCollabCalls === 1 ? "" : "s"} failed`
    );
  }

  if (summaryParts.length === 0 && details.length === 0) {
    return undefined;
  }

  const entryId = `activity-${pickString(items[0] ?? {}, ["id", "itemId", "item_id"]) ?? "1"}`;
  const deferred = items.some((item) => item.outputDeferred === true);
  // These canonical items are self-contained. Other groups can include a
  // legacy call and a separate output, so expand them through full turn history.
  const itemIds = items.length <= 100 && items.every((item) =>
    (item.type === "commandExecution" || (deferred && item.type === "mcpToolCall"))
    && typeof item.id === "string" && item.id.length > 0)
    ? items.map((item) => item.id as string) : undefined;
  return {
    type: "activity",
    id: entryId,
    ...(itemIds && !deferred ? { itemIds } : {}),
    ...(deferred && threadId && turn?.id ? { detailsRef: {
      backend: "codex", threadId, turnId: turn.id, entryId,
      // A command can finish after the turn. Its newly available result must
      // displace details cached under the same turn and item IDs.
      revision: createHash("sha256").update(JSON.stringify([turn.completedAt,
        items.map((item) => [item.id, item.status, item.outputDeferred === true]),
      ])).digest("hex"),
      ...(itemIds ? { itemIds } : {}),
    } } : {}),
    summary:
      summaryParts.length > 0
        ? formatActivitySummary(summaryParts)
        : `Recorded ${details.length} activity item${details.length === 1 ? "" : "s"}`,
    createdAt,
    ...lifecycle.summary(),
    details,
    ...(turn ? { turn } : {})
  };
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

function formatCollabAgentToolLabel(params: {
  agents: Array<{ name?: string; threadId: string }>;
  tool: string;
  receiverThreadIds: string[];
  status: AppServerThreadActivityStatus | undefined;
}): string {
  const targetCount = params.receiverThreadIds.length;
  const targetLabel =
    targetCount === 1
      ? subAgentTargetLabel(params.agents[0])
      : targetCount > 1
        ? `${targetCount} agents`
        : "agent";
  const failedPrefix = params.status === "failed" ? "Failed to " : "";

  if (params.tool === "spawnAgent") {
    if (params.status === "failed") {
      return `${failedPrefix}spawn ${targetLabel}`;
    }
    return `${params.status === "in_progress" ? "Spawning" : "Spawned"} ${targetLabel}`;
  }
  if (params.tool === "wait") {
    if (params.status === "failed") {
      return `${failedPrefix}wait on ${targetLabel}`;
    }
    return `${params.status === "in_progress" ? "Waiting on" : "Waited on"} ${targetLabel}`;
  }
  if (params.tool === "sendInput") {
    if (params.status === "failed") {
      return `${failedPrefix}send input to ${targetLabel}`;
    }
    return `${params.status === "in_progress" ? "Sending input to" : "Sent input to"} ${targetLabel}`;
  }
  if (params.tool === "resumeAgent") {
    if (params.status === "failed") {
      return `${failedPrefix}resume ${targetLabel}`;
    }
    return `${params.status === "in_progress" ? "Resuming" : "Resumed"} ${targetLabel}`;
  }
  if (params.tool === "closeAgent") {
    if (params.status === "failed") {
      return `${failedPrefix}close ${targetLabel}`;
    }
    return `${params.status === "in_progress" ? "Closing" : "Closed"} ${targetLabel}`;
  }
  return `${failedPrefix}Used ${params.tool}`;
}

function buildCollabAgentCommandDetail(params: {
  item: Record<string, unknown>;
  label: string;
  operation: NonNullable<AppServerThreadCommandDetail["subAgent"]>["operation"];
  receiverThreadIds: string[];
  tool: string;
}): AppServerThreadCommandDetail {
  const prompt = pickString(params.item, ["prompt"]);
  const model = pickString(params.item, ["model"]);
  const reasoningEffort = pickString(params.item, ["reasoningEffort", "reasoning_effort"]);
  const fastMode = pickBoolean(params.item, ["fastMode", "fast_mode"]);
  const stateSummary = formatCollabAgentStates(asRecord(params.item.agentsStates));
  const output = [
    params.receiverThreadIds.length > 0
      ? `Agents: ${params.receiverThreadIds.join(", ")}`
      : undefined,
    model ? `Model: ${model}` : undefined,
    reasoningEffort ? `Reasoning effort: ${reasoningEffort}` : undefined,
    fastMode !== undefined ? `Fast mode: ${fastMode ? "on" : "off"}` : undefined,
    prompt ? `Prompt: ${truncateActivityText(prompt, 1_000)}` : undefined,
    stateSummary ? `Agent states:\n${stateSummary}` : undefined,
  ].filter((entry): entry is string => Boolean(entry)).join("\n\n");

  const displayCommand =
    params.receiverThreadIds.length > 0
      ? `${params.tool} ${params.receiverThreadIds.map(shortAgentId).join(", ")}`
      : params.tool;
  return {
    displayCommand,
    rawCommand: params.tool,
    ...(output ? { output } : {}),
    subAgent: {
      backend: "codex",
      origin: "codex-native",
      operation: params.operation,
      agents: collabAgentDetails(params.item, params.receiverThreadIds),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
    },
  };
}

function collabAgentOperation(
  tool: string,
): NonNullable<AppServerThreadCommandDetail["subAgent"]>["operation"] {
  switch (tool) {
    case "spawnAgent":
      return "spawn";
    case "wait":
      return "wait";
    case "sendInput":
      return "send_input";
    case "resumeAgent":
      return "resume";
    case "closeAgent":
      return "close";
    default:
      return "unknown";
  }
}

function collabAgentDetails(
  item: Record<string, unknown>,
  receiverThreadIds: string[],
): NonNullable<AppServerThreadCommandDetail["subAgent"]>["agents"] {
  const states = asRecord(item.agentsStates) ?? asRecord(item.agents_states);
  const receiverThreads = Array.isArray(item.receiverThreads)
    ? item.receiverThreads
    : Array.isArray(item.receiver_threads)
      ? item.receiver_threads
      : [];
  return receiverThreadIds.map((threadId) => {
    const state = asRecord(states?.[threadId]);
    const receiver = receiverThreads
      .map(asRecord)
      .find((value) => pickString(value ?? {}, ["threadId", "thread_id", "id"]) === threadId);
    const receiverThread = asRecord(receiver?.thread) ?? receiver;
    const name = readCodexNativeSubAgentName(state, receiverThread);
    const status = pickString(state ?? {}, ["status", "state"]);
    const message = pickString(state ?? {}, ["message", "output", "summary"]);
    return {
      threadId,
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(message ? { message: truncateActivityText(message, 1_000) } : {}),
    };
  });
}

function formatCollabAgentStates(
  states: Record<string, unknown> | null
): string | undefined {
  if (!states) {
    return undefined;
  }
  const lines = Object.entries(states).flatMap(([agentId, value]) => {
    const record = asRecord(value);
    if (!record) {
      return [];
    }
    const status = pickString(record, ["status"]) ?? "unknown";
    const message = pickString(record, ["message"]);
    const header = `${shortAgentId(agentId)}: ${status} (${agentId})`;
    if (!message) {
      return [header];
    }
    return [`${header}\nOutput:\n${indentCollabAgentMessage(message)}`];
  });
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function indentCollabAgentMessage(message: string): string {
  return message
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim()
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

function shortAgentId(agentId: string): string {
  return shortSubAgentThreadId(agentId);
}

function truncateActivityText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 3)}...` : normalized;
}

function extractTokenUsageEntries(
  value: unknown,
  pricingContext?: TokenUsagePricingContext,
  threadId?: string
): AppServerThreadActivityEntry[] {
  const output: AppServerThreadActivityEntry[] = [];

  const visit = (
    node: unknown,
    inheritedCreatedAt?: number,
    inheritedPricingContext?: TokenUsagePricingContext
  ): TokenUsagePricingContext | undefined => {
    if (Array.isArray(node)) {
      let activePricingContext = inheritedPricingContext;
      for (const entry of node) {
        activePricingContext =
          visit(entry, inheritedCreatedAt, activePricingContext) ??
          activePricingContext;
      }
      return activePricingContext;
    }

    const record = asRecord(node);
    if (!record) {
      return inheritedPricingContext;
    }

    const times = codexItemTimes(record);
    const recordCreatedAt = times.startedAtMs ?? times.completedAtMs ?? normalizeEpochTimestamp(
      pickNumber(record, ["createdAt", "created_at", "timestamp", "time"])
    );
    const createdAt = recordCreatedAt ?? inheritedCreatedAt;
    const normalizedType = normalizeItemType(pickString(record, ["type"]));
    const recordPricingContext =
      normalizedType === "turncontext"
        ? mergeTokenUsagePricingContext(
            readTokenUsagePricingContext(record),
            inheritedPricingContext
          )
        : inheritedPricingContext;
    const tokenUsageActivity = summarizeTokenUsageActivity(
      record,
      createdAt,
      undefined,
      recordPricingContext,
      threadId
    );
    if (tokenUsageActivity) {
      output.push(tokenUsageActivity);
    }

    let activePricingContext = recordPricingContext;
    for (const key of [
      "events",
      "items",
      "payload",
      "item",
      "data",
      "thread",
      "response",
      "result",
    ]) {
      activePricingContext =
        visit(record[key], createdAt, activePricingContext) ??
        activePricingContext;
    }
    return activePricingContext;
  };

  visit(value, undefined, pricingContext);
  return output;
}

function sortEntriesByCreatedAt(entries: AppServerThreadEntry[]): AppServerThreadEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftCreatedAt = left.entry.createdAt;
      const rightCreatedAt = right.entry.createdAt;
      if (
        typeof leftCreatedAt === "number" &&
        typeof rightCreatedAt === "number" &&
        leftCreatedAt !== rightCreatedAt
      ) {
        return leftCreatedAt - rightCreatedAt;
      }
      if (typeof leftCreatedAt === "number" && typeof rightCreatedAt !== "number") {
        return -1;
      }
      if (typeof leftCreatedAt !== "number" && typeof rightCreatedAt === "number") {
        return 1;
      }
      return left.index - right.index;
    })
    .map((item) => item.entry);
}

function timestampFromRecord(record: Record<string, unknown>): number | undefined {
  const times = codexItemTimes(record);
  return times.startedAtMs ?? times.completedAtMs ?? normalizeEpochTimestamp(
    pickNumber(record, ["createdAt", "created_at", "timestamp", "time"])
  );
}

function extractThreadEntries(
  value: unknown,
  options: { threadId?: string; resolvingOutput?: boolean } = {},
): AppServerThreadEntry[] {
  const record = asRecord(value);
  const thread = asRecord(record?.thread);
  const threadId = extractThreadIdFromValue(value) ?? options.threadId;
  const turns = Array.isArray(thread?.turns)
    ? thread.turns
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];

  if (turns.length === 0) {
    return sortEntriesByCreatedAt([
      ...extractConversationMessages(value).map(
        (message): AppServerThreadMessageEntry => ({
          type: "message",
          ...message
        }),
      ),
      ...extractTokenUsageEntries(value, undefined, threadId),
    ]);
  }

  const entries: AppServerThreadEntry[] = [];
  const usedEntryIds = new Set<string>();
  const nextIdSuffixByBase = new Map<string, number>();
  const pushEntry = (entry: AppServerThreadEntry): void => {
    usedEntryIds.add(entry.id);
    entries.push(entry);
  };
  const nativeReviewTurnIds = collectNativeReviewTurnIds(turns);

  for (const turn of turns) {
    const turnStartIndex = entries.length;
    const turnMetadata = extractTurnMetadata(turn);
    const completion = turnMetadata && failedTaskCompletion(turn, turnMetadata.id);
    if (turnMetadata && (completion || (turnMetadata.status === "completed" && asRecord(turn.error)))) {
      turnMetadata.status = "failed";
      turnMetadata.completedAt ??= normalizeEpochTimestamp(pickNumber(completion ?? {}, ["completed_at"]));
    }
    const turnPricingContext = extractTokenUsagePricingContext(turn);
    const createdAt = normalizeEpochTimestamp(
      pickNumber(turn, ["startedAt", "createdAt", "timestamp", "time"])
    );
    const rawItems = Array.isArray(turn.items)
      ? turn.items
          .map((entry) => asRecord(entry))
          .filter((entry): entry is Record<string, unknown> => entry !== null)
          .map(presentCodexAgentMessage)
      : [];
    const assistantImageParts = dedupeImageParts(
      rawItems.flatMap((item) => [
        ...extractCustomToolOutputImagePartsFromReplayItem(item),
        ...extractMcpToolResultImagePartsFromReplayItem(item),
      ]),
    );
    const rootTurnId = typeof turnMetadata?.rootTurnId === "string"
      ? turnMetadata.rootTurnId
      : undefined;
    const nativeReviewTurn =
      rawItems.some((item) => normalizeReviewEventItem(item) !== undefined)
      || (rootTurnId !== undefined && nativeReviewTurnIds.has(rootTurnId));
    const assistantReviewTexts = collectAssistantReviewTexts(rawItems);
    const suppressedAssistantTexts = collectReviewSuppressionTexts(rawItems);
    for (const text of assistantReviewTexts) {
      suppressedAssistantTexts.add(normalizeSuppressionText(text));
    }
    const pendingActivityItems: Record<string, unknown>[] = [];
    const pendingActivityById = new Map<string, Record<string, unknown>>();
    let pendingActivityCreatedAt: number | undefined;

    const flushActivityItems = (): void => {
      const activity = summarizeActivityItems(
        pendingActivityItems,
        pendingActivityCreatedAt,
        turnMetadata,
        threadId,
        options.resolvingOutput,
      );
      pendingActivityItems.length = 0;
      pendingActivityById.clear();
      pendingActivityCreatedAt = undefined;
      if (activity) {
        pushEntry(activity);
      }
    };

    for (const [itemIndex, item] of rawItems.entries()) {
      const itemCreatedAt = timestampFromRecord(item);
      const itemType = pickString(item, ["type"]);
      const role = normalizeConversationRole(itemType);
      if (role) {
        const isOpeningPrompt = role === "user" && itemIndex === 0;
        // Only a message that renders ends the activity group. Models that
        // answer each tool call with an empty assistant message would
        // otherwise split their exploration into one activity per call.
        if (shouldSuppressConversationMessage(item, suppressedAssistantTexts, nativeReviewTurn)) {
          continue;
        }
        const content = buildMessageContent(item);
        const citation = role === "assistant" ? codexMemoryCitation(item.memoryCitation) : {};
        if (!content.text && !content.parts?.length && !citation.memoryCitation) {
          continue;
        }
        flushActivityItems();
        const phase = normalizeAgentMessagePhase(pickString(item, ["phase"]));
        // Turn start dates only the opening prompt. Later steers and
        // assistant messages may arrive hours into the same turn. Leave
        // unknown item times absent; the renderer can retain observed times.
        const messageCreatedAt =
          itemCreatedAt ??
          (role === "assistant"
            ? phase === "final" ? turnMetadata?.completedAt : undefined
            : isOpeningPrompt ? createdAt : undefined);
        pushEntry({
          type: "message",
          id:
            pickString(item, ["id", "messageId", "message_id", "itemId", "item_id"]) ??
            `message-${entries.length + 1}`,
          role,
          text: content.text,
          ...codexItemTimes(item),
          ...citation,
          ...(role === "assistant" ? asyncQuestionMetadata(item) : {}),
          ...(content.parts ? { parts: content.parts } : {}),
          createdAt: messageCreatedAt,
          ...(turnMetadata ? { turn: turnMetadata } : {}),
          ...(phase ? { phase } : {})
        });
        continue;
      }

      const hook = buildCodexHookPromptEntry(item, turnMetadata);
      if (hook) {
        flushActivityItems();
        pushEntry(hook);
        continue;
      }

      if (normalizeItemType(pickString(item, ["type"])) === "reasoning") {
        const reasoningEntry = buildCodexReasoningEntry(item, {
          createdAt: itemCreatedAt,
          status: "completed",
          turn: turnMetadata,
        });
        if (reasoningEntry && hasReasoningEntryText(reasoningEntry)) {
          flushActivityItems();
          pushEntry(reasoningEntry);
        }
        continue;
      }

      const planEntry = extractPlanEntryFromItem(item, itemCreatedAt, turnMetadata);
      if (planEntry) {
        flushActivityItems();
        pushEntry({ ...planEntry, ...codexItemTimes(item) });
        continue;
      }

      const reviewEntry = extractReviewEntryFromItem(
        item,
        { itemCreatedAt, turnCreatedAt: createdAt },
        turnMetadata
      );
      if (reviewEntry) {
        flushActivityItems();
        const assistantReviewText =
          reviewEntry.displayText === undefined
            ? assistantReviewTexts.find((text) =>
                shouldUseAssistantReviewText({
                  assistantText: text,
                  reviewText: reviewEntry.review,
                })
              )
            : undefined;
        pushEntry({
          ...reviewEntry,
          ...codexItemTimes(item),
          ...(assistantReviewText ? { review: assistantReviewText } : {}),
        });
        continue;
      }

      const tokenUsageActivity = summarizeTokenUsageActivity(
        item,
        itemCreatedAt ?? turnMetadata?.completedAt ?? createdAt,
        turnMetadata,
        mergeTokenUsagePricingContext(
          readTokenUsagePricingContext(item),
          turnPricingContext
        ),
        threadId
      );
      if (tokenUsageActivity) {
        flushActivityItems();
        pushEntry(tokenUsageActivity);
        continue;
      }

      const compactionItem = extractContextCompactionItemFromReplayItem(item);
      if (compactionItem) {
        flushActivityItems();
        pushEntry(
          summarizeContextCompactionActivity(
            compactionItem,
            itemCreatedAt,
            turnMetadata,
            turnMetadata?.id ? itemIndex + 1 : entries.length + 1,
            usedEntryIds,
            nextIdSuffixByBase
          )
        );
        continue;
      }

      const activityItem = extractActivityItemFromReplayItem(item);
      if (activityItem) {
        if (pendingActivityItems.length === 0) {
          pendingActivityCreatedAt = itemCreatedAt;
        }
        pendingActivityItems.push(activityItem);
        // Match the former reverse search: any supported alias selects the
        // most recent pending item, and a message/plan boundary resets scope.
        for (const key of ["id", "itemId", "item_id", "call_id", "callId"]) {
          const id = pickString(activityItem, [key]);
          if (id) pendingActivityById.set(id, activityItem);
        }
        continue;
      }

      const functionCallOutput = extractFunctionCallOutputFromReplayItem(item);
      if (functionCallOutput) {
        const activityItem = pendingActivityById.get(functionCallOutput.callId);
        if (activityItem) activityItem.functionCallOutput = functionCallOutput.output;
      }
    }

    flushActivityItems();
    attachCustomToolOutputImagesToTurn({
      createdAt: turnMetadata?.completedAt,
      entries,
      imageParts: assistantImageParts,
      startIndex: turnStartIndex,
      turn: turnMetadata,
    });
    // thread/read keeps a failed turn's error, so a turn a content filter
    // ended stays named after a reload. A block Codex recovered from leaves
    // no protocol record, so only the live entry can show it.
    const block = turnMetadata?.status === "failed"
      ? detectProviderResponseBlock(turn.error)
      : undefined;
    const blockEntry = block
      ? buildProviderResponseBlockEntry({
          block,
          turnEnded: true,
          turn: turnMetadata,
          createdAt: turnMetadata?.completedAt ?? createdAt,
        })
      : undefined;
    if (blockEntry) {
      pushEntry(blockEntry);
    }
    if (turnMetadata?.status === "failed") {
      const failure = asRecord(turn.error) ?? asRecord(completion?.error) ?? {};
      const message = pickString(failure, ["message"]);
      const error = threadTurnError(turnMetadata.id, {
        message: message ? parseCodexTurnErrorMessage(message) : "",
        codexErrorInfo: sanitizeCodexErrorInfoForTurnFailure(failure.codexErrorInfo ?? failure.codex_error_info),
        errorCode: failure.code ?? block,
        httpStatusCode: failure.httpStatusCode,
      }, turnMetadata.completedAt);
      pushEntry(turnFailureEntry(error, turnMetadata));
    }
  }

  return reconcileSplitNativeReviewEntries(entries);
}

function isTerminalTurnMetadata(
  turn: AppServerThreadTurnMetadata | undefined,
): boolean {
  return Boolean(
    turn
    && (turn.status === "completed"
      || turn.status === "failed"
      || turn.status === "cancelled"
      || turn.status === "interrupted"
      || typeof turn.completedAt === "number"
      || typeof turn.durationMs === "number"),
  );
}

/**
 * Inline native Codex reviews split work onto a child turn (`rootTurnId`
 * naming the outer review turn) and can emit the child turn before the outer
 * review turn (or leave the child turn marked `in_progress` after the outer
 * turn completes). Align child entries between `enteredReviewMode` and
 * `exitedReviewMode` and settle still-running child metadata from the
 * completed outer review turn in O(N).
 */
function reconcileSplitNativeReviewEntries(
  entries: AppServerThreadEntry[],
): AppServerThreadEntry[] {
  const outerReviews = new Map<string, {
    enteredIndex?: number;
    exitedIndex?: number;
    turn?: AppServerThreadTurnMetadata;
  }>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.type !== "review" || !entry.turn?.id) {
      continue;
    }
    const outerTurnId = entry.turn.id;
    let info = outerReviews.get(outerTurnId);
    if (!info) {
      info = {};
      outerReviews.set(outerTurnId, info);
    }
    const isStart = entry.displayText !== undefined && !entry.output;
    if (isStart) {
      if (info.enteredIndex === undefined) {
        info.enteredIndex = index;
      }
    } else if (info.exitedIndex === undefined) {
      info.exitedIndex = index;
    }
    if (!info.turn || isTerminalTurnMetadata(entry.turn)) {
      info.turn = entry.turn;
    }
  }

  if (outerReviews.size === 0) {
    return entries;
  }

  let settledAny = false;
  const repositionedRoots = new Set<string>();
  const settledEntries = entries.map((entry, index): AppServerThreadEntry => {
    const rootTurnId =
      typeof entry.turn?.rootTurnId === "string"
      && entry.turn.rootTurnId !== entry.turn.id
        ? entry.turn.rootTurnId
        : undefined;
    if (!rootTurnId) {
      return entry;
    }
    const outer = outerReviews.get(rootTurnId);
    if (!outer) {
      return entry;
    }
    if (
      outer.enteredIndex !== undefined
      && (index < outer.enteredIndex
        || (outer.exitedIndex !== undefined && index > outer.exitedIndex))
    ) {
      repositionedRoots.add(rootTurnId);
    }
    if (
      entry.turn
      && outer.turn
      && isTerminalTurnMetadata(outer.turn)
      && !isTerminalTurnMetadata(entry.turn)
    ) {
      settledAny = true;
      return {
        ...entry,
        turn: {
          ...entry.turn,
          ...(outer.turn.status ? { status: outer.turn.status } : {}),
          ...(entry.turn.startedAt === undefined && outer.turn.startedAt !== undefined
            ? { startedAt: outer.turn.startedAt }
            : {}),
          ...(outer.turn.completedAt !== undefined
            ? { completedAt: outer.turn.completedAt }
            : {}),
          ...(outer.turn.durationMs !== undefined
            ? { durationMs: outer.turn.durationMs }
            : {}),
        },
      };
    }
    return entry;
  });

  if (repositionedRoots.size === 0) {
    return settledAny ? settledEntries : entries;
  }

  const movedByRoot = new Map<string, AppServerThreadEntry[]>();
  for (const entry of settledEntries) {
    const rootTurnId =
      typeof entry.turn?.rootTurnId === "string"
      && entry.turn.rootTurnId !== entry.turn.id
        ? entry.turn.rootTurnId
        : undefined;
    if (!rootTurnId || !repositionedRoots.has(rootTurnId)) {
      continue;
    }
    let bucket = movedByRoot.get(rootTurnId);
    if (!bucket) {
      bucket = [];
      movedByRoot.set(rootTurnId, bucket);
    }
    bucket.push(entry);
  }

  const enteredIndexToRoot = new Map<number, string>();
  for (const rootTurnId of repositionedRoots) {
    const enteredIndex = outerReviews.get(rootTurnId)?.enteredIndex;
    if (enteredIndex !== undefined) {
      enteredIndexToRoot.set(enteredIndex, rootTurnId);
    }
  }

  const reordered: AppServerThreadEntry[] = [];
  for (let index = 0; index < settledEntries.length; index += 1) {
    const entry = settledEntries[index]!;
    const rootTurnId =
      typeof entry.turn?.rootTurnId === "string"
      && entry.turn.rootTurnId !== entry.turn.id
        ? entry.turn.rootTurnId
        : undefined;
    if (rootTurnId && repositionedRoots.has(rootTurnId)) {
      continue;
    }
    reordered.push(entry);
    const anchoredRoot = enteredIndexToRoot.get(index);
    if (anchoredRoot) {
      const moved = movedByRoot.get(anchoredRoot);
      if (moved) {
        reordered.push(...moved);
      }
    }
  }

  return reordered;
}

function extractReplayPagination(value: unknown): AppServerThreadReplayPagination {
  const record = asRecord(value);
  const supportsPagination = Boolean(
    record &&
      (pickBoolean(record, ["supportsPagination", "supports_pagination"]) ||
        pickString(record, ["previousCursor", "previous_cursor", "before", "cursor"]))
  );
  const hasPreviousPage = Boolean(
    record &&
      (pickBoolean(record, ["hasPreviousPage", "has_previous_page", "hasMore", "has_more"]) ||
        pickString(record, ["previousCursor", "previous_cursor", "before", "cursor"]))
  );
  const previousCursor = record
    ? pickString(record, ["previousCursor", "previous_cursor", "before", "cursor"])
    : undefined;

  return {
    supportsPagination,
    hasPreviousPage,
    previousCursor
  };
}

export function extractThreadReplayFromReadResult(
  value: unknown,
  options: { threadId?: string; resolvingOutput?: boolean } = {}
): AppServerThreadReplay {
  const record = asRecord(value);
  const thread = asRecord(record?.thread);
  if (thread && Array.isArray(thread.turns)) {
    const turns = reconcileAnswerCopies(thread.turns);
    if (turns !== thread.turns) value = { ...record, thread: { ...thread, turns } };
  }
  const entries = extractThreadEntries(value, options);
  const messages = mergeEntryMetadataIntoReplayMessages(
    extractConversationMessages(value),
    entries,
  );
  const agentName = readCodexNativeSubAgentName(value);
  let lastUserMessage: string | undefined;
  let lastAssistantMessage: string | undefined;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!lastAssistantMessage && message?.role === "assistant") {
      lastAssistantMessage = message.text;
    }
    if (!lastUserMessage && message?.role === "user") {
      lastUserMessage = message.text;
    }
    if (lastUserMessage && lastAssistantMessage) {
      break;
    }
  }

  const threadStatus = thread?.status === "systemError" || asRecord(thread?.status)?.type === "systemError"
    ? "systemError" : readThreadStatus(value);
  return {
    entries,
    messages,
    ...(agentName ? { agentName } : {}),
    lastUserMessage,
    lastAssistantMessage,
    pagination: extractReplayPagination(value),
    ...(threadStatus ? { threadStatus } : {})
  };
}


function extractThreadIdFromValue(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const threadRecord = asRecord(record.thread) ?? asRecord(record.session);
  return (
    pickString(record, ["threadId", "thread_id", "conversationId", "conversation_id"]) ??
    pickString(threadRecord ?? {}, ["id", "threadId", "thread_id", "conversationId"])
  );
}

function extractThreadNameRecordFromValue(
  value: unknown,
): CodexThreadNameRecord | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const threadRecord = asRecord(record.thread) ?? asRecord(record.session);
  const threadId = extractThreadIdFromValue(value);
  if (!threadId || record.ephemeral === true || threadRecord?.ephemeral === true) {
    return undefined;
  }

  const preview =
    pickString(record, ["preview", "snippet", "firstUserMessage", "first_user_message"]) ??
    pickString(threadRecord ?? {}, [
      "preview",
      "snippet",
      "firstUserMessage",
      "first_user_message",
    ]);
  const rawName =
    normalizeExplicitThreadName(
      pickString(record, ["threadName", "thread_name", "name", "title"]) ??
        pickString(threadRecord ?? {}, ["threadName", "thread_name", "name", "title"])
    );
  const cleanPreview = stripAgentMemoryText(preview ?? "");
  const cleanName = stripAgentMemoryText(rawName ?? "");
  const indexName = cleanName || (cleanPreview ? shortenDerivedThreadTitle(cleanPreview) ?? cleanPreview : undefined);
  return {
    id: threadId,
    threadName: indexName?.trim() || "Untitled thread",
  };
}

function extractSkillSummary(value: unknown): AppServerSkillSummary | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const name = pickString(record, ["name", "id", "slug"]);
  if (!name) {
    return undefined;
  }

  // Codex reads SKILL.json's `interface.short_description` and marks the
  // top-level `shortDescription` (from SKILL.md) legacy. Prefer the interface
  // one: it is the one-line summary the skill's author wrote for a picker.
  const skillInterface = asRecord(record.interface);
  const pluginId = pickString(record, ["pluginId", "plugin_id"]);
  return {
    name,
    description: pickString(record, ["description", "summary"]),
    shortDescription:
      (skillInterface
        ? pickString(skillInterface, ["shortDescription", "short_description"])
        : undefined)
      ?? pickString(record, ["shortDescription", "short_description"]),
    path: pickString(record, ["path", "skillPath", "skill_path"]),
    enabled: pickBoolean(record, ["enabled"]),
    scope: pickString(record, ["scope"]),
    ...(pluginId ? { pluginId } : {}),
  };
}

function extractAvailableCommandSummary(
  value: unknown,
): AppServerAvailableCommandSummary | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const name = pickString(record, ["name", "id", "command"]);
  if (!name) {
    return undefined;
  }

  return {
    name,
    description: pickString(record, ["description", "summary"]),
    aliases: pickStringArray(record.aliases),
    scope: "backend",
    source: "provider",
  };
}

function extractSkillCatalog(value: unknown): SkillCatalogEntry[] {
  const record = asRecord(value);
  const data = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(value)
      ? value
      : [];

  return data.flatMap((entry): SkillCatalogEntry[] => {
    const entryRecord = asRecord(entry);
    if (!entryRecord) {
      return [];
    }

    const rawSkills = Array.isArray(entryRecord.skills)
      ? entryRecord.skills
      : Array.isArray(entryRecord.data)
        ? entryRecord.data
        : [];
    const skills = rawSkills.flatMap((skill) => {
      const normalized = extractSkillSummary(skill);
      return normalized ? [normalized] : [];
    });
    const rawCommands = Array.isArray(entryRecord.commands)
      ? entryRecord.commands
      : Array.isArray(entryRecord.availableCommands)
        ? entryRecord.availableCommands
        : [];
    const commands = rawCommands.flatMap((command) => {
      const normalized = extractAvailableCommandSummary(command);
      return normalized ? [normalized] : [];
    });
    const errors = Array.isArray(entryRecord.errors)
      ? entryRecord.errors.flatMap((entry) => {
          const message = pickString(asRecord(entry) ?? {}, ["message"]);
          return message ? [message] : [];
        })
      : [];

    return [
      {
        ...(commands.length > 0 ? { commands } : {}),
        cwd: pickString(entryRecord, ["cwd"]),
        ...(errors.length ? { errors } : {}),
        skills
      }
    ];
  });
}

function pickStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  return strings.length > 0 ? strings : undefined;
}

function pickModelServiceTierIds(
  record: Record<string, unknown>,
): string[] | undefined {
  const value = record.serviceTiers ?? record.service_tiers;
  if (!Array.isArray(value)) {
    return undefined;
  }

  return [
    ...new Set(
      value
        .map((item) =>
          typeof item === "string"
            ? item
            : pickString(asRecord(item) ?? {}, ["id"]),
        )
        .map((tier) => tier?.trim().toLowerCase())
        .filter((tier): tier is string => Boolean(tier)),
    ),
  ];
}

function pickModelAdditionalSpeedTiers(
  record: Record<string, unknown>,
): string[] | undefined {
  const value = record.additionalSpeedTiers ?? record.additional_speed_tiers;
  if (!Array.isArray(value)) {
    return undefined;
  }

  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((tier) => tier.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

function pickModelSupportsFast(
  record: Record<string, unknown>,
): boolean | undefined {
  const serviceTierIds = pickModelServiceTierIds(record);
  const additionalSpeedTiers = pickModelAdditionalSpeedTiers(record);
  // Legacy responses used both structured service tiers and speed-tier
  // aliases. A present empty array is authoritative. When an old app-server
  // omits both fields, leave the capability unknown so the registry can use
  // its model-id fallback.
  if (serviceTierIds !== undefined || additionalSpeedTiers !== undefined) {
    return Boolean(
      serviceTierIds?.includes("priority")
      || additionalSpeedTiers?.includes("fast"),
    );
  }

  return undefined;
}

function pickReasoningEfforts(record: Record<string, unknown>): string[] | undefined {
  const value =
    record.supportedReasoningEfforts ?? record.supported_reasoning_efforts;
  if (!Array.isArray(value)) {
    return undefined;
  }

  const efforts = [
    ...new Set(
      value
        .map((item) =>
          typeof item === "string"
            ? item
            : pickString(asRecord(item) ?? {}, ["reasoningEffort", "reasoning_effort"]),
        )
        .map((effort) => effort?.trim())
        .filter((effort): effort is string => Boolean(effort)),
    ),
  ];
  return efforts;
}

function codexAccessPrograms(value: unknown): Pick<BackendModelOption, "availableAccessPrograms"> {
  const access = asRecord(value);
  if (!Array.isArray(access?.cyber)) return {};
  const cyber = [...new Set(access.cyber.filter(isCyberAccessProgram))];
  const availability = access.daybreakAvailability;
  if (availability !== undefined && availability !== "available" && availability !== "default"
    && availability !== "unavailableForModel" && availability !== "enrollmentRequired") return {};
  return { availableAccessPrograms: { cyber, daybreakAvailability: availability } };
}

function extractModelOptions(value: unknown): BackendModelOption[] {
  const record = asRecord(value);
  const data = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(value)
      ? value
      : [];

  const models = data.flatMap((entry): BackendModelOption[] => {
    const modelRecord = asRecord(entry);
    if (!modelRecord) {
      return [];
    }
    const id = pickString(modelRecord, ["id", "name", "model"]);
    if (!id || isRetiredDaybreakAlias(id) || pickBoolean(modelRecord, ["hidden"]) === true) {
      return [];
    }
    const inputModalities = modelRecord.inputModalities ?? modelRecord.input_modalities;

    return [
      {
        id,
        label: formatCodexModelLabel(
          id,
          pickString(modelRecord, ["displayName", "display_name", "label"]),
        ),
        current: pickBoolean(modelRecord, [
          "current",
          "default",
          "isDefault",
          "is_default",
        ]),
        defaultReasoningEffort: pickString(modelRecord, [
          "defaultReasoningEffort",
          "default_reasoning_effort",
        ]),
        reasoningEfforts: pickReasoningEfforts(modelRecord),
        supportsReasoning: pickBoolean(modelRecord, [
          "supportsReasoning",
          "supports_reasoning",
        ]) ?? (pickReasoningEfforts(modelRecord)?.length === 0 ? false : undefined),
        supportsFast: pickModelSupportsFast(modelRecord),
        ...codexAccessPrograms(modelRecord.availableAccessPrograms),
        serviceTiers: pickModelServiceTierIds(modelRecord)
          ?? pickModelAdditionalSpeedTiers(modelRecord),
        supportsSteering: pickBoolean(modelRecord, [
          "supportsSteering",
          "supports_steering",
        ]),
        ...(Array.isArray(inputModalities) && inputModalities.includes("audio") ? { supportsAudio: true } : {}),
        // Prefer explicit capabilities, including a text-only modality list.
        // Older servers without either retain the known Spark exclusion.
        supportsImage:
          pickBoolean(modelRecord, [
            "supportsImage",
            "supports_image",
            "supportsVision",
            "supports_vision",
          ]) ?? (
            Array.isArray(inputModalities)
              ? inputModalities.includes("image")
              : isSparkModelId(id) ? false : undefined
          ),
      },
    ];
  });

  return sortCodexModels(models);
}

function summarizeRawModelList(value: unknown): Array<Record<string, unknown>> {
  const record = asRecord(value);
  const data = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(value)
      ? value
      : [];

  return data.flatMap((entry) => {
    const modelRecord = asRecord(entry);
    if (!modelRecord) {
      return [];
    }

    return [
      {
        id: pickString(modelRecord, ["id", "name", "model"]) ?? null,
        displayName:
          pickString(modelRecord, ["displayName", "display_name", "label"]) ?? null,
        current:
          pickBoolean(modelRecord, ["current", "default", "isDefault", "is_default"]) ??
          null,
        hidden: pickBoolean(modelRecord, ["hidden"]) ?? null,
        supportsReasoning:
          pickBoolean(modelRecord, ["supportsReasoning", "supports_reasoning"]) ?? null,
        supportedReasoningEfforts: pickReasoningEfforts(modelRecord) ?? null,
        defaultReasoningEffort:
          pickString(modelRecord, [
            "defaultReasoningEffort",
            "default_reasoning_effort",
          ]) ?? null,
        additionalSpeedTiers:
          pickModelAdditionalSpeedTiers(modelRecord) ?? null,
        serviceTiers: pickModelServiceTierIds(modelRecord) ?? null,
        supportsFast: pickModelSupportsFast(modelRecord) ?? null,
      },
    ];
  });
}

function parseInitializeResponse(value: unknown): CodexInitializeResponse {
  const record = asRecord(value);
  if (
    !record
    || typeof record.userAgent !== "string"
    || typeof record.codexHome !== "string"
    || typeof record.platformFamily !== "string"
    || typeof record.platformOs !== "string"
  ) {
    throw new Error(
      "codex app server initialize response does not match the generated protocol",
    );
  }

  return value as CodexInitializeResponse;
}

type ConsumedCodexModel = Pick<
  CodexModel,
  | "additionalSpeedTiers"
  | "defaultReasoningEffort"
  | "displayName"
  | "hidden"
  | "id"
  | "isDefault"
> & {
  // Discovery may advertise modalities added after our generated protocol.
  // Only the capabilities PwrAgent understands are projected below.
  inputModalities: string[];
  availableAccessPrograms?: CodexModel["availableAccessPrograms"];
  serviceTiers: Array<
    Pick<CodexModel["serviceTiers"][number], "id">
  >;
  supportedReasoningEfforts: Array<
    Pick<CodexModel["supportedReasoningEfforts"][number], "reasoningEffort">
  >;
};

type ConsumedCodexModelListResponse = Pick<
  CodexModelListResponse,
  "nextCursor"
> & {
  data: ConsumedCodexModel[];
};

function isConsumedCodexModel(value: unknown): value is ConsumedCodexModel {
  const record = asRecord(value);
  return Boolean(
    record
    && typeof record.id === "string"
    && typeof record.displayName === "string"
    && typeof record.hidden === "boolean"
    && Array.isArray(record.supportedReasoningEfforts)
    && record.supportedReasoningEfforts.every((effort) => {
      const effortRecord = asRecord(effort);
      return Boolean(
        effortRecord
        && typeof effortRecord.reasoningEffort === "string",
      );
    })
    && typeof record.defaultReasoningEffort === "string"
    && Array.isArray(record.inputModalities)
    && record.inputModalities.every(
      (modality) => typeof modality === "string",
    )
    && Array.isArray(record.additionalSpeedTiers)
    && record.additionalSpeedTiers.every((tier) => typeof tier === "string")
    && Array.isArray(record.serviceTiers)
    && record.serviceTiers.every((tier) => {
      const tierRecord = asRecord(tier);
      return Boolean(tierRecord && typeof tierRecord.id === "string");
    })
    && typeof record.isDefault === "boolean",
  );
}

function parseConsumedCodexModelListResponse(
  value: unknown,
  logger: CodexClientLogger,
): ConsumedCodexModelListResponse {
  const record = asRecord(value);
  if (
    !record
    || !Array.isArray(record.data)
    || (
      record.nextCursor !== null
      && typeof record.nextCursor !== "string"
    )
  ) {
    throw new Error(
      "codex app server model/list response does not provide the generated fields PwrAgent consumes",
    );
  }

  const data: ConsumedCodexModel[] = [];
  for (const [index, entry] of record.data.entries()) {
    if (!isConsumedCodexModel(entry)) {
      logger.warn("model/list skipped malformed model", {
        index,
        modelId: pickString(asRecord(entry) ?? {}, ["id"]) ?? null,
      });
      continue;
    }

    const unsupportedModalities = [...new Set(entry.inputModalities.filter(
      (modality) => modality !== "text" && modality !== "image" && modality !== "audio",
    ))];
    if (unsupportedModalities.length > 0) {
      logger.warn("model/list ignored unsupported input modalities", {
        modelId: entry.id,
        inputModalities: unsupportedModalities,
      });
    }
    data.push(entry);
  }

  // Preserve a real empty catalog, but do not cache protocol breakage as one.
  if (record.data.length > 0 && data.length === 0) {
    throw new Error(
      "codex app server model/list response does not provide the generated fields PwrAgent consumes: no usable models",
    );
  }

  return { data, nextCursor: record.nextCursor as string | null };
}

function extractGeneratedModelOptions(
  response: ConsumedCodexModelListResponse,
): BackendModelOption[] {
  const models = response.data.flatMap((model): BackendModelOption[] => {
    if (model.hidden || isRetiredDaybreakAlias(model.id)) {
      return [];
    }

    const serviceTierIds = model.serviceTiers.map((tier) =>
      tier.id.trim().toLowerCase()
    );
    const additionalSpeedTiers = model.additionalSpeedTiers.map((tier) =>
      tier.trim().toLowerCase()
    );
    return [
      {
        id: model.id,
        ...codexAccessPrograms(model.availableAccessPrograms),
        label: formatCodexModelLabel(model.id, model.displayName),
        current: model.isDefault,
        defaultReasoningEffort: model.defaultReasoningEffort,
        reasoningEfforts: model.supportedReasoningEfforts.map(
          (effort) => effort.reasoningEffort,
        ),
        supportsReasoning: model.supportedReasoningEfforts.length > 0,
        serviceTiers: serviceTierIds,
        supportsFast:
          serviceTierIds.includes("priority")
          || additionalSpeedTiers.includes("fast"),
        ...(model.inputModalities.includes("audio") ? { supportsAudio: true } : {}),
        supportsImage: model.inputModalities.includes("image"),
      },
    ];
  });

  return sortCodexModels(models);
}

function summarizeGeneratedModelList(
  response: ConsumedCodexModelListResponse,
): Array<Record<string, unknown>> {
  return response.data.map((model) => ({
    id: model.id,
    displayName: model.displayName,
    current: model.isDefault,
    hidden: model.hidden,
    supportsReasoning: model.supportedReasoningEfforts.length > 0,
    supportedReasoningEfforts: model.supportedReasoningEfforts.map(
      (effort) => effort.reasoningEffort,
    ),
    defaultReasoningEffort: model.defaultReasoningEffort,
    additionalSpeedTiers: model.additionalSpeedTiers,
    serviceTiers: model.serviceTiers.map((tier) => tier.id),
    supportsFast:
      model.serviceTiers.some((tier) => tier.id.trim().toLowerCase() === "priority")
      || model.additionalSpeedTiers.some(
        (tier) => tier.trim().toLowerCase() === "fast",
      ),
    inputModalities: model.inputModalities,
  }));
}

function isSparkModelId(id: string): boolean {
  return id.toLowerCase().includes("spark");
}

function formatCodexModelLabel(id: string, displayName?: string): string {
  const match = /^gpt-([^-]+)(?:-(.+))?$/i.exec(id.trim());
  if (!match) {
    return displayName?.trim() || id;
  }

  const version = match[1];
  const suffix = match[2]
    ?.split("-")
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1).toLowerCase())
    .join("-");

  return suffix ? `GPT-${version}-${suffix}` : `GPT-${version}`;
}

function extractTurnIdFromValue(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const turnRecord = asRecord(record.turn);
  return (
    pickString(record, ["turnId", "turn_id", "runId", "run_id"]) ??
    pickString(turnRecord ?? {}, ["id", "turnId", "turn_id", "runId", "run_id"])
  );
}

function extractThreadRecords(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractThreadRecords(entry));
  }

  const record = asRecord(value);
  if (!record) {
    return [];
  }

  const directId = pickString(record, ["id", "threadId", "thread_id", "conversationId"]);
  if (directId && !Array.isArray(record.items) && !Array.isArray(record.threads)) {
    return [record];
  }

  const output: Record<string, unknown>[] = [];
  for (const key of ["threads", "items", "data", "results"]) {
    const nested = record[key];
    if (Array.isArray(nested)) {
      output.push(...nested.flatMap((entry) => extractThreadRecords(entry)));
    }
  }
  return output;
}

export function isMethodUnavailableError(error: unknown, method?: string): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const normalized = text.toLowerCase();

  if (
    normalized.includes("method not found")
    || normalized.includes("unknown method")
  ) {
    return true;
  }

  if (normalized.includes("is not supported yet")) {
    return !method || normalized.includes(method.toLowerCase());
  }

  if (!normalized.includes("unknown variant")) {
    return false;
  }

  if (!method) {
    return true;
  }

  return normalized.includes(`unknown variant \`${method.toLowerCase()}\``);
}

function isAlreadyInitializedError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.toLowerCase().includes("already initialized");
}

function isUnmaterializedThreadError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const normalized = text.toLowerCase();
  return (
    normalized.includes("unavailable before first user message")
    && (
      normalized.includes("includeturns")
      || normalized.includes("thread/turns/list")
    )
  );
}

function isTransientThreadMetadataReadError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const normalized = text.toLowerCase();
  return (
    normalized.includes("thread-store internal error")
    && normalized.includes("failed to read session metadata")
  );
}

async function requestWithThreadMetadataReadRetry<T>(
  request: () => Promise<T>,
): Promise<T> {
  let retryIndex = 0;
  while (true) {
    try {
      return await request();
    } catch (error) {
      const delayMs = THREAD_METADATA_READ_RETRY_DELAYS_MS[retryIndex];
      if (delayMs === undefined || !isTransientThreadMetadataReadError(error)) {
        throw error;
      }
      retryIndex += 1;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }
}

function isThreadNotFoundError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.toLowerCase().includes("thread not found:");
}

function readCodexThreadSourceKind(
  record: Record<string, unknown>,
  sessionRecord: Record<string, unknown> | null,
): string | undefined {
  const explicit =
    pickString(record, ["threadSource", "thread_source"]) ??
    pickString(sessionRecord ?? {}, ["threadSource", "thread_source"]);
  const source =
    asRecord(record.source) ??
    asRecord(sessionRecord?.source);
  const subAgent = source?.subAgent ?? source?.sub_agent;
  // Native review children report the generic durable `subagent` marker.
  // Their more specific protocol source distinguishes disposable reviews
  // from ordinary workers that must continue to protect their checkout.
  if (subAgent === "review" && (!explicit || explicit === "subagent")) return "subAgentReview";
  if (explicit) {
    return explicit;
  }

  if (typeof subAgent === "string") {
    switch (subAgent) {
      case "review":
        return "subAgentReview";
      case "compact":
        return "subAgentCompact";
      default:
        return "subAgentOther";
    }
  }

  const subAgentRecord = asRecord(subAgent);
  if (!subAgentRecord) {
    return undefined;
  }
  // thread/list can omit the durable guardian_review marker returned by
  // thread/read. Its session source still identifies the approval helper.
  if (subAgentRecord.other === "guardian") {
    return "guardian_review";
  }
  if (asRecord(subAgentRecord.thread_spawn) || asRecord(subAgentRecord.threadSpawn)) {
    return "subAgentThreadSpawn";
  }
  return "subAgentOther";
}

function readCodexNativeSubAgent(
  record: Record<string, unknown>,
  sessionRecord: Record<string, unknown> | null,
  sourceKind: string | undefined,
): AppServerThreadSummary["codexNativeSubAgent"] {
  const source =
    asRecord(record.source) ??
    asRecord(sessionRecord?.source);
  const subAgent =
    asRecord(source?.subAgent) ??
    asRecord(source?.sub_agent);
  const spawn =
    asRecord(subAgent?.thread_spawn) ??
    asRecord(subAgent?.threadSpawn);
  if (sourceKind !== "subAgentThreadSpawn" && !spawn) {
    return undefined;
  }

  const parentThreadId =
    pickString(spawn ?? {}, ["parentThreadId", "parent_thread_id"]) ??
    pickString(record, ["parentThreadId", "parent_thread_id"]) ??
    pickString(sessionRecord ?? {}, ["parentThreadId", "parent_thread_id"]);
  if (!parentThreadId) {
    return undefined;
  }

  const depth = pickNumber(spawn ?? {}, ["depth"]);
  const agentPath =
    pickString(record, ["agentPath", "agent_path"]) ??
    pickString(sessionRecord ?? {}, ["agentPath", "agent_path"]) ??
    pickString(spawn ?? {}, ["agentPath", "agent_path"]);
  const agentNickname =
    pickString(record, ["agentNickname", "agent_nickname"]) ??
    pickString(sessionRecord ?? {}, ["agentNickname", "agent_nickname"]) ??
    pickString(spawn ?? {}, ["agentNickname", "agent_nickname"]);
  const agentRole =
    pickString(record, ["agentRole", "agent_role"]) ??
    pickString(sessionRecord ?? {}, ["agentRole", "agent_role"]) ??
    pickString(spawn ?? {}, ["agentRole", "agent_role"]);

  return {
    parentThreadId,
    ...(depth !== undefined ? { depth } : {}),
    ...(agentPath ? { agentPath } : {}),
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentRole ? { agentRole } : {}),
  };
}

function readCodexInternalSubAgent(
  record: Record<string, unknown>,
  sessionRecord: Record<string, unknown> | null,
  sourceKind: string | undefined,
): AppServerThreadSummary["codexInternalSubAgent"] {
  if (sourceKind !== "guardian_review" && sourceKind !== "subAgentReview") {
    return undefined;
  }
  const source =
    asRecord(record.source) ??
    asRecord(sessionRecord?.source);
  const subAgent =
    asRecord(source?.subAgent) ??
    asRecord(source?.sub_agent);
  const parentThreadId =
    pickString(subAgent ?? {}, ["parentThreadId", "parent_thread_id"]) ??
    pickString(record, ["parentThreadId", "parent_thread_id"]) ??
    pickString(sessionRecord ?? {}, ["parentThreadId", "parent_thread_id"]);
  return {
    kind: sourceKind,
    ...(parentThreadId ? { parentThreadId } : {}),
  };
}

const LIVE_TURN_ACTIVITY_METHODS = new Set([
  "thread/closed",
  "thread/status/changed",
  "turn/cancelled",
  "turn/completed",
  "turn/failed",
]);

// A notification after which a turn that blocked history recovery may be over.
function isLiveTurnActivityMethod(rawMethod: string, normalizedMethod: string): boolean {
  return LIVE_TURN_ACTIVITY_METHODS.has(rawMethod)
    || LIVE_TURN_ACTIVITY_METHODS.has(normalizedMethod);
}

const CODEX_APP_SERVER_SILENT_HANG_MESSAGE =
  "Codex stopped responding after accepting this turn. Send your message again to continue on a fresh app server.";

/** Post-acceptance turn events that prove Codex made real progress on a turn. */
function isCodexTurnProgressNotification(method: string): boolean {
  return method.startsWith("item/")
    || method === "thread/tokenUsage/updated"
    || method === "turn/diff/updated"
    || method === "turn/plan/updated"
    || method === "turn/modelRerouted"
    || method === "turn/verificationRequested"
    || method === "thread/compacted";
}

function isRequestTimeoutError(error: unknown, method: string): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.toLowerCase().includes(`json-rpc timeout: ${method.toLowerCase()}`);
}

function* threadSummariesFromValue(value: unknown, textCache: ThreadListTextCache): Generator<RawCodexThreadSummary> {
  yield* threadSummariesFromRecords(extractThreadRecords(value), textCache);
}

function* threadSummariesFromRecords(items: readonly Record<string, unknown>[], textCache: ThreadListTextCache): Generator<RawCodexThreadSummary> {
  for (const record of items) {
    const threadId =
      pickString(record, ["threadId", "thread_id", "id", "conversationId", "conversation_id"]) ??
      pickString(asRecord(record.thread) ?? {}, ["id", "threadId", "thread_id"]);

    if (!threadId) {
      continue;
    }

    const sessionRecord = asRecord(record.session);
    const codexThreadSourceKind = readCodexThreadSourceKind(record, sessionRecord);
    const codexNativeSubAgent = readCodexNativeSubAgent(
      record,
      sessionRecord,
      codexThreadSourceKind,
    );
    const codexInternalSubAgent = readCodexInternalSubAgent(
      record,
      sessionRecord,
      codexThreadSourceKind,
    );
    const gitInfoRecord =
      asRecord(record.gitInfo) ??
      asRecord(record.git_info) ??
      asRecord(sessionRecord?.gitInfo) ??
      asRecord(sessionRecord?.git_info);
    const projectKey =
      pickString(record, ["projectKey", "project_key", "cwd"]) ??
      pickString(sessionRecord ?? {}, ["cwd", "projectKey", "project_key"]);
    const originator =
      pickString(record, ["originator"]) ??
      pickString(sessionRecord ?? {}, ["originator"]);
    const rolloutPath =
      pickString(record, ["path"]) ??
      pickString(sessionRecord ?? {}, ["path"]);
    const rawExplicitTitle = pickString(record, ["title", "name", "headline"])
      ?? pickString(sessionRecord ?? {}, ["title", "name", "headline"]);
    const rawDerivedTitle =
      pickString(record, ["preview", "snippet", "firstUserMessage", "first_user_message"]) ??
      pickString(sessionRecord ?? {}, [
        "preview",
        "snippet",
        "firstUserMessage",
        "first_user_message",
      ]);
    const rawSummary =
      pickString(record, [
        "summary",
        "preview",
        "snippet",
        "firstUserMessage",
        "first_user_message",
      ]) ??
        pickString(sessionRecord ?? {}, [
          "summary",
          "preview",
          "snippet",
          "firstUserMessage",
          "first_user_message",
        ]);
    const text = textCache.read(threadId, [rawExplicitTitle, rawDerivedTitle, rawSummary], () => {
      const derivedTitle = stripAgentMemoryText(rawDerivedTitle ?? "") || undefined;
      const titleInfo = getThreadTitleInfo(stripAgentMemoryText(rawExplicitTitle ?? "") || undefined, derivedTitle);
      const summary = normalizeThreadSummary(stripAgentMemoryText(rawSummary ?? "") || undefined);
      return {
        ...titleInfo,
        summary: summary === titleInfo.title
          || (titleInfo.titleSource === "derived" && summary === normalizeThreadSummary(derivedTitle))
          ? undefined : summary,
      };
    });
    const threadStatus = readThreadStatus(record);

    yield {
      id: threadId,
      ...text,
      ...(threadStatus ? { threadStatus } : {}),
      isPinned: pickBoolean(record, ["isPinned", "is_pinned"]),
      originator,
      path: rolloutPath,
      projectKey,
      model:
        pickString(record, ["model"]) ??
        pickString(sessionRecord ?? {}, ["model"]),
      serviceTier:
        pickString(record, ["serviceTier", "service_tier"]) ??
        pickString(sessionRecord ?? {}, ["serviceTier", "service_tier"]),
      reasoningEffort:
        pickString(record, ["reasoningEffort", "reasoning_effort"]) ??
        pickString(sessionRecord ?? {}, ["reasoningEffort", "reasoning_effort"]),
      fastMode:
        pickBoolean(record, ["fastMode", "fast_mode"]) ??
        pickBoolean(sessionRecord ?? {}, ["fastMode", "fast_mode"]),
      createdAt: normalizeEpochTimestamp(
        pickNumber(record, ["createdAt", "created_at"]) ??
          pickNumber(sessionRecord ?? {}, ["createdAt", "created_at"])
      ),
      updatedAt: normalizeEpochTimestamp(
        pickNumber(record, ["updatedAt", "updated_at", "lastActivityAt", "createdAt"]) ??
          pickNumber(sessionRecord ?? {}, ["updatedAt", "updated_at", "lastActivityAt"])
      ),
      archivedAt: normalizeEpochTimestamp(
        pickNumber(record, ["archivedAt", "archived_at"]) ??
          pickNumber(sessionRecord ?? {}, ["archivedAt", "archived_at"])
      ),
      gitBranch:
        pickString(gitInfoRecord ?? {}, ["branch"]) ??
        pickString(asRecord(sessionRecord?.gitInfo) ?? {}, ["branch"]) ??
        pickString(asRecord(sessionRecord?.git_info) ?? {}, ["branch"]),
      gitOriginUrl: pickString(gitInfoRecord ?? {}, [
        "originUrl",
        "origin_url",
        "remoteUrl",
        "remote_url",
      ]),
      codexThreadSourceKind,
      codexNativeSubAgent,
      ...(codexInternalSubAgent ? { codexInternalSubAgent } : {}),
    };
  }
}

function sortThreadSummaries(summaries: Iterable<RawCodexThreadSummary>): RawCodexThreadSummary[] {
  return [...new Map([...summaries].map((thread) => [thread.id, thread])).values()].sort(
    (left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
  );
}

function extractThreadsFromValue(value: unknown, textCache: ThreadListTextCache): RawCodexThreadSummary[] {
  return sortThreadSummaries(threadSummariesFromValue(value, textCache));
}

function extractThreadListPage(value: unknown, textCache: ThreadListTextCache): RawCodexThreadListPage {
  const record = asRecord(value);
  return {
    nextCursor: record
      ? pickString(record, ["nextCursor", "next_cursor", "after"])
      : undefined,
    threads: extractThreadsFromValue(value, textCache),
  };
}

export const CODEX_THREAD_DISCOVERY_PAGE_SIZE = 50;

function buildThreadDiscoveryPayloads(
  filter?: string,
  archived?: boolean,
  cursor?: string,
  limit = CODEX_THREAD_DISCOVERY_PAGE_SIZE,
  sourceKinds?: CodexThreadListParams["sourceKinds"],
  ancestorThreadId?: string,
): CodexThreadListParams[] {
  const searchTerm = filter?.trim() || undefined;
  const baseParams: CodexThreadListParams = {
    archived,
    cursor,
    limit,
    sortKey: "updated_at",
    sourceKinds: sourceKinds ?? ["cli", "vscode"],
    useStateDbOnly: true,
    ...(ancestorThreadId ? { ancestorThreadId } : {}),
  };

  // A scoped recovery must never fall back to the global worker collection.
  if (ancestorThreadId) {
    return [{ ...baseParams, searchTerm }];
  }

  return [
    {
      ...baseParams,
      searchTerm,
    },
    {
      ...baseParams,
    },
    cursor ? { cursor } : {}
  ];
}

const CODEX_NATIVE_SUBAGENT_DISCOVERY_LIMIT = 100;

// Worktree safety inventories include every checkout user, including threads
// excluded from navigation and older app-server/exec-created conversations.
const CODEX_WORKTREE_SAFETY_SOURCE_KINDS: NonNullable<CodexThreadListParams["sourceKinds"]> = [
  "cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
  "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
];

function threadTitleSourcePriority(
  titleSource: AppServerThreadTitleSource
): number {
  switch (titleSource) {
    case "explicit":
      return 2;
    case "derived":
      return 1;
    case "fallback":
    default:
      return 0;
  }
}

function mergeThreadSummaries(
  threads: RawCodexThreadSummary[]
): RawCodexThreadSummary[] {
  const merged = new Map<string, RawCodexThreadSummary>();

  for (const thread of threads) {
    const current = merged.get(thread.id);
    if (!current) {
      merged.set(thread.id, thread);
      continue;
    }

    const currentPriority = threadTitleSourcePriority(current.titleSource);
    const nextPriority = threadTitleSourcePriority(thread.titleSource);
    const preferNext =
      nextPriority > currentPriority ||
      (nextPriority === currentPriority &&
        (thread.updatedAt ?? 0) > (current.updatedAt ?? 0));

    merged.set(thread.id, preferNext ? thread : current);
  }

  return [...merged.values()].sort(
    (left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
  );
}

function mergeArchivedThreadMetadata(params: {
  activeThreads: RawCodexThreadSummary[];
  archivedById: ReadonlyMap<string, RawCodexThreadSummary>;
}): RawCodexThreadSummary[] {
  return params.activeThreads
    .map((thread) => {
      const archived = params.archivedById.get(thread.id);
      if (!archived) {
        return thread;
      }

      return mergeThreadSummaries([thread, archived])[0] ?? thread;
    })
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
}

function buildThreadMetadataCacheKey(filter?: string): string {
  return filter?.trim() || "";
}

type EnrichedCodexThread = AppServerThreadSummary & {
  gitOriginUrl?: string;
};

const THREAD_DIRECTORY_ENRICHMENT_CONCURRENCY = 8;
const THREAD_DIRECTORY_ENRICHMENT_MAX_UNREAD = 16;

function normalizeCodexSandboxMode(
  value?: string
): CodexSandboxMode | undefined {
  const normalized = value?.trim();
  if (
    normalized === "read-only" ||
    normalized === "workspace-write" ||
    normalized === "danger-full-access"
  ) {
    return normalized;
  }
  return undefined;
}

function buildCodexSandboxPolicy(
  value?: string
): CodexSandboxPolicy | undefined {
  const mode = normalizeCodexSandboxMode(value);
  if (!mode) {
    return undefined;
  }
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (mode === "read-only") {
    return { type: "readOnly", networkAccess: false };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function normalizeCodexServiceTier(
  value?: string | null
): string | null | undefined {
  if (value === null) {
    return null;
  }
  const normalized = value?.trim();
  if (normalized === "fast" || normalized === "priority") {
    return "priority";
  }
  if (normalized === "flex" || normalized === "ultrafast") {
    return normalized;
  }
  return undefined;
}

function resolveCodexServiceTier(params: {
  fastMode?: boolean;
  serviceTier?: string | null;
}): string | null | undefined {
  if (params.serviceTier === "ultrafast") {
    return "ultrafast";
  }
  if (params.fastMode === true) {
    return "priority";
  }
  if (params.fastMode === false) {
    return params.serviceTier &&
      params.serviceTier !== "fast" &&
      params.serviceTier !== "priority"
      ? params.serviceTier
      : null;
  }
  return params.serviceTier;
}

function normalizeCodexReasoningEffort(
  value?: string
): CodexReasoningEffort | undefined {
  const normalized = value?.trim();
  if (
    normalized === "none" ||
    normalized === "minimal" ||
    normalized === "low" ||
    normalized === "medium" ||
    normalized === "high" ||
    normalized === "xhigh" ||
    normalized === "max" ||
    normalized === "ultra" ||
    normalized === "persistent"
  ) {
    return normalized as CodexReasoningEffort;
  }
  return undefined;
}

function normalizeCodexReasoningSummary(
  value: AppServerReasoningSummary | string | undefined,
): CodexReasoningSummary | undefined {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === "auto"
    || normalized === "concise"
    || normalized === "detailed"
    || normalized === "none"
  ) {
    return normalized;
  }
  return undefined;
}

function applyApprovalReviewer(
  payload: Pick<CodexThreadStartParams, "approvalsReviewer">,
  params: { approvalsReviewer?: ApprovalsReviewer; approvalPolicy?: AppServerApprovalPolicy; sandbox?: string },
  compatibility: CodexProtocolCompatibility,
): void {
  if (params.approvalsReviewer === "auto_review") {
    if (!compatibility.supportsAutoReview) {
      throw new Error("Auto access requires Codex 0.153.0 or later.");
    }
    if ((params.approvalPolicy && params.approvalPolicy !== "on-request")
      || (params.sandbox && params.sandbox !== "workspace-write")) {
      throw new Error("Auto access requires on-request approvals and the workspace-write sandbox.");
    }
  }
  if (params.approvalsReviewer && compatibility.supportsAutoReview) {
    payload.approvalsReviewer = params.approvalsReviewer;
  }
}

function buildThreadStartPayload(params: {
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  environments?: CodexThreadStartParams["environments"];
  baseInstructions?: CodexThreadStartParams["baseInstructions"];
  developerInstructions?: string;
  model?: string;
  approvalPolicy?: AppServerApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: string;
  serviceTier?: string | null;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  ephemeral?: boolean;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  config?: CodexThreadStartParams["config"];
  defaultModeRequestUserInput?: boolean;
  dynamicTools?: CodexDynamicToolSpec[];
  threadSource?: CodexThreadStartParams["threadSource"];
  bundledToolsDirectory?: string;
  buildShellEnvironment?: CodexClientHost["buildShellEnvironment"];
  pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation;
}, compatibility: CodexProtocolCompatibility): CodexThreadStartPayload {
  const base: CodexThreadStartPayload = {
    experimentalRawEvents: false,
    ...(params.cyberAccessProgram && !params.ephemeral ? { daybreakEnabled: isDaybreak(params.cyberAccessProgram) } : {}),
  };
  if (compatibility.includePersistExtendedHistory) {
    base.persistExtendedHistory = false;
  }

  if (params.cwd?.trim()) {
    base.cwd = params.cwd.trim();
  }
  if (params.runtimeWorkspaceRoots !== undefined) {
    base.runtimeWorkspaceRoots = params.runtimeWorkspaceRoots;
  }
  if (params.environments !== undefined) {
    base.environments = params.environments;
  }
  if (params.baseInstructions !== undefined) {
    base.baseInstructions = params.baseInstructions;
  }
  if (params.developerInstructions?.trim()) {
    base.developerInstructions = params.developerInstructions.trim();
  }
  if (params.model?.trim()) {
    base.model = params.model.trim();
  }

  const approvalPolicy = normalizeCompatibleApprovalPolicy(
    params.approvalPolicy,
    compatibility,
  );
  if (approvalPolicy) {
    base.approvalPolicy = approvalPolicy;
  }
  applyApprovalReviewer(base, params, compatibility);

  const sandbox = normalizeCodexSandboxMode(params.sandbox);
  if (sandbox) {
    base.sandbox = sandbox;
  }

  const serviceTier = normalizeCodexServiceTier(resolveCodexServiceTier(params));
  if (serviceTier !== undefined) {
    base.serviceTier = serviceTier;
  }
  if (params.ephemeral !== undefined) {
    base.ephemeral = params.ephemeral;
  }
  if (params.threadSource) {
    base.threadSource = params.threadSource;
  }
  if (params.pwrdrvrTokenMiser) {
    base.pwrdrvrTokenMiser = params.pwrdrvrTokenMiser;
  }
  const config = mergeCodexShellEnvironmentPolicyConfig(
    mergeCodexDefaultModeRequestUserInputConfig(
      params.config,
      params.defaultModeRequestUserInput,
    ),
    params.codexEnvironmentRuntime,
    params.bundledToolsDirectory,
    params.buildShellEnvironment,
  );
  if (config) {
    base.config = config;
  }
  if (params.dynamicTools) {
    base.dynamicTools = serializeCompatibleDynamicTools(
      params.dynamicTools,
      compatibility,
    );
  }
  if (
    params.environments === undefined &&
    params.codexEnvironmentRuntime?.executionTarget === "remote" &&
    params.codexEnvironmentRuntime.environmentId &&
    params.cwd?.trim()
  ) {
    base.environments = [
      {
        environmentId: params.codexEnvironmentRuntime.environmentId,
        cwd: params.cwd.trim(),
      },
    ];
  }

  return base;
}

export function mergeCodexShellEnvironmentPolicyConfig(
  config: CodexThreadStartParams["config"] | undefined,
  runtime: CodexThreadEnvironmentRuntime | undefined,
  bundledToolsDirectory?: string,
  buildShellEnvironment?: CodexClientHost["buildShellEnvironment"],
): CodexThreadStartParams["config"] | undefined {
  const sanitizedConfig = sanitizeCodexShellEnvironmentPolicyConfig(config);
  if (runtime?.executionTarget !== "local" || !runtime.shellEnvironment) {
    return sanitizedConfig;
  }
  const allowedEntries = Object.entries(runtime.shellEnvironment).filter(
    (entry): entry is [string, string] =>
      typeof entry[0] === "string" &&
      entry[0].length > 0 &&
      typeof entry[1] === "string" &&
      !entry[1].includes("\0") &&
      isShellEnvironmentVariableName(entry[0]) &&
      !isBlockedCapturedShellEnvironmentKey(entry[0]),
  );
  if (!allowedEntries.length) {
    return sanitizedConfig;
  }
  const hasHydratedPath = allowedEntries.some(
    ([key, value]) => key.toUpperCase() === "PATH" && value.trim().length > 0,
  );
  const filteredEnvironment = Object.fromEntries(allowedEntries);
  // Only augment PATH via buildShellEnvironment when the hydrated environment
  // actually supplies PATH; otherwise prependBundledToolsToPath would
  // synthesize a bundled-tools-only PATH and shadow standard executables.
  const hydratedEnvironment =
    buildShellEnvironment && hasHydratedPath
      ? buildShellEnvironment(filteredEnvironment, bundledToolsDirectory)
      : filteredEnvironment;
  const setEntries = Object.entries(hydratedEnvironment).filter(
    (entry): entry is [string, string] =>
      typeof entry[0] === "string" &&
      entry[0].length > 0 &&
      typeof entry[1] === "string" &&
      !entry[1].includes("\0") &&
      isShellEnvironmentVariableName(entry[0]) &&
      !isBlockedCapturedShellEnvironmentKey(entry[0]),
  );
  if (!setEntries.length) {
    return sanitizedConfig;
  }
  const baseConfig = isPlainRecord(sanitizedConfig) ? sanitizedConfig : {};
  const nextConfig: Record<string, unknown> = {
    ...baseConfig,
    // Hydrated threads supply an explicit toolchain PATH and env. Disable
    // login-shell profile reloading (macOS path_helper / brew shellenv) and
    // shell snapshots (captured lazy nvm wrapper functions) for this thread so
    // the hydrated environment survives into tool subprocesses.
    allow_login_shell: false,
  };
  if (isPlainRecord(baseConfig.features)) {
    nextConfig.features = {
      ...baseConfig.features,
      shell_snapshot: false,
    };
    delete nextConfig["features.shell_snapshot"];
  } else {
    nextConfig["features.shell_snapshot"] = false;
  }
  for (const [key, value] of setEntries) {
    nextConfig[`shell_environment_policy.set.${key}`] = value;
  }
  return nextConfig as CodexThreadStartParams["config"];
}

function sanitizeCodexShellEnvironmentPolicyConfig(
  config: CodexThreadStartParams["config"] | undefined,
): CodexThreadStartParams["config"] | undefined {
  if (!isPlainRecord(config)) {
    return config;
  }
  const sanitized = { ...config };
  for (const key of Object.keys(sanitized)) {
    const environmentKey = key.startsWith("shell_environment_policy.set.")
      ? key.slice("shell_environment_policy.set.".length)
      : undefined;
    if (environmentKey?.toUpperCase() === "ELECTRON_RENDERER_URL") {
      delete sanitized[key];
    }
  }
  return sanitized as CodexThreadStartParams["config"];
}

function mergeCodexDefaultModeRequestUserInputConfig(
  config: CodexThreadStartParams["config"] | undefined,
  enabled: boolean | undefined,
): CodexThreadStartParams["config"] | undefined {
  if (!enabled) {
    return config;
  }
  const baseConfig = isPlainRecord(config) ? config : {};
  return {
    ...baseConfig,
    [CODEX_DEFAULT_MODE_REQUEST_USER_INPUT_CONFIG_KEY]: true,
  } as CodexThreadStartParams["config"];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isShellEnvironmentVariableName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function buildThreadForkPayload(params: {
  threadId: string;
  lastTurnId?: string;
  beforeTurnId?: string;
  path?: string;
  cwd?: string;
  model?: string;
  modelProvider?: string;
  approvalPolicy?: AppServerApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: string;
  serviceTier?: string;
  fastMode?: boolean;
  deferGoalContinuation?: boolean;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  config?: CodexThreadForkParams["config"];
  bundledToolsDirectory?: string;
  buildShellEnvironment?: CodexClientHost["buildShellEnvironment"];
}, compatibility: CodexProtocolCompatibility): CodexThreadForkPayload {
  const lastTurnId = params.lastTurnId?.trim();
  const beforeTurnId = params.beforeTurnId?.trim();
  if (lastTurnId && beforeTurnId) {
    throw new Error("thread/fork cannot specify both lastTurnId and beforeTurnId.");
  }
  // An App Server that does not know the field would drop it and fork the
  // whole thread, which is not what was asked for.
  if (lastTurnId && !compatibility.supportsThreadForkLastTurn) {
    throw new Error("This Codex version cannot fork from an earlier turn. Update Codex to fork from here.");
  }
  if (beforeTurnId && !compatibility.supportsThreadForkBeforeTurn) {
    throw new Error("This Codex version cannot fork before a turn. Update Codex to fork from here.");
  }

  const base: CodexThreadForkPayload = {
    threadId: params.threadId,
    excludeTurns: true,
    threadSource: "user",
  };
  if (compatibility.includePersistExtendedHistory) {
    base.persistExtendedHistory = false;
  }

  if (lastTurnId) {
    base.lastTurnId = lastTurnId;
  }
  if (beforeTurnId) {
    base.beforeTurnId = beforeTurnId;
  }
  if (params.path?.trim()) {
    base.path = params.path.trim();
  }
  if (params.cwd?.trim()) {
    const cwd = params.cwd.trim();
    base.cwd = cwd;
    base.runtimeWorkspaceRoots = [cwd];
  }
  if (params.model?.trim()) {
    base.model = params.model.trim();
  }
  if (params.modelProvider?.trim()) {
    base.modelProvider = params.modelProvider.trim();
  }
  if (params.deferGoalContinuation === true) {
    base.deferGoalContinuation = true;
  }

  const approvalPolicy = normalizeCompatibleApprovalPolicy(
    params.approvalPolicy,
    compatibility,
  );
  if (approvalPolicy) {
    base.approvalPolicy = approvalPolicy;
  }
  applyApprovalReviewer(base, params, compatibility);

  const sandbox = normalizeCodexSandboxMode(params.sandbox);
  if (sandbox) {
    base.sandbox = sandbox;
  }

  const serviceTier = normalizeCodexServiceTier(resolveCodexServiceTier(params));
  if (serviceTier !== undefined) {
    base.serviceTier = serviceTier;
  }

  const config = mergeCodexShellEnvironmentPolicyConfig(
    params.config,
    params.codexEnvironmentRuntime,
    params.bundledToolsDirectory,
    params.buildShellEnvironment,
  );
  if (config) {
    base.config = config;
  }

  return base;
}

function buildThreadResumePayloads(params: {
  threadId: string;
  cwd?: string;
  model?: string;
  approvalPolicy?: AppServerApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: string;
  serviceTier?: string | null;
  reasoningEffort?: string;
  fastMode?: boolean;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  config?: CodexThreadResumeParams["config"];
  defaultModeRequestUserInput?: boolean;
  bundledToolsDirectory?: string;
  buildShellEnvironment?: CodexClientHost["buildShellEnvironment"];
  dynamicTools?: CodexDynamicToolSpec[];
  pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation | null;
  /**
   * The thread's Agent instructions. Codex keeps them for the life of a
   * loaded session and applies this field only when the resume loads the
   * thread. An empty string clears them on such a load. Left undefined, the
   * client's resolver supplies the thread's current instructions.
   */
  developerInstructions?: string;
}, compatibility: CodexProtocolCompatibility): CodexThreadResumePayload[] {
  const base: CodexThreadResumePayload = {
    threadId: params.threadId,
    // Transcript history is read separately through the paginated APIs.
    excludeTurns: true,
  };
  if (compatibility.includePersistExtendedHistory) {
    base.persistExtendedHistory = false;
  }

  if (params.cwd?.trim()) {
    base.cwd = params.cwd.trim();
  }
  if (params.model?.trim()) {
    base.model = params.model.trim();
  }

  const approvalPolicy = normalizeCompatibleApprovalPolicy(
    params.approvalPolicy,
    compatibility,
  );
  if (approvalPolicy) {
    base.approvalPolicy = approvalPolicy;
  }
  applyApprovalReviewer(base, params, compatibility);

  const sandbox = normalizeCodexSandboxMode(params.sandbox);
  if (sandbox) {
    base.sandbox = sandbox;
  }

  const serviceTier = normalizeCodexServiceTier(resolveCodexServiceTier(params));
  if (serviceTier !== undefined) {
    base.serviceTier = serviceTier;
  }

  const config = mergeCodexShellEnvironmentPolicyConfig(
    mergeCodexDefaultModeRequestUserInputConfig(
      params.config,
      params.defaultModeRequestUserInput,
    ),
    params.codexEnvironmentRuntime,
    params.bundledToolsDirectory,
    params.buildShellEnvironment,
  );
  if (config) {
    base.config = config;
  }
  if (params.dynamicTools) {
    base.dynamicTools = serializeCompatibleDynamicTools(
      params.dynamicTools,
      compatibility,
    );
  }
  if (params.pwrdrvrTokenMiser !== undefined) {
    base.pwrdrvrTokenMiser = params.pwrdrvrTokenMiser;
  }
  if (params.developerInstructions !== undefined) {
    base.developerInstructions = params.developerInstructions.trim();
  }

  return [base];
}

function extractStringProperty(value: unknown, ...keys: string[]): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return undefined;
}

function buildCollaborationModeOverrides(params: {
  collaborationMode?: AppServerCollaborationModeRequest;
  fallbackModel?: string;
  fallbackReasoningEffort?: string;
}): {
  model: string;
  effort: CodexReasoningEffort | null;
  collaborationMode: CodexCollaborationMode;
} | undefined {
  if (!params.collaborationMode) {
    return undefined;
  }

  const settings = params.collaborationMode.settings ?? {};
  const model =
    settings.model?.trim() ||
    params.fallbackModel?.trim() ||
    DEFAULT_CODEX_COLLABORATION_MODEL;
  const reasoningEffort =
    normalizeCodexReasoningEffort(settings.reasoningEffort) ??
    normalizeCodexReasoningEffort(params.fallbackReasoningEffort) ??
    null;
  const developerInstructions =
    typeof settings.developerInstructions === "string"
      ? settings.developerInstructions
      : null;
  return {
    model,
    effort: reasoningEffort,
    collaborationMode: {
      mode: params.collaborationMode.mode,
      settings: {
        model,
        reasoning_effort: reasoningEffort,
        developer_instructions: developerInstructions,
      },
    },
  };
}

function toCodexUserInput(
  input: Exclude<
    AppServerTurnInputItem,
    AppServerFileInputItem | AppServerLocalFileInputItem
  >,
): CodexUserInput {
  if (input.type === "text") {
    return {
      type: "text",
      text: input.text,
      text_elements: [],
    };
  }

  if (input.type === "image") {
    return {
      type: "image",
      url: input.url,
    };
  }

  if (input.type === "skill") {
    return {
      type: "skill",
      name: input.name,
      path: input.path,
    };
  }

  return {
    type: "localImage",
    path: input.path,
  };
}

function audioMimeForTurnInput(input: AppServerFileInputItem | AppServerLocalFileInputItem): string | undefined {
  return codexTurnAudioMime(input.type === "file" ? input.name : input.path, input.mimeType);
}

/** Exported for its round-trip property test. */
export async function prepareCodexUserInput(params: {
  supportsAudio?: boolean;
  input: AppServerTurnInputItem[];
  onInputTextPrepared?: (text: string | undefined) => void;
}): Promise<CodexUserInput[]> {
  const prepared: CodexUserInput[] = [];
  const fileReferences: string[] = [];

  for (const input of params.input) {
    if (params.supportsAudio && (input.type === "file" || input.type === "localFile")) {
      const mimeType = audioMimeForTurnInput(input);
      if (mimeType) {
        prepared.push(input.type === "localFile"
          ? { type: "localAudio", path: input.path }
          : { type: "audio", url: `data:${mimeType};base64,${input.data}` });
        continue;
      }
    }
    if (input.type === "localFile") {
      const name = input.name?.trim() || path.basename(input.path);
      fileReferences.push(
        formatCodexFileReference({ ...input, name }, input.path),
      );
      prepared.push({
        type: "mention",
        name,
        path: input.path,
      });
      continue;
    }

    if (input.type !== "file") {
      prepared.push(toCodexUserInput(input));
      continue;
    }

    const filePath = await persistCodexFileInput(input);
    fileReferences.push(formatCodexFileReference(input, filePath));
    prepared.push({
      type: "mention",
      name: input.name,
      path: filePath,
    });
  }

  const input: CodexUserInput[] = fileReferences.length === 0 ? prepared : [
    {
      type: "text",
      text: [
        CODEX_FILE_REFERENCE_PREAMBLE_HEADER,
        ...fileReferences,
        CODEX_FILE_REFERENCE_PREAMBLE_TRAILER,
      ].join("\n"),
      text_elements: [],
    },
    ...prepared,
  ];
  // Publish the exact prepared text before any user-item notification can arrive.
  // The registry must match the generated file preamble as well as the prompt.
  params.onInputTextPrepared?.(input.flatMap((item) =>
    item.type === "text" && item.text.trim() ? [item.text.trim()] : []
  ).join("\n") || undefined);
  return input;
}

function formatCodexFileReference(
  file: Pick<AppServerFileInputItem, "name" | "mimeType" | "sizeBytes">
    | Pick<
        AppServerLocalFileInputItem,
        | "mimeType"
        | "name"
        | "sizeBytes"
        | "textPreview"
        | "textPreviewTruncated"
      >,
  filePath: string,
): string {
  const metadata = [
    file.mimeType ? `Type: ${file.mimeType}` : undefined,
    typeof file.sizeBytes === "number"
      ? `Size: ${formatByteSize(file.sizeBytes)}`
      : undefined,
  ].filter((value): value is string => Boolean(value));
  const reference = metadata.length > 0
    ? `- ${file.name}: ${filePath} (${metadata.join(" | ")})`
    : `- ${file.name}: ${filePath}`;
  if (!("textPreview" in file) || !file.textPreview) {
    return reference;
  }
  const previewLabel = file.textPreviewTruncated
    ? "Validated text preview (truncated):"
    : "Validated text preview:";
  return [
    reference,
    previewLabel,
    "<pwragent-local-file-preview>",
    file.textPreview,
    "</pwragent-local-file-preview>",
  ].join("\n");
}

function buildTurnStartPayload(params: {
  threadId: string;
  clientUserMessageId?: string;
  additionalContext?: CodexTurnStartParams["additionalContext"];
  parentTurnId?: string;
  rootTurnId?: string;
  input: CodexUserInput[];
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  reasoningSummary?: AppServerReasoningSummary;
  serviceTier?: string | null;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  approvalPolicy?: AppServerApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  sandbox?: string;
  sandboxPolicy?: CodexSandboxPolicy;
  outputSchema?: CodexTurnStartParams["outputSchema"];
  collaborationMode?: AppServerCollaborationModeRequest;
  collaborationFallbackModel?: string;
  collaborationFallbackReasoningEffort?: string;
}, compatibility: CodexProtocolCompatibility): CodexTurnStartPayload {
  // A saved program goes out even when the catalog has no answer for it, so
  // a Codex that would silently drop it must refuse the turn here.
  if (isDaybreak(params.cyberAccessProgram) && !compatibility.supportsCyberAccessProgram) {
    const label = cyberProgramLabel(params.cyberAccessProgram);
    throw new Error(`This Codex version cannot run ${label}. Update Codex, or turn ${label} off in the model picker.`);
  }
  const base: CodexTurnStartPayload = {
    threadId: params.threadId,
    input: params.input,
    ...(params.cyberAccessProgram ? { cyberAccessProgram: params.cyberAccessProgram } : {}),
    ...(params.clientUserMessageId?.trim()
      ? { clientUserMessageId: params.clientUserMessageId.trim() }
      : {}),
    ...(params.additionalContext ? { additionalContext: params.additionalContext } : {}),
  };

  if (compatibility.supportsTurnAncestry && params.parentTurnId) {
    base.parentTurnId = params.parentTurnId;
    if (params.rootTurnId) base.rootTurnId = params.rootTurnId;
  }
  if (params.cwd?.trim()) {
    base.cwd = params.cwd.trim();
  }
  if (params.model?.trim()) {
    base.model = params.model.trim();
  }

  const reasoningEffort = normalizeCodexReasoningEffort(params.reasoningEffort);
  if (reasoningEffort) {
    base.effort = reasoningEffort;
  }
  const reasoningSummary = normalizeCodexReasoningSummary(params.reasoningSummary);
  if (reasoningSummary) {
    base.summary = reasoningSummary;
  }
  const serviceTier = normalizeCodexServiceTier(resolveCodexServiceTier(params));
  if (serviceTier !== undefined) {
    base.serviceTier = serviceTier;
  }
  const approvalPolicy = normalizeCompatibleApprovalPolicy(
    params.approvalPolicy,
    compatibility,
  );
  if (approvalPolicy) {
    base.approvalPolicy = approvalPolicy;
  }
  applyApprovalReviewer(base, params, compatibility);
  const sandboxPolicy = params.sandboxPolicy ?? buildCodexSandboxPolicy(params.sandbox);
  if (sandboxPolicy) {
    base.sandboxPolicy = sandboxPolicy;
  }
  if (params.outputSchema) {
    base.outputSchema = params.outputSchema;
  }
  const collaborationOverrides = buildCollaborationModeOverrides({
    collaborationMode: params.collaborationMode,
    fallbackModel: params.collaborationFallbackModel ?? params.model,
    fallbackReasoningEffort:
      reasoningEffort ?? params.collaborationFallbackReasoningEffort,
  });
  if (collaborationOverrides) {
    base.model = collaborationOverrides.model;
    base.effort = collaborationOverrides.effort;
    base.collaborationMode = collaborationOverrides.collaborationMode;
  }

  return base;
}

type LegacyDetachedReviewParams = Omit<CodexReviewStartParams, "delivery"> & { delivery: "detached" };

function buildReviewStartPayload(params: {
  threadId: string;
  target: AppServerReviewTarget;
  delivery?: AppServerReviewDelivery;
}, userAgent?: string): CodexReviewStartParams | LegacyDetachedReviewParams {
  if (params.delivery === "detached" && requiresInlineCodexReview(userAgent)) {
    throw new Error("This Codex version runs native reviews inline. Start a separate review thread or select PwrAgent Sub Agent.");
  }
  return {
    threadId: params.threadId,
    target: nativeReviewTarget(params.target),
    delivery: params.delivery ?? "inline",
  };
}

function buildThreadSettingsUpdatePayload(params: {
  threadId: string;
  cwd?: string;
  model?: string;
  serviceTier?: string | null;
  reasoningEffort?: string;
  fastMode?: boolean;
}): CodexThreadSettingsUpdateParams | undefined {
  const payload: CodexThreadSettingsUpdateParams = {
    threadId: params.threadId,
  };

  if (params.cwd?.trim()) {
    payload.cwd = params.cwd.trim();
  }

  if (params.model?.trim()) {
    payload.model = params.model.trim();
  }

  const serviceTier = normalizeCodexServiceTier(resolveCodexServiceTier(params));
  if (serviceTier !== undefined) {
    payload.serviceTier = serviceTier;
  }

  const effort = normalizeCodexReasoningEffort(params.reasoningEffort);
  if (effort) {
    payload.effort = effort;
  }

  return payload.cwd !== undefined ||
    payload.model !== undefined ||
    payload.serviceTier !== undefined ||
    payload.effort !== undefined
    ? payload
    : undefined;
}

const CODEX_THREAD_HISTORY_PAGE_SIZE = 100;
const CODEX_THREAD_ITEM_HYDRATION_CONCURRENCY = 8;

function buildThreadReadPayload(params: {
  threadId: string;
}): CodexThreadReadParams {
  return {
    threadId: params.threadId,
    includeTurns: false,
  };
}

function threadReadResultIncludesTurns(value: unknown): boolean {
  const record = asRecord(value);
  const thread = asRecord(record?.thread);
  return Array.isArray(thread?.turns) && thread.turns.length > 0;
}

type ListedCodexThreadItem = CodexThreadItem & { outputDeferred?: true };

async function listCodexThreadItems(params: {
  client: Pick<JsonRpcConnection, "request">;
  threadId: string;
  timeoutMs: number;
  turnId: string;
  itemId?: string;
  deferCommandOutput?: boolean;
  onDeferOutputFallback?: () => void;
}): Promise<ListedCodexThreadItem[]> {
  const items: ListedCodexThreadItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let method: "thread/items/list" | "thread/turns/items/list" = "thread/items/list";
  let deferCommandOutput = params.deferCommandOutput;

  while (true) {
    const payload = {
      threadId: params.threadId,
      turnId: params.turnId,
      ...(cursor ? { cursor } : {}),
      limit: CODEX_THREAD_HISTORY_PAGE_SIZE,
      sortDirection: "asc",
      ...(deferCommandOutput ? { deferOutput: { commandExecution: true } } : {}),
    } satisfies CodexThreadItemsListParams;
    let page: CodexThreadItemsListResponse;
    try {
      page = await requestWithThreadMetadataReadRetry(async () =>
        await params.client.request(method, payload, params.timeoutMs),
      ) as CodexThreadItemsListResponse;
    } catch (error) {
      if (method === "thread/items/list" && isMethodUnavailableError(error, method)) {
        method = "thread/turns/items/list";
      } else if (!deferCommandOutput || !/unknown field.*deferOutput|deferOutput.*not supported/i.test(String(error))) {
        throw error;
      }
      // Retry this cursor and continue the walk with the supported shape.
      if (deferCommandOutput) {
        deferCommandOutput = false;
        params.onDeferOutputFallback?.();
      }
      continue;
    }
    // Newer servers wrap thread-wide item pages in { turnId, item }, while
    // the legacy turn-items endpoint (and older servers) return items directly.
    // Unwrap at this protocol boundary so message boundaries still split tool
    // activity groups exactly as they do in thread/turns/list's full view.
    for (const value of page.data) {
      const record = asRecord(value);
      const item = typeof record?.type === "string" ? record : asRecord(record?.item);
      if (!item || typeof item.type !== "string") throw new Error("Invalid Codex thread item page.");
      if (params.itemId !== undefined && typeof record?.type !== "string" && record?.turnId !== params.turnId) {
        throw new Error("Codex returned an app item outside the requested turn.");
      }
      if (record?.turnId !== undefined && record.turnId !== params.turnId) throw new Error("Invalid Codex item turn.");
      if (params.itemId !== undefined && item.id !== params.itemId) continue;
      const hydrated = item === record ? item : { ...item, ...codexItemTimes(item, record ?? undefined) };
      if (record?.outputDeferred === true) {
        if (!deferCommandOutput || record.turnId !== params.turnId || item.type !== "commandExecution"
          || item.status !== "completed" || (typeof item.exitCode === "number" && item.exitCode !== 0)
          || typeof item.id !== "string" || !item.id) {
          throw new Error("Codex returned an unresolved item output.");
        }
        items.push({ ...(hydrated as CodexThreadItem), outputDeferred: true });
      } else {
        items.push(hydrated as CodexThreadItem);
      }
    }
    const nextCursor = page.nextCursor ?? undefined;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor)) throw new Error("Codex repeated a thread item cursor before the turn was complete.");
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return items;
}

async function hydrateCodexThreadHistory(params: {
  deferCommandOutput?: boolean;
  before?: string;
  client: Pick<JsonRpcConnection, "request">;
  limit?: number;
  readResult: unknown;
  threadId: string;
  timeoutMs: number;
}): Promise<unknown> {
  const turns: CodexTurn[] = [];
  const seenCursors = new Set<string>();
  const requestedLimit = params.limit === undefined
    ? undefined
    : Math.max(0, Math.floor(params.limit));
  let cursor = params.before;
  let nextCursor: string | undefined;

  while (requestedLimit === undefined || turns.length < requestedLimit) {
    const remaining = requestedLimit === undefined
      ? CODEX_THREAD_HISTORY_PAGE_SIZE
      : requestedLimit - turns.length;
    if (remaining <= 0) {
      break;
    }
    const payload = {
      threadId: params.threadId,
      ...(cursor ? { cursor } : {}),
      limit: Math.min(CODEX_THREAD_HISTORY_PAGE_SIZE, remaining),
      sortDirection: "desc",
      itemsView: "full",
    } satisfies CodexThreadTurnsListParams;
    const readPage = async (request: CodexThreadTurnsListParams) => await requestWithThreadMetadataReadRetry(async () => {
      return await requestWithFallbacks({
        client: params.client,
        methods: ["thread/turns/list"],
        payloads: [request],
        timeoutMs: params.timeoutMs,
      });
    }) as CodexThreadTurnsListResponse;
    // Discover a single visible turn without pulling its outputs across stdio.
    // Multi-turn pages continue to use one bulk read rather than one RPC per turn.
    const probe = params.deferCommandOutput && !cursor && requestedLimit !== undefined
      ? await readPage({ ...payload, itemsView: "notLoaded", limit: Math.min(2, payload.limit) })
      : undefined;
    const page = probe && (probe.data.length === 0 || (probe.data.length === 1 && probe.data[0].status === "completed"))
      && (!probe.nextCursor || requestedLimit === 1)
      ? probe : await readPage(payload);
    turns.push(...page.data);
    nextCursor = page.nextCursor ?? undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const hydratedTurns: Array<CodexTurn | undefined> = [];
  for await (const hydrated of new IterableMapper(
    turns.map((turn, index) => ({ index, turn })),
    async ({ index, turn }) => {
      if (turn.itemsView === "full") {
        return { index, turn };
      }
      return {
        index,
        turn: {
          ...turn,
          items: await listCodexThreadItems({
            client: params.client,
            threadId: params.threadId,
            timeoutMs: params.timeoutMs,
            turnId: turn.id,
            deferCommandOutput: params.deferCommandOutput && turns.length === 1 && turn.status === "completed",
          }),
          itemsView: "full" as const,
        },
      };
    },
    {
      concurrency: CODEX_THREAD_ITEM_HYDRATION_CONCURRENCY,
      maxUnread: CODEX_THREAD_ITEM_HYDRATION_CONCURRENCY,
    },
  )) {
    hydratedTurns[hydrated.index] = hydrated.turn;
  }
  const record = asRecord(params.readResult) ?? {};
  const thread = asRecord(record.thread) ?? {};
  return {
    ...record,
    thread: {
      ...thread,
      turns: hydratedTurns
        .filter((turn): turn is CodexTurn => Boolean(turn))
        .reverse(),
    },
    supportsPagination: true,
    hasPreviousPage: Boolean(nextCursor),
    ...(nextCursor ? { previousCursor: nextCursor } : {}),
  };
}

async function requestWithFallbacks(params: {
  listingDiagnostics?: CodexListingDiagnostics;
  client: Pick<JsonRpcConnection, "request">;
  diagnostics?: JsonRpcObserverDiagnostics;
  methods: Array<CodexClientRequestMethod | (string & {})>;
  payloads: unknown[];
  timeoutMs: number;
  deadlineAt?: number;
  listingPage?: number;
  checkpoint?: (payload?: unknown) => void;
  onFallback?: (payload: unknown) => void;
}): Promise<unknown> {
  let lastError: unknown;
  let attempt = 0;

  for (const method of params.methods) {
    for (const payload of params.payloads) {
      params.checkpoint?.(payload);
      const timeoutMs = params.deadlineAt === undefined
        ? params.timeoutMs
        : Math.min(params.timeoutMs, params.deadlineAt - Date.now());
      if (timeoutMs <= 0) throw new Error("Thread search deadline expired.");
      try {
        attempt += 1;
        const request = () => params.client.request(method, payload, timeoutMs, params.diagnostics);
        const result = await (method === "thread/list"
          ? params.listingDiagnostics?.trace("provider-rpc", { caller: params.diagnostics?.callerReason, page: params.listingPage, attempt,
            ...(attempt > 1 ? { reason: "provider-fallback" } : {}) }, request) ?? request()
          : request());
        if (attempt > 1) params.onFallback?.(payload);
        return result;
      } catch (error) {
        lastError = error;
        if (!isMethodUnavailableError(error, method)) {
          continue;
        }
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

type ThreadPageWalk<T> = { threads: T[]; cursorExhausted: boolean };
type RawThreadInventory = ThreadPageWalk<RawCodexThreadSummary> & {
  exactCursorExhaustion: boolean;
  completeArchiveMetadata: boolean;
};

type PinnedArchiveDisplayReaders = Map<"all" | "codex", { ids: ReadonlySet<string>; fallback: () => void }>;

function matchesArchiveMetadataScope(payload: unknown, filter?: string): boolean {
  const params = asRecord(payload);
  return params?.archived === true && params.searchTerm === (filter?.trim() || undefined);
}

async function requestThreadListPages(params: {
  listingDiagnostics: CodexListingDiagnostics;
  logger: CodexClientLogger;
  textCache: ThreadListTextCache;
  archived?: boolean;
  client: Pick<JsonRpcConnection, "request">;
  diagnostics?: JsonRpcObserverDiagnostics;
  filter?: string;
  limit?: number;
  maxPages?: number;
  requireComplete?: boolean;
  requestTimeoutMs: number;
  deadlineAt?: number;
  sourceKinds?: CodexThreadListParams["sourceKinds"];
  ancestorThreadId?: string;
  checkpoint?: (payload?: unknown) => void;
}): Promise<RawThreadInventory> {
  const pages: RawCodexThreadSummary[] = [];
  const seenCursors = new Set<string>();
  const startedAt = Date.now();
  let maxPageThreads = 0;
  let maxPreviewBytes = 0;
  let pageCount = 0;
  let previewBytes = 0;
  let rawThreadCount = 0;
  let terminalReason: "max-pages" | "no-next-cursor" | "repeated-cursor" | undefined;
  let exactCursorChain = true;
  let archiveScope = params.archived === true;
  const onFallback = (payload: unknown) => {
    exactCursorChain = false;
    archiveScope &&= matchesArchiveMetadataScope(payload, params.filter);
  };
  let cursor: string | undefined;
  const requestedLimit = params.limit ?? CODEX_THREAD_DISCOVERY_PAGE_SIZE;
  const maxPagesLimit =
    params.maxPages !== undefined && Number.isFinite(params.maxPages)
      ? Math.max(1, Math.floor(params.maxPages))
      : undefined;

  do {
    const result = await requestWithFallbacks({
      client: params.client,
      diagnostics: params.diagnostics,
      methods: ["thread/list"] as CodexClientRequestMethod[],
      payloads: buildThreadDiscoveryPayloads(
        params.filter,
        params.archived,
        cursor,
        requestedLimit,
        params.sourceKinds,
        params.ancestorThreadId,
      ),
      timeoutMs: params.requestTimeoutMs,
      deadlineAt: params.deadlineAt,
      listingPage: pageCount + 1,
      listingDiagnostics: params.listingDiagnostics,
      onFallback,
      checkpoint: params.checkpoint,
    });
    params.checkpoint?.();
    const page = extractThreadListPage(result, params.textCache);
    pages.push(...page.threads);
    pageCount += 1;
    rawThreadCount += page.threads.length;
    maxPageThreads = Math.max(maxPageThreads, page.threads.length);
    for (const thread of page.threads) {
      const threadPreviewBytes = measureThreadPreviewBytes(thread);
      previewBytes += threadPreviewBytes;
      maxPreviewBytes = Math.max(maxPreviewBytes, threadPreviewBytes);
    }

    const nextCursor = page.nextCursor?.trim();
    const protocolCursor = asRecord(result)?.nextCursor;
    exactCursorChain &&= nextCursor ? protocolCursor === nextCursor : protocolCursor === null;
    if (!nextCursor) {
      terminalReason = "no-next-cursor";
      break;
    }
    if (maxPagesLimit !== undefined && pageCount >= maxPagesLimit) {
      terminalReason = "max-pages";
      break;
    }
    if (seenCursors.has(nextCursor)) {
      if (params.requireComplete) throw new Error("Thread discovery returned a repeated cursor; archive eligibility is incomplete.");
      terminalReason = "repeated-cursor";
      break;
    }

    seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor);

  const mergedThreads = mergeThreadSummaries(pages);
  logCodexClientDebug(params.logger, "threadListPages", {
    archived: params.archived === true,
    callerReason: params.diagnostics?.callerReason ?? "thread-list",
    durationMs: Date.now() - startedAt,
    filterPresent: Boolean(params.filter?.trim()),
    maxPageThreads,
    maxPreviewBytes,
    mergedThreadCount: mergedThreads.length,
    ownerId: params.diagnostics?.ownerId,
    pageCount,
    previewBytes,
    rawThreadCount,
    terminalReason,
  });

  const cursorExhausted = terminalReason === "no-next-cursor";
  return { threads: mergedThreads, cursorExhausted, exactCursorExhaustion: cursorExhausted && exactCursorChain,
    completeArchiveMetadata: cursorExhausted && archiveScope };
}

/**
 * Services one dynamic tool call made by a helper tool turn. Receives the raw
 * request so the single `readAgentDynamicToolCall` parser in agent-tool land
 * stays the only place that decodes the wire shape.
 */
export type HelperThreadToolCallHandler = (request: {
  method: string;
  params: Record<string, unknown>;
}) => Promise<DynamicToolCallResponse>;

type HelperTurnResult =
  | {
      status: "ok";
      object: unknown;
      tokenUsage?: unknown;
    }
  | {
      status: "failed";
      error: Error;
    };

async function ensureCodexThreadTitleWorkspace(): Promise<string> {
  await mkdir(CODEX_THREAD_TITLE_WORKSPACE_DIR, { recursive: true });
  return CODEX_THREAD_TITLE_WORKSPACE_DIR;
}

type NativeVoiceCatalogProof = {
  dynamicTools: unknown;
  cwd?: string;
  runtime?: CodexThreadEnvironmentRuntime;
  defaultModeRequestUserInput?: boolean;
};

/** Codex did not confirm that a tools-only voice worker has no access to this machine. */
export class DirectorWorkerIsolationError extends Error {
  constructor() { super("Update Codex on this computer. This version can’t limit a voice call to PwrAgent’s own tools."); }
}

type DirectorWorkerHandlers = {
  notify: (notification: AppServerNotification) => void;
  request: (request: AppServerPendingRequestNotification) => Promise<unknown>;
  idle: () => void;
};

export class CodexAppServerClient {
  private readonly rawConnection: JsonRpcConnection;
  // All ordinary RPCs, including continuations of multi-request operations,
  // pass through admission. Only lifecycle work uses the raw connection.
  private readonly connection: Pick<JsonRpcConnection, "request">;
  private readonly modelProviderTranslator?: CodexModelProviderTranslator;
  private lifecycleBarrier: Promise<void> | null = null;
  private readonly activeRequests = new Set<Promise<unknown>>();
  // closeGeneration invalidates admitted work across close; serverGeneration
  // identifies one transport incarnation, including exits during initialization.
  // Neither replaces the lifecycle barrier or draining active requests.
  private closeGeneration = 0;
  private pendingCloses = 0;
  private serverGeneration = 0;
  private readonly runningTurnIdsByThread = new Map<string, string>();
  // A denial-limit guardianWarning means Codex is about to interrupt the
  // thread's running turn. That interrupted completion is a failure.
  private readonly guardianDenialLimitsByThread = new Map<
    string,
    { message: string; turnId?: string }
  >();
  private readonly turnRoots = new Map<string, string | null>();
  private readonly liveUsageSnapshots = new Map<string, {
    tokens: ThreadUsageTokenBreakdown;
    model?: string;
    serviceTier?: string;
  }>();
  private readonly activityReadsByTurn = new Map<string, Promise<Map<string, AppServerThreadActivityEntry>>>();
  private readonly pricingSnapshotReads = new Map<string, Promise<ThreadPricingSnapshot>>();
  // Bumped whenever a turn may have ended (a terminal, a thread status change,
  // a helper turn's cleanup, or a close). History recovery waits on it rather
  // than on a clock when another turn still runs on this process.
  private liveTurnActivitySequence = 0;
  private readonly liveTurnActivityWaiters = new Set<() => void>();
  private rejectedCodexHome?: string;
  private transportClosePromise: Promise<void> | null = null;
  private readonly restartPolicy: CodexAppServerRestartPolicy;
  private readonly transport: CodexClientTransport;
  /** Last Codex event or ordinary RPC; background probes do not postpone recycling. */
  private lastAppServerActivityAt: number;
  /** Requests from Codex (approvals, user input, tool calls) not yet answered. */
  private pendingServerRequests = 0;
  private silentWatchdog: CodexSilentWatchdogState = INITIAL_CODEX_SILENT_WATCHDOG_STATE;
  private recycleStatus: CodexAppServerRecycleStatus = { recycleCount: 0 };
  /** A newer app server generation replaced this one; it never starts again. */
  private retired = false;
  /**
   * Threads this connection subscribed to with thread/start, thread/fork or
   * thread/resume, and when each last saw a request or an event. Codex keeps
   * a subscribed thread loaded, with its MCP servers running, until every
   * subscriber leaves, so `unsubscribeIdleThreads` must let go of them.
   */
  private readonly subscribedThreads = new Map<string, number>();
  /** Keep parent-addressable children without re-reading them on every sweep. */
  private readonly keptSubAgentThreads = new Set<string>();
  /** Bumped each time a thread unloads, so operations resume it again. */
  private readonly threadUnloadGenerations = new Map<string, number>();
  /** Requests from Codex (approvals, user input, tool calls) per thread. */
  private readonly pendingServerRequestsByThread = new Map<string, number>();
  private threadUnsubscribeUnsupported = false;
  private backgroundTerminalsCleanUnsupported = false;
  // A restricted resume can leave its config installed even if the turn is
  // refused or its start result is lost. Only a proven ordinary reload clears it.
  private readonly factoryConfiguredThreads = new Set<string>();
  private readonly startingTurns = new Set<string>();
  private readonly factorySessionReloads = new Map<string, { unloaded: boolean }>();
  private restartStatus: CodexAppServerRestartStatus = { stopped: false };
  private readonly restartStatusListeners = new Set<
    (status: CodexAppServerRestartStatus) => void
  >();
  private readonly unexpectedExitListeners = new Set<() => void>();
  private cancelRestartBackoff?: () => void;
  private readonly lastDirectoryEnrichment = new Map<string, ThreadDirectoryEnrichment>();
  private readonly threadDirectoryEnricher: (
    projectKey?: string,
    caller?: DirectoryEnrichmentCaller,
  ) => Promise<ThreadDirectoryEnrichment>;
  private readonly archivedThreadMetadataByFilter = new Map<
    string,
    { refreshedAt: number; rows: ReadonlyMap<string, RawCodexThreadSummary> }
  >();
  private readonly archivedThreadMetadataInFlightByFilter = new Map<
    string,
    { generation: number; pending: Promise<void> }
  >();
  private readonly archivedThreadMetadataScheduledByFilter = new Set<string>();
  private readonly archivedMetadataFailures = new Map<string, number>();
  private pinnedArchiveActiveIds?: { generation: number; ids: ReadonlySet<string> };
  private linkArchiveCheck?: {
    ids: Set<string>;
    dispatched: boolean;
    checkedAt?: number;
  };
  private pinnedArchiveDisplayCheck?: {
    ids: ReadonlySet<string>;
    checkedAt?: number;
    readers: PinnedArchiveDisplayReaders;
  };
  private initialized = false;
  private skillExtraRoots?: { roots: readonly string[]; registered: boolean };
  private tokenMiserActivationNegotiated = false;
  private initializationPromise: Promise<void> | null = null;
  private holdProvisionalAgentText = true;
  private initializeResult: InitializeResult | null = null;
  private threadGoalSupport: "unknown" | "available" | "unavailable" = "unknown";
  private modelCatalog: BackendModelOption[] = [];
  private persistentCatalogIndex?: Map<string, BackendModelOption>;
  private modelCatalogRequestRevision = 0;
  private modelCatalogSuccessRevision = 0;
  private readonly realtimeListeners = new Set<(event: NativeVoiceNotification) => void>();
  private readonly realtimeDisconnectListeners = new Set<() => void>();
  /** A `model/list` completed, so an empty catalog really is empty. */
  private hasReadModelCatalog = false;
  /** Concurrent turns share the first catalog request for this app-server. */
  private initialModelCatalogRead: Promise<unknown> | null = null;
  private admittedCatalogRead?: Promise<BackendModelOption[]>;
  /** Skipped helper models already logged since the last catalog read. */
  private readonly helperModelWarnings = new Set<string>();
  private readonly notificationListeners = new Set<
    (notification: AppServerNotification) => void | Promise<void>
  >();
  private readonly mcpStartupStatusByContext = new Map<
    string,
    Map<
      string,
      {
        status: NonNullable<CodexMcpServerSummary["startupStatus"]>;
        error?: string;
      }
    >
  >();
  private readonly threadListTextCache = new ThreadListTextCache();
  private readonly pendingThreadListings = new Map<string, Promise<ThreadPageWalk<AppServerThreadSummary>>>();
  private readonly pendingThreadInventories = new Map<string, { result: Promise<RawThreadInventory>; inventoryReader: boolean }>();
  private activeThreadListingGeneration = 0;
  private archivedThreadListingGeneration = 0;
  private readonly threadListingInvalidations = new WeakSet<AppServerNotification>();
  private readonly recordedThreadNames = new Map<string, string>();
  /**
   * Names this client set with `thread/name/set` that Codex has not echoed
   * yet. Codex 0.159.2 answers the request, then sends `thread/name/updated`
   * with no `titleSource`, which every recorder reads as an operator rename.
   * The caller of each set announces the name with its real source, so the
   * echo is dropped. An entry expires, so a build that never echoes cannot
   * leave one behind to swallow a later rename to the same name.
   */
  private readonly pendingThreadNameEchoes = new Map<string, Array<{ name: string; expiresAt: number }>>();
  private readonly requestListeners = new Set<
    (
      request: AppServerPendingRequestNotification
    ) => Promise<unknown> | unknown
  >();
  // Only thread/start in this live process proves the initial catalog. Forks
  // and persisted IDs do not. Settings are acknowledged again at admission.
  private readonly freshNativeVoiceThreads = new Map<string, NativeVoiceCatalogProof>();
  // Admission proves the loaded catalog, independently of first-turn rollout
  // bookkeeping. Owned realtime handoffs do not replace that catalog.
  private readonly admittedNativeVoiceThreads = new Map<string, NativeVoiceCatalogProof>();
  private readonly ownedRealtimeThreads = new Set<string>();
  // thread/start has no persisted history until its first turn. Forks can
  // already have history, so pending-first-turn resume state is not enough.
  private readonly threadsAwaitingFirstTurn = new Set<string>();
  private threadDeveloperInstructionsResolver:
    | ((threadId: string) => Promise<string | undefined>)
    | undefined;
  private threadSkillExclusionsResolver:
    | ((threadId: string) => Promise<readonly string[] | undefined>)
    | undefined;
  private skillLaunchRules?: {
    generation: number;
    rules: Promise<Array<{ name: string; enabled: boolean } | { path: string; enabled: boolean }>>;
  };
  /**
   * Threads whose loaded session still holds replaced developer instructions
   * because they had no rollout to reload from when the change arrived.
   */
  private readonly staleDeveloperInstructionThreads = new Set<string>();
  private readonly hookStateUnloadWaiters = new Map<string, () => void>();
  private readonly pendingFirstTurnThreadResults = new Map<string, unknown>();
  private readonly pendingFirstTurnShellEnvironments = new Map<string, string | undefined>();
  private readonly directorWorkers = new Map<string, DirectorWorkerHandlers & { unloaded: boolean }>();
  private readonly pendingDirectorWorkerStarts = new Set<Promise<string | undefined>>();
  private readonly retiredDirectorWorkers = new Map<string, true>();

  isDirectorWorker(threadId: string): boolean {
    return this.directorWorkers.has(threadId) || this.retiredDirectorWorkers.has(threadId);
  }

  private readonly helperThreadIds = new Set<string>();
  private readonly retiredHelperThreadIds = new Map<string, true>();
  private readonly pendingHelperThreadStarts = new Set<Promise<string | undefined>>();
  private warnedHelperGlobalInstructionSource = false;
  private readonly helperTurnWaiters = new Map<
    string,
    {
      resolve: (result: Extract<HelperTurnResult, { status: "ok" }>) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly completedHelperTurnResults = new Map<string, HelperTurnResult>();
  private readonly helperTurnTitleObjects = new Map<string, unknown>();
  private readonly helperTurnTokenUsage = new Map<string, unknown>();
  /** Per-helper-thread output-shape predicate (defaults to the title shape). */
  private readonly helperThreadPredicates = new Map<
    string,
    StructuredRecordPredicate
  >();
  /**
   * Helper threads that are allowed to call PwrAgent dynamic tools, and the
   * handler that services those calls.
   *
   * Routing them here rather than through the ordinary notification/request
   * listeners is the point. `BackendRegistry.handleServerRequest` gates every
   * dynamic tool call on `activeTurnKeys` — proof that the call came from a
   * live turn on a thread the registry owns. A helper turn is ephemeral and
   * never enters that map, so it could not pass the gate; registering the
   * thread here for exactly the lifetime of its turn is the same proof
   * expressed by ownership instead of by lookup. Nothing outside the caller's
   * `runHelperToolTurn` frame can reach the handler.
   */
  private readonly helperThreadToolHandlers = new Map<
    string,
    HelperThreadToolCallHandler
  >();
  /**
   * Helper threads whose turn completes on `turn/completed` alone, with no
   * structured record required. A tool turn's outcome is whatever its tools
   * did, so demanding a final JSON object would fail turns that already
   * succeeded.
   */
  private readonly helperToolTurnThreadIds = new Set<string>();

  /** Unknown notification methods already warned about on this connection. */
  private readonly reportedUnknownNotificationMethods = new Set<string>();
  private readonly liveMessageMetadata = new Map<string, LiveItemMetadata>();
  private readonly liveToolStarts = new Map<string, LiveItemMetadata>();
  private readonly liveReviewCopies = new Map<string, Map<string, {
    answers: Map<string, Record<string, unknown>>;
    exits: Map<string, Record<string, unknown>>;
  }>>();

  constructor(private readonly options: CodexClientOptions, private readonly host: CodexClientHost) {
    this.restartPolicy = new CodexAppServerRestartPolicy(options.appServerRestartPolicy);
    this.lastAppServerActivityAt = this.now();
    this.transport = host.createTransport({
      onAuthenticationRejected: (home) => {
        this.rejectedCodexHome = home;
        const runningTurns = [...this.runningTurnIdsByThread];
        this.runningTurnIdsByThread.clear();
        void (async () => {
          await this.close();
          await this.failRunningTurns(runningTurns, host.signInRequiredMessage);
        })().catch((error) => this.host.logger.warn("Codex auth shutdown failed", { error: String(error) }));
      },
      onUnexpectedExit: (exit) => this.handleUnexpectedExit(exit),
    });
    const refusals = new CodexStartRefusals(extractRequestMetadata);
    const diagnosticsObserver = createCodexObserverWithConfigReadRedaction(options.connectionObserver);
    const observer: JsonRpcObserver = {
      onMessage: (event) => {
        refusals.observe(event);
        // Read the lifecycle evidence in wire order, before an async diagnostic
        // observer can let the resume response overtake the unload notification.
        if (this.factorySessionReloads.size && event.direction === "inbound"
            && event.envelope.method === "thread/status/changed" && readThreadStatus(event.envelope.params) === "notLoaded") {
          const threadId = extractRequestMetadata(event.envelope.params).threadId;
          const reload = threadId && this.factorySessionReloads.get(threadId);
          if (reload) reload.unloaded = true;
        }
        return diagnosticsObserver?.onMessage(event);
      },
    };
    this.rawConnection = new JsonRpcConnection(
      this.transport,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      this.transport.wrapConnectionObserver?.(observer) ?? observer,
      { logContext: { backend: "codex" }, logger: host.rpcLogger },
    );
    // Every request, admitted or lifecycle, reaches Codex through this one
    // function, so qualified model ids are translated in one place.
    const resolveModelProviderIds = options.resolveModelProviderIds;
    if (resolveModelProviderIds) {
      this.modelProviderTranslator = new CodexModelProviderTranslator(resolveModelProviderIds);
      const translator = this.modelProviderTranslator;
      const rawRequest = this.rawConnection.request.bind(this.rawConnection);
      this.rawConnection.request = async (method, params, timeoutMs, diagnostics) => {
        const translated = translator.translateRequest(method, params);
        const result = await rawRequest(method, translated, timeoutMs, diagnostics);
        return translator.observeResponse(method, translated, result);
      };
    }
    // Every route to Codex passes here, so this sees each subscription that
    // any operation, helper or recovery opens or closes.
    const requestBeforeSubscriptionTracking = this.rawConnection.request.bind(this.rawConnection);
    this.rawConnection.request = async (method, params, timeoutMs, diagnostics) => {
      if (!PASSIVE_CODEX_REQUESTS.has(method)) this.options.assertOwnerAdmission?.();
      try {
        const prepared = this.host.prepareThreadRequest
          && (method === "thread/start" || method === "thread/resume" || method === "thread/fork")
          ? await this.host.prepareThreadRequest({
            method,
            params,
            request: (name, value) => requestBeforeSubscriptionTracking(name, value, timeoutMs, {
              callerReason: CODEX_THREAD_MCP_RUNTIME_PREPARATION_REASON,
            }),
          })
          : params;
        // Recheck at dispatch, including settings replay after process recovery.
        let effective = prepared;
        if ((method === "turn/start" || method === "thread/settings/update")
          && asRecord(prepared)?.effort === "persistent") {
          if (!this.hasReadModelCatalog) {
            const generation = this.closeGeneration;
            await this.loadAdmittedModelCatalog();
            if (this.pendingCloses > 0 || generation !== this.closeGeneration) {
              throw new Error("codex app server client closed");
            }
          }
          effective = this.withSupportedPersistentEffort(prepared);
        }
        const starting = method === "turn/start" && extractRequestMetadata(effective).threadId;
        const result = starting
          ? await refusals.submit(starting, diagnostics, tag => requestBeforeSubscriptionTracking(method, effective, timeoutMs, tag))
          : await requestBeforeSubscriptionTracking(method, effective, timeoutMs, diagnostics);
        this.observeThreadSubscription(method, prepared, result);
        return result;
      } catch (error) {
        this.host.onRequestFailure?.(error);
        throw error;
      }
    };
    this.connection = {
      request: (...args) => {
        const threadId = extractRequestMetadata(args[1]).threadId;
        if (threadId && this.isDirectorWorker(threadId)) {
          return Promise.reject(new Error("Director voice workers cannot be accessed as threads."));
        }
        return this.requestWhenAvailable(...args);
      },
    };
    const directoryResolver = options.directoryResolver;
    this.threadDirectoryEnricher =
      options.threadDirectoryEnricher ??
      (directoryResolver
        ? async (projectKey?: string) => ({
            linkedDirectories: await directoryResolver(projectKey),
          })
        : host.enrichThreadDirectory);
    this.rawConnection.setNotificationHandler(async (method, rawParams) => {
      const receivedAt = this.now();
      this.lastAppServerActivityAt = receivedAt;
      this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
        kind: "inbound-activity",
        now: receivedAt,
      });
      const params = this.modelProviderTranslator
        ? this.modelProviderTranslator.translateNotification(method, rawParams)
        : rawParams;
      const threadId = extractThreadIdFromValue(params);
      if (threadId && this.pendingDirectorWorkerStarts.size > 0
        && (method === "thread/started" || method === "thread/status/changed"
          || method === "warning" || method === "mcpServer/startupStatus/updated")) {
        // Startup notices can arrive before the thread/start response with
        // the worker ID. Ordinary transcript chunks never wait on startup.
        await Promise.all(this.pendingDirectorWorkerStarts);
      }
      if (threadId && !method.startsWith("thread/realtime/") && this.consumeDirectorWorkerNotice(threadId, method, params)) return;
      if (method === "thread/started" && asRecord(asRecord(params)?.thread)?.ephemeral === true) return;

      // Some provider builds backport the item contract before their version reaches 0.174.
      if (!this.holdProvisionalAgentText && method === "item/started") {
        const item = asRecord(asRecord(params)?.item);
        if (item?.type === "agentMessage" && Object.hasOwn(item, "moderation")) this.holdProvisionalAgentText = true;
      }
      // The opaque turn envelope can contain private classifier data. Codex puts the
      // authoritative, item-scoped public decision on the completed answer.
      // Opt-in raw Response events also contain the original model body.
      if (method === "turn/moderationMetadata" || method === "rawResponseItem/completed"
        || method === "rawResponse/completed") return;
      if (method === "deprecationNotice") {
        // Protocol migration guidance belongs in diagnostics, not thread UI.
        const notice = asRecord(params) ?? {};
        this.host.logger.warn("codex deprecation notice", {
          summary: notice.summary,
          details: notice.details,
        });
        return;
      }
      const isKnownCodexMethod = isKnownCodexNotificationMethod(method);
      // Realtime is routed to live voice below, never logged: its payloads
      // carry the operator's spoken words and session SDP, which stay memory
      // only.
      if (!isKnownCodexMethod && !method.startsWith("thread/realtime/")) {
        logUnhandledCodexMessage(this.host.logger, {
          kind: "notification",
          method,
          payload: params,
          reportedNotificationMethods: this.reportedUnknownNotificationMethods,
        });
      }
      if (method === "skills/changed") {
        logSkillsChangedNotification(this.host.logger, {
          payload: params,
          listenerCount: this.notificationListeners.size,
          initialized: this.initialized,
        });
      }
      if (method === "mcpServer/startupStatus/updated") {
        const name = readStringFromRecord(params, "name");
        const status = readStringFromRecord(params, "status");
        const error = readStringFromRecord(params, "error");
        const threadId = extractRequestMetadata(params).threadId;
        const isHelperThread = Boolean(
          threadId && (this.helperThreadIds.has(threadId) || this.retiredHelperThreadIds.has(threadId)),
        );
        if (
          !isHelperThread
          && name
          && (status === "starting"
            || status === "ready"
            || status === "failed"
            || status === "cancelled")
        ) {
          const contextKey = threadId
            ? `thread:${threadId}`
            : "global";
          const statuses = this.mcpStartupStatusByContext.get(contextKey)
            ?? new Map();
          statuses.set(name, {
            status,
            ...(error ? { error } : {}),
          });
          this.mcpStartupStatusByContext.set(contextKey, statuses);
          if (status === "failed") {
            this.host.logger.error("MCP server startup failed", {
              serverName: name,
              ...(threadId ? { threadId } : {}),
              ...(error ? { error } : {}),
            });
          }
        }
      }

      // Realtime is ephemeral audio/control traffic. Keep it off ordinary
      // transcript, federation and persistence paths.
      if (method.startsWith("thread/realtime/")) {
        const event = { method, params } as NativeVoiceNotification;
        if (method === "thread/realtime/closed") {
          const threadId = pickString(asRecord(params) ?? {}, ["threadId", "thread_id"]);
          if (threadId) this.ownedRealtimeThreads.delete(threadId);
        }
        for (const listener of this.realtimeListeners) listener(event);
        return;
      }
      const modelRouting = normalizeModelRoutingNotification(method, asRecord(params) ?? {});
      if (modelRouting === null) {
        this.host.logger.warn("malformed codex model routing notification", {
          method,
          ...describePayloadShape(params),
        });
        return;
      }
      const goalEvent = method === "thread/goal/updated" || method === "thread/goal/cleared"
        ? normalizeGoalNotification(method, params)
        : undefined;
      if (goalEvent === null) return;
      const review = this.holdProvisionalAgentText ? this.reconcileLiveReview(method, params) : undefined;
      if (review === null) {
        this.noteLiveTurnActivity();
        return;
      }
      const normalized = goalEvent ?? modelRouting ?? normalizeServerNotification(
        method,
        review?.params ?? params,
        this.liveMessageMetadata,
        this.liveToolStarts,
        this.holdProvisionalAgentText,
        this.takeGuardianDenialLimitMessage(method, params),
        this.modelCatalog,
      );
      const helperThreadId = extractThreadIdFromNotification(normalized, params);
      const isThreadUnloadedNotice = method === "thread/closed"
        || (method === "thread/status/changed" && readThreadStatus(params) === "notLoaded");
      if (helperThreadId && isThreadUnloadedNotice) {
        this.hookStateUnloadWaiters.get(helperThreadId)?.();
      }
      if (helperThreadId && this.helperThreadIds.has(helperThreadId)) {
        if (isThreadUnloadedNotice) {
          this.subscribedThreads.delete(helperThreadId);
          this.keptSubAgentThreads.delete(helperThreadId);
          this.mcpStartupStatusByContext.delete(`thread:${helperThreadId}`);
        }
        for (const exit of review?.exits ?? []) this.handleHelperThreadNotification(exit.method, exit);
        this.handleHelperThreadNotification(normalized.method, normalized);
        if (isLiveTurnActivityMethod(method, normalized.method)) {
          this.noteLiveTurnActivity();
        }
        return;
      }
      if (helperThreadId && this.retiredHelperThreadIds.has(helperThreadId)) {
        if (isThreadUnloadedNotice) {
          this.subscribedThreads.delete(helperThreadId);
          this.keptSubAgentThreads.delete(helperThreadId);
          this.mcpStartupStatusByContext.delete(`thread:${helperThreadId}`);
        }
        if (isLiveTurnActivityMethod(method, normalized.method)) {
          this.noteLiveTurnActivity();
        }
        return;
      }
      // Codex can send startup warnings before thread/start returns its ID.
      // Wait only for startup notices, then suppress those belonging to the
      // helper. Interactive turn traffic continues while the RPC is pending.
      if (helperThreadId
        && (normalized.method === "warning" || method === "thread/started")
        && this.pendingHelperThreadStarts.size > 0) {
        const startedHelperIds = await Promise.all([...this.pendingHelperThreadStarts]);
        if (startedHelperIds.includes(helperThreadId)) return;
      }
      if (navigationQueryEventRequiresRefresh(method)) this.invalidateThreadListings(normalized);
      if (method === "thread/name/updated" && this.consumeThreadNameEcho(params)) return;
      if (helperThreadId && method === "thread/closed") {
        // Codex unloaded it; the next operation must resume it first.
        this.subscribedThreads.delete(helperThreadId);
        this.keptSubAgentThreads.delete(helperThreadId);
        this.mcpStartupStatusByContext.delete(`thread:${helperThreadId}`);
        this.noteThreadUnloaded(helperThreadId);
        this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
          kind: "turn-ended",
          threadId: helperThreadId,
          now: this.now(),
        });
      } else if (helperThreadId && this.subscribedThreads.has(helperThreadId)) {
        this.subscribedThreads.set(helperThreadId, this.now());
      }
      if (helperThreadId && (normalized.method === "turn/started" || method === "thread/closed")) {
        this.threadsAwaitingFirstTurn.delete(helperThreadId);
        this.freshNativeVoiceThreads.delete(helperThreadId);
        this.pendingFirstTurnThreadResults.delete(helperThreadId);
        this.pendingFirstTurnShellEnvironments.delete(helperThreadId);
        if (method === "thread/closed" || !this.ownedRealtimeThreads.has(helperThreadId)) {
          this.admittedNativeVoiceThreads.delete(helperThreadId);
        }
      }

      // Retain totals in the owning connection before listener work. Read-only
      // pricing must not resume an already-owned thread to obtain them.
      if (normalized.method === "thread/tokenUsage/updated") {
        const usage = asRecord(normalized.params.tokenUsage) ?? {};
        const total = readTokenUsageBreakdown(asRecord(usage.total) ?? {});
        if (total) rememberBoundedMap(this.liveUsageSnapshots, normalized.params.threadId, {
          tokens: total,
          model: pickString(asRecord(normalized.params) ?? {}, ["model"]) ?? pickString(usage, ["model"]),
          serviceTier: pickString(usage, ["serviceTier"]),
        }, 1_000);
      } else if (normalized.method === "thread/compacted" || normalized.method === "thread/rewound" || method === "thread/closed"
        || ((normalized.method === "item/started" || normalized.method === "item/completed")
          && normalizeItemType(pickString(asRecord(normalized.params.item) ?? {}, ["type"])) === "contextcompaction")) {
        if (helperThreadId) this.liveUsageSnapshots.delete(helperThreadId);
      }

      const turnMetadata = extractRequestMetadata(normalized.params);
      const observedTurnId = turnMetadata.turnId
        ?? pickString(asRecord(asRecord(normalized.params)?.turn) ?? {}, ["id"]);
      if (turnMetadata.threadId && observedTurnId) {
        const turn = asRecord(asRecord(normalized.params)?.turn);
        if (typeof turn?.rootTurnId === "string" || turn?.rootTurnId === null) {
          rememberBoundedMap(this.turnRoots, `${turnMetadata.threadId}:${observedTurnId}`, turn.rootTurnId, 1_000);
        }
        if (normalized.method === "turn/started") {
          this.runningTurnIdsByThread.set(turnMetadata.threadId, observedTurnId);
        } else if (normalized.method === "turn/completed" || normalized.method === "turn/failed") {
          this.runningTurnIdsByThread.delete(turnMetadata.threadId);
        }
      }
      if (turnMetadata.threadId) {
        const observedAt = this.now();
        if (normalized.method === "turn/safetyBuffering/updated") {
          const buffering = asRecord(normalized.params)?.buffering === true;
          this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
            kind: "turn-safety-buffering",
            threadId: turnMetadata.threadId,
            buffering,
            now: observedAt,
          });
        } else if (
          normalized.method === "turn/completed"
          || normalized.method === "turn/failed"
          || normalized.method === "turn/cancelled"
        ) {
          this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
            kind: "turn-ended",
            threadId: turnMetadata.threadId,
            ...(observedTurnId ? { turnId: observedTurnId } : {}),
            now: observedAt,
          });
        } else if (isCodexTurnProgressNotification(normalized.method)) {
          this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
            kind: "turn-progress",
            threadId: turnMetadata.threadId,
            ...(observedTurnId ? { turnId: observedTurnId } : {}),
            now: observedAt,
          });
        }
      }
      if (isLiveTurnActivityMethod(method, normalized.method)) {
        this.noteLiveTurnActivity();
      }

      // A 0.174 delta can precede its moderation decision. It still counts as
      // watchdog progress, but only item/completed releases the answer to listeners.
      if (this.holdProvisionalAgentText && method === "item/agentMessage/delta") return;
      if (method === "thread/started") {
        await this.recordThreadNameWithCodex(params);
      }

      for (const exit of review?.exits ?? []) {
        for (const listener of this.notificationListeners) await listener(exit);
      }
      for (const listener of this.notificationListeners) {
        await listener(normalized);
      }
    });
    const handleServerRequest: Parameters<JsonRpcConnection["setRequestHandler"]>[0] = async (
      method,
      params,
      rpcId,
    ) => {
      const helperToolCallParams = asRecord(params);
      const helperToolHandler = helperToolCallParams
        ? this.resolveHelperThreadToolHandler(method, helperToolCallParams)
        : undefined;
      if (helperToolHandler && helperToolCallParams) {
        return await helperToolHandler({ method, params: helperToolCallParams });
      }
      const wireRequest = isKnownCodexServerRequestMethod(method)
        ? ({
            method,
            id: rpcId ?? `${method}-request`,
            params: params ?? {},
          } as CodexServerRequest)
        : undefined;
      const request = normalizePendingRequestNotification(
        wireRequest?.method ?? method,
        wireRequest?.params ?? params,
        rpcId
      );

      const directorWorker = this.directorWorkers.get(request.params.threadId);
      if (directorWorker) return await directorWorker.request(request);
      if (this.retiredDirectorWorkers.has(request.params.threadId)) {
        throw new Error("The Director voice worker has closed.");
      }

      if (method === "item/tool/call" && helperToolCallParams?.tool === "manage_pwragent" && rpcId != null) {
        const responseFlushed = this.transport.waitForResponseFlush?.(rpcId);
        if (responseFlushed) Object.defineProperty(request, "responseFlushed", { value: responseFlushed });
      }

      const listeners = [...this.requestListeners];
      if (listeners.length === 0) {
        logUnhandledCodexMessage(this.host.logger, {
          kind: "request",
          method,
          payload: params,
          reportedNotificationMethods: this.reportedUnknownNotificationMethods,
        });
        throw new Error(`No desktop request handler registered for ${method}`);
      }

      if (method === "mcpServer/elicitation/request") {
        logMcpElicitationRequest(this.host.logger, params, rpcId == null ? undefined : String(rpcId));
      }

      if (!isHandledServerRequestMethod(method)) {
        logUnhandledCodexMessage(this.host.logger, {
          kind: "request",
          method,
          payload: params,
          reportedNotificationMethods: this.reportedUnknownNotificationMethods,
        });
      }

      for (const listener of listeners) {
        return await listener(request);
      }

      throw new Error(`No desktop request handler registered for ${method}`);
    };
    this.rawConnection.setRequestHandler(async (method, params, rpcId) => {
      const requestOpenedAt = this.now();
      this.lastAppServerActivityAt = requestOpenedAt;
      this.pendingServerRequests += 1;
      // A thread waiting on the operator must stay loaded to hear the answer.
      const threadId = extractRequestMetadata(params).threadId;
      this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
        kind: "server-request-opened",
        ...(threadId ? { threadId } : {}),
        now: requestOpenedAt,
      });
      if (threadId) {
        this.pendingServerRequestsByThread.set(
          threadId,
          (this.pendingServerRequestsByThread.get(threadId) ?? 0) + 1,
        );
      }
      try {
        return await handleServerRequest(method, params, rpcId);
      } finally {
        const requestResolvedAt = this.now();
        this.pendingServerRequests -= 1;
        this.lastAppServerActivityAt = requestResolvedAt;
        this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
          kind: "server-request-resolved",
          now: requestResolvedAt,
        });
        if (threadId) {
          const remaining = (this.pendingServerRequestsByThread.get(threadId) ?? 1) - 1;
          if (remaining > 0) this.pendingServerRequestsByThread.set(threadId, remaining);
          else this.pendingServerRequestsByThread.delete(threadId);
          if (this.subscribedThreads.has(threadId)) this.subscribedThreads.set(threadId, requestResolvedAt);
        }
      }
    });
  }

  private consumeDirectorWorkerNotice(threadId: string, method: string, params: unknown): boolean {
    const worker = this.directorWorkers.get(threadId);
    if (!worker) return this.retiredDirectorWorkers.has(threadId);
    if (method === "thread/closed" || (method === "thread/status/changed" && readThreadStatus(params) === "notLoaded")) {
      worker.unloaded = true;
    } else if (method === "turn/started" || method === "turn/completed" || method === "turn/failed"
      || method === "turn/cancelled" || method === "serverRequest/resolved") {
      // No worker transcript enters the ordinary live message caches. In
      // particular its terminal normalization must not scan other turns.
      worker.notify(normalizeServerNotification(method, params, new Map(), new Map(), false));
    }
    return true;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private observeThreadSubscription(method: string, params: unknown, result: unknown): void {
    if (method === "thread/unsubscribe") {
      const threadId = pickString(asRecord(params) ?? {}, ["threadId"]);
      if (threadId) {
        this.subscribedThreads.delete(threadId);
        this.keptSubAgentThreads.delete(threadId);
      }
      return;
    }
    if (method !== "thread/start" && method !== "thread/resume" && method !== "thread/fork") return;
    // A resume names its thread; a start or fork learns it from the result.
    const threadId = method === "thread/resume"
      ? pickString(asRecord(params) ?? {}, ["threadId"])
      : extractThreadIdFromValue(result);
    if (threadId) this.subscribedThreads.set(threadId, this.now());
  }

  private noteThreadUnloaded(threadId: string): void {
    this.threadUnloadGenerations.set(threadId, (this.threadUnloadGenerations.get(threadId) ?? 0) + 1);
  }

  /** Threads this connection keeps loaded in Codex. */
  getSubscribedThreadCount(): number {
    return this.subscribedThreads.size;
  }

  /**
   * Let go of threads nothing needs live events for, so Codex can unload them
   * and stop their MCP servers. Codex unloads a thread only when it is idle
   * and has no subscriber; before this, every thread a long-lived connection
   * started or resumed stayed loaded until the server stopped, and a day of
   * use left hundreds of MCP servers running.
   *
   * A thread qualifies after `idleMs` with no request or event, when this
   * client tracks no turn, pending request, helper turn, voice session or
   * unstarted first turn for it, and `isThreadBusy` (the owner's view: queued
   * input, background terminals, live tool items, reviews) says no. Each is
   * checked again under the lifecycle barrier, together with Codex's own
   * status for the thread; a sub-agent thread stays, since its parent may
   * still address it. Cache that classification until it closes or this
   * connection unsubscribes, so later sweeps need no read. The next operation
   * on a released thread resumes it, as every thread operation does, and one
   * already in flight replays its resume.
   */
  async unsubscribeIdleThreads(params: {
    idleMs: number;
    isThreadBusy: (threadId: string) => boolean;
    /** Most threads to release in one pass; the barrier holds RPCs meanwhile. */
    limit?: number;
    /** Consider only these threads, as Settle does for the one it files away. */
    threadIds?: readonly string[];
  }): Promise<string[]> {
    if (!this.initialized || this.pendingCloses > 0 || this.threadUnsubscribeUnsupported) return [];
    const only = params.threadIds ? new Set(params.threadIds) : undefined;
    const isIdle = (threadId: string): boolean => {
      if (only && !only.has(threadId)) return false;
      const lastActiveAt = this.subscribedThreads.get(threadId);
      return lastActiveAt !== undefined
        && !this.keptSubAgentThreads.has(threadId)
        && this.now() - lastActiveAt >= params.idleMs
        && !this.threadKeepsSubscription(threadId)
        && !params.isThreadBusy(threadId);
    };
    const candidates = [...this.subscribedThreads.keys()]
      .filter(isIdle)
      .slice(0, params.limit ?? 16);
    if (candidates.length === 0) return [];
    const serverGeneration = this.serverGeneration;
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // One barrier per thread, so other RPCs wait for at most one thread's
    // read and unsubscribe rather than the whole pass.
    const releaseIfIdle = (threadId: string) => this.runLifecycle(async (): Promise<
      "released" | "kept" | "stop"
    > => {
      // No new RPC is admitted, so nothing can start on it from here on.
      if (!this.initialized || serverGeneration !== this.serverGeneration) return "stop";
      if (!isIdle(threadId)) return "kept";
      let thread: Record<string, unknown> | null;
      try {
        thread = asRecord(asRecord(await this.rawConnection.request(
          "thread/read",
          { threadId, includeTurns: false },
          timeoutMs,
        ))?.thread);
      } catch (error) {
        if (/not (found|loaded)/i.test(error instanceof Error ? error.message : String(error))) {
          this.subscribedThreads.delete(threadId);
        }
        return "kept";
      }
      const status = readThreadStatus(thread);
      if (status === "notLoaded") {
        this.subscribedThreads.delete(threadId);
        return "kept";
      }
      if (typeof thread?.parentThreadId === "string"
        || asRecord(thread?.source)?.subAgent !== undefined) {
        // Codex 0.153 unload removes the child from the agent controller's
        // thread manager; send_input and wait do not implicitly resume it.
        // A thread/closed notification may have arrived during the read.
        if (this.subscribedThreads.has(threadId)) this.keptSubAgentThreads.add(threadId);
        return "kept";
      }
      // A thread stopped by a system error runs nothing and can go too.
      const systemError = thread?.status === "systemError"
        || asRecord(thread?.status)?.type === "systemError";
      if (status !== "idle" && !systemError) {
        // Busy: look again next pass.
        this.subscribedThreads.set(threadId, this.now());
        return "kept";
      }
      if (!isIdle(threadId)) return "kept";
      if (!this.backgroundTerminalsCleanUnsupported) {
        try {
          await this.rawConnection.request("thread/backgroundTerminals/clean", { threadId }, timeoutMs);
        } catch (error) {
          if (isMethodUnavailableError(error, "thread/backgroundTerminals/clean")) {
            this.backgroundTerminalsCleanUnsupported = true;
          }
          // Best-effort cleanup on unload: older Codex builds lack this method,
          // and a failed terminal sweep must never block releasing the thread.
        }
      }
      try {
        await this.rawConnection.request("thread/unsubscribe", { threadId }, timeoutMs);
      } catch (error) {
        if (isMethodUnavailableError(error, "thread/unsubscribe")) {
          this.threadUnsubscribeUnsupported = true;
          return "stop";
        }
        this.host.logger.warn("idle Codex thread unsubscribe failed", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
        return "kept";
      }
      this.subscribedThreads.delete(threadId);
      this.noteThreadUnloaded(threadId);
      return "released";
    });
    const released: string[] = [];
    for (const threadId of candidates) {
      const outcome = await releaseIfIdle(threadId);
      if (outcome === "stop") break;
      if (outcome === "released") released.push(threadId);
    }
    if (released.length > 0) {
      this.host.logger.info("unsubscribed idle Codex threads", {
        count: released.length,
        stillSubscribed: this.subscribedThreads.size,
      });
    }
    return released;
  }

  /** Work this client tracks that needs the thread's live events. */
  private threadKeepsSubscription(threadId: string): boolean {
    return this.runningTurnIdsByThread.has(threadId)
      || this.pendingServerRequestsByThread.has(threadId)
      || this.helperThreadIds.has(threadId)
      || this.directorWorkers.has(threadId)
      || this.ownedRealtimeThreads.has(threadId)
      // Its history exists only in this process until the first turn starts.
      || this.threadsAwaitingFirstTurn.has(threadId);
  }

  async close(): Promise<void> {
    // Invalidate a recovery immediately, even when its disk repair cannot be
    // interrupted. It must finish the atomic write, but must not restart Codex.
    this.closeGeneration += 1;
    this.pendingCloses += 1;
    // A recovery waiting for other turns re-checks the generation and stops.
    this.noteLiveTurnActivity();
    // A restart waiting out its backoff must not hold close open. Its
    // initialization sees the new close generation and gives up.
    this.cancelRestartBackoff?.();
    // Stop the transport now: pending RPC responses must not hold shutdown
    // (or a recovery waiting to drain those RPCs) until their timeouts expire.
    const stopped = this.stopTransport();
    void stopped.catch(() => undefined);
    try {
      await this.runLifecycle(async () => {
        try {
          await stopped;
        } finally {
          await this.closeConnection();
        }
      });
    } finally {
      this.pendingCloses -= 1;
    }
  }

  private async failRunningTurns(
    runningTurns: Array<[threadId: string, turnId: string]>,
    message: string,
  ): Promise<void> {
    const completedAt = Date.now();
    for (const [threadId, turnId] of runningTurns) {
      for (const listener of this.notificationListeners) {
        await listener({
          method: "turn/failed",
          params: {
            threadId,
            turnId,
            turn: { id: turnId, status: "failed", completedAt, error: { message } },
          },
        });
      }
    }
  }

  /**
   * The app server ended without `close()` asking it to. Everything the
   * process held is gone, so reset what `closeConnection` resets. The next
   * request starts a new server through `initializeConnection`, once the
   * restart policy's backoff has passed; thread operations replay their
   * resume and settings on the new `serverGeneration`.
   *
   * Restarting lazily rather than on a timer keeps one start path: a caller
   * that arrives during the backoff waits for it instead of racing a timer to
   * spawn, and nothing is left to cancel when the app shuts down.
   */
  private handleUnexpectedExit(exit: CodexAppServerExit): void {
    // No terminal notification can follow for a turn whose app-server
    // exited, so this is the moment its end is observed.
    const runningTurns = [...this.runningTurnIdsByThread];
    this.resetConnectionState(new Error("codex app server exited"));
    const decision = this.restartPolicy.recordExit();
    this.host.logger.warn("Codex app server exited unexpectedly", {
      runningTurns: runningTurns.length,
      code: exit.code,
      signal: exit.signal,
      ...(decision.kind === "restart"
        ? { restartAttempt: decision.attempt, restartDelayMs: decision.delayMs }
        : { restartsStopped: true, exits: decision.exits, windowMs: decision.windowMs }),
    });
    if (decision.kind === "stopped") {
      this.setRestartStatus({
        stopped: true,
        stoppedAt: Date.now(),
        exits: decision.exits,
        windowMs: decision.windowMs,
        lastExit: { code: exit.code, signal: exit.signal },
      });
    }
    // A completed turn can still have a running command. Its owner needs the
    // transport boundary too; failRunningTurns only covers active turns.
    for (const listener of this.unexpectedExitListeners) {
      try {
        listener();
      } catch (error) {
        this.host.logger.warn("Codex app server exit listener failed", {
          error: String(error),
        });
      }
    }
    void this.failRunningTurns(runningTurns, CODEX_APP_SERVER_EXITED_MID_TURN)
      .catch((error) => this.host.logger.warn("Codex exit turn failure delivery failed", { error: String(error) }));
  }

  getAppServerRestartStatus(): CodexAppServerRestartStatus {
    return this.restartStatus;
  }

  onAppServerRestartStatusChanged(
    listener: (status: CodexAppServerRestartStatus) => void,
  ): () => void {
    this.restartStatusListeners.add(listener);
    return () => {
      this.restartStatusListeners.delete(listener);
    };
  }

  onAppServerUnexpectedExit(listener: (threadIds?: ReadonlySet<string>) => void): () => void {
    this.unexpectedExitListeners.add(listener);
    return () => {
      this.unexpectedExitListeners.delete(listener);
    };
  }

  /**
   * The operator's "Restart Codex": forget the exit history, including an
   * open breaker, and start the server now.
   */
  async restartAppServer(): Promise<void> {
    this.resetAppServerRestarts("operator restart");
    await this.ensureInitialized();
  }

  /**
   * Forget the exit history, including an open breaker, without starting the
   * server. The exits it counted belong to a binary that is no longer
   * selected, so a new Codex version starts with a clean slate.
   */
  resetAppServerRestarts(reason: string): void {
    const wasStopped = this.restartStatus.stopped;
    this.restartPolicy.reset();
    // A start already waiting out the old delay proceeds now.
    this.cancelRestartBackoff?.();
    this.setRestartStatus({ stopped: false });
    this.host.logger.info("Codex app server restart history cleared", { reason, wasStopped });
  }

  /**
   * The running app server's age and what it has started, or `undefined`
   * when none is running. It never starts Codex. When `minUptimeMs` is
   * provided and the process is younger than that floor, returns the uptime
   * without spawning OS process-sampling helpers.
   */
  async readAppServerProcessSample(options?: {
    includeDescendants?: boolean;
    minUptimeMs?: number;
  }): Promise<CodexAppServerProcessSample | undefined> {
    const info = this.initialized ? this.transport.getProcessInfo?.() : undefined;
    if (!info) return undefined;
    const sampledAt = this.now();
    const uptimeMs = Math.max(0, sampledAt - info.startedAt);
    if (options?.minUptimeMs !== undefined && uptimeMs < options.minUptimeMs) {
      return {
        pid: info.pid,
        startedAt: info.startedAt,
        sampledAt,
        uptimeMs,
      };
    }
    const counts = await (this.options.sampleAppServerProcessTree ?? this.host.sampleAppServerProcessTree)(
      info,
      { includeDescendants: options?.includeDescendants ?? true },
    ).catch(() => ({}));
    return {
      pid: info.pid,
      startedAt: info.startedAt,
      sampledAt,
      uptimeMs,
      ...counts,
    };
  }

  getAppServerRecycleStatus(): CodexAppServerRecycleStatus {
    return this.recycleStatus;
  }

  /**
   * Replace an idle app server that has run too long or started too much
   * (`decideCodexAppServerRecycle`). The stop reaps its whole process tree;
   * the next request starts a fresh server, and thread operations replay
   * their resume and settings on it, as after a crash.
   *
   * Idle means no Codex event or foreground RPC for `settings.idleMs`, nothing
   * this client is tracking, and `isQuiescent()` from the owner, which knows the
   * work the client cannot see. All of it is checked again under the
   * lifecycle barrier, where no new RPC can start, together with Codex's own
   * report of active threads; any doubt leaves the server running.
   */
  async maybeRecycleIdleAppServer(params: {
    settings: CodexAppServerRecycleSettings;
    isQuiescent: () => boolean;
  }): Promise<CodexAppServerRecycleOutcome> {
    let outcome: CodexAppServerRecycleOutcome;
    try {
      outcome = await this.tryRecycleIdleAppServer(params);
    } catch (error) {
      this.host.logger.warn("Codex app server idle recycle failed", { error: String(error) });
      outcome = { kind: "busy", blocker: "error" };
    }
    this.recycleStatus = {
      ...this.recycleStatus,
      ...(outcome.kind === "recycled"
        ? { recycleCount: this.recycleStatus.recycleCount + 1, lastRecycle: outcome.record }
        : {}),
      lastCheck: {
        at: this.now(),
        outcome: outcome.kind,
        ...(outcome.kind === "busy" ? { blocker: outcome.blocker } : {}),
      },
    };
    return outcome;
  }

  private async tryRecycleIdleAppServer(params: {
    settings: CodexAppServerRecycleSettings;
    isQuiescent: () => boolean;
  }): Promise<CodexAppServerRecycleOutcome> {
    const blocker = (requests: boolean): string | undefined =>
      this.appServerRecycleBlocker(requests)
      ?? (params.isQuiescent() ? undefined : "registry-work");
    const early = blocker(true);
    if (early === "not-running") return { kind: "not-running" };
    if (early) return { kind: "busy", blocker: early };
    const idleSince = this.lastAppServerActivityAt;
    const idleMs = this.now() - idleSince;
    if (idleMs < params.settings.idleMs) return { kind: "not-idle", idleMs };
    const sample = await this.readAppServerProcessSample({ minUptimeMs: params.settings.minUptimeMs });
    if (!sample) return { kind: "not-running" };
    const reasons = decideCodexAppServerRecycle(params.settings, sample);
    if (reasons.length === 0) return { kind: "healthy", sample };

    const serverGeneration = this.serverGeneration;
    return await this.runLifecycle<CodexAppServerRecycleOutcome>(async () => {
      // Admitted RPCs have drained and new ones wait at the barrier.
      const late = (): string | undefined => {
        if (serverGeneration !== this.serverGeneration) return "not-running";
        if (this.lastAppServerActivityAt !== idleSince) return "app-server-activity";
        return blocker(false);
      };
      let stillBlocked = late();
      if (!stillBlocked) {
        stillBlocked = (await this.listTurnsBlockingProcessStop()).length > 0
          ? "codex-active-thread"
          : late();
      }
      if (stillBlocked === "not-running") return { kind: "not-running" };
      if (stillBlocked) return { kind: "busy", blocker: stillBlocked };

      await this.closeConnection();
      const stop = this.transport.takeLastStopReport?.();
      const record = {
        at: this.now(),
        reasons,
        pid: sample.pid,
        uptimeMs: sample.uptimeMs,
        idleMs: this.now() - idleSince,
        ...(sample.childProcessCount !== undefined
          ? { childProcessCount: sample.childProcessCount }
          : {}),
        ...(sample.openFdCount !== undefined ? { openFdCount: sample.openFdCount } : {}),
        ...(sample.ownRssBytes !== undefined ? { ownRssBytes: sample.ownRssBytes } : {}),
        ...(stop ? { orphansReaped: stop.orphansReaped } : {}),
      };
      this.host.logger.info("Codex app server recycled while idle", record);
      return { kind: "recycled", record };
    });
  }

  /**
   * The file this app server was launched from, with the version it reported,
   * while it runs. A generation pool compares it with what a launch would use
   * now (`decideCodexInstallationChange`). It never starts Codex.
   */
  readAppServerExecutable(): CodexExecutableIdentity | undefined {
    if (!this.initialized || this.pendingCloses > 0 || this.retired) return undefined;
    const executable = this.transport.getProcessInfo?.()?.executable;
    if (!executable) return undefined;
    const version = codexVersionFromUserAgent(this.initializeResult?.userAgent) ?? executable.version;
    return { ...executable, ...(version ? { version } : {}) };
  }

  /**
   * Whether this client has a Codex process running or starting. A selection
   * change replaces such a process with a new generation; one with none just
   * starts the new selection on its next request. It never starts Codex.
   */
  hasAppServerProcess(): boolean {
    return (this.initialized || this.initializationPromise !== null)
      && this.pendingCloses === 0
      && !this.retired;
  }

  /**
   * Whether the thread has work only this process can finish: a turn, an
   * unanswered request from Codex, a helper turn, a voice session, or a
   * first turn whose history exists only here. The owner adds the work it
   * tracks (queued input, background terminals, reviews).
   */
  threadDependsOnAppServer(threadId: string): boolean {
    return this.threadKeepsSubscription(threadId);
  }

  /**
   * Another app server generation now serves this thread. End this
   * connection's subscription so this process sends nothing more for it and
   * Codex can unload it here. Best effort: a stopped or retired process holds
   * nothing, and work that arrived in the meantime keeps the subscription.
   */
  async releaseThread(threadId: string): Promise<boolean> {
    if (!this.initialized || this.pendingCloses > 0 || this.retired) return false;
    const serverGeneration = this.serverGeneration;
    return await this.runLifecycle(async () => {
      if (!this.initialized || serverGeneration !== this.serverGeneration
        || !this.subscribedThreads.has(threadId)
        || this.threadKeepsSubscription(threadId)) {
        return false;
      }
      this.subscribedThreads.delete(threadId);
      this.keptSubAgentThreads.delete(threadId);
      this.noteThreadUnloaded(threadId);
      if (this.threadUnsubscribeUnsupported) return false;
      try {
        await this.rawConnection.request(
          "thread/unsubscribe",
          { threadId },
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        );
        return true;
      } catch (error) {
        if (isMethodUnavailableError(error, "thread/unsubscribe")) this.threadUnsubscribeUnsupported = true;
        else this.host.logger.warn("Codex thread release from a replaced app server failed", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    });
  }

  /**
   * Stop this app server for good once nothing depends on it, after a newer
   * generation replaced it. Busy means a turn, request, helper turn, voice
   * session or unstarted first turn here, an in-flight RPC, owner work on a
   * thread it has loaded (`isThreadBusy`), or Codex reporting a thread of this
   * process active. The last two are checked again under the lifecycle
   * barrier, where no new RPC can start. A retired client refuses to start
   * Codex again, so a late caller cannot revive an obsolete installation.
   */
  async retireAppServerWhenIdle(params: {
    isThreadBusy: (threadId: string) => boolean;
    /** The caller's own work on this process, such as calls not yet admitted. */
    blocker?: () => string | undefined;
  }): Promise<CodexAppServerRetirementOutcome> {
    if (this.retired) return { kind: "retired" };
    const blocker = (includeRequests: boolean): string | undefined => {
      if (this.initializationPromise && !this.initialized) return "starting";
      const owner = params.blocker?.();
      if (owner) return owner;
      const local = this.appServerRecycleBlocker(includeRequests);
      if (local && local !== "not-running") return local;
      if (this.pendingHelperThreadStarts.size > 0 || this.helperTurnWaiters.size > 0) return "helper-turn";
      for (const threadId of this.subscribedThreads.keys()) {
        if (params.isThreadBusy(threadId)) return "registry-work";
      }
      return undefined;
    };
    const early = blocker(true);
    if (early) return { kind: "busy", blocker: early };
    try {
      return await this.runLifecycle<CodexAppServerRetirementOutcome>(async () => {
        if (this.retired) return { kind: "retired" };
        let late = blocker(false);
        if (!late && this.initialized && this.pendingCloses === 0) {
          late = (await this.listTurnsBlockingProcessStop()).length > 0
            ? "codex-active-thread"
            : blocker(false);
        }
        if (late) return { kind: "busy", blocker: late };
        this.retired = true;
        const info = this.transport.getProcessInfo?.();
        await this.closeConnection();
        this.host.logger.info("replaced Codex app server retired", {
          ...(info ? { pid: info.pid, uptimeMs: Math.max(0, this.now() - info.startedAt) } : {}),
        });
        return { kind: "retired" };
      });
    } catch (error) {
      this.host.logger.warn("replaced Codex app server retirement check failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: "busy", blocker: "error" };
    }
  }

  /**
   * Inspects the accepted-turn silent-hang watchdog without side effects.
   * Never starts Codex and never interrupts active turns.
   */
  inspectAppServerSilentWatchdog(params: { timeoutMs: number }): CodexSilentWatchdogDecision {
    if (!this.initialized || this.pendingCloses > 0 || this.retired || this.restartStatus.stopped) {
      return { kind: "healthy" };
    }
    return evaluateCodexSilentWatchdog({
      state: this.silentWatchdog,
      now: this.now(),
      timeoutMs: params.timeoutMs,
    });
  }

  /**
   * Closes a Codex app server that is still silently hung after accepting one
   * or more turns, failing those hung turns cleanly so they do not stay stuck
   * indefinitely. Re-evaluates the watchdog right before closing so any turn
   * that resumed activity in the meantime stays untouched.
   */
  async retireHungAppServer(params: {
    timeoutMs: number;
    markRetired?: boolean;
  }): Promise<{ kind: "retired"; hungTurns: number } | { kind: "healthy" }> {
    const decision = this.inspectAppServerSilentWatchdog({ timeoutMs: params.timeoutMs });
    if (decision.kind !== "silent-hang") return { kind: "healthy" };
    const info = this.transport.getProcessInfo?.();
    const hungTurnMap = new Map<string, string>();
    for (const hung of decision.hungTurns) {
      hungTurnMap.set(hung.threadId, hung.turnId);
    }
    for (const [threadId, turnId] of this.runningTurnIdsByThread) {
      if (!hungTurnMap.has(threadId)) hungTurnMap.set(threadId, turnId);
    }
    const failedTurns = [...hungTurnMap];
    if (params.markRetired) this.retired = true;
    this.host.logger.warn("Codex app server silently hung after accepting turn; recycling", {
      ...(info ? { pid: info.pid, uptimeMs: Math.max(0, this.now() - info.startedAt) } : {}),
      silentMs: decision.silentMs,
      hungTurns: failedTurns.length,
    });
    await this.closeConnection();
    await this.failRunningTurns(failedTurns, CODEX_APP_SERVER_SILENT_HANG_MESSAGE);
    return { kind: "retired", hungTurns: failedTurns.length };
  }

  /** Work on this process that a stop would cut short, by name. */
  private appServerRecycleBlocker(includeRequests: boolean): string | undefined {
    if (!this.initialized || this.pendingCloses > 0 || this.restartStatus.stopped) {
      return "not-running";
    }
    if (this.runningTurnIdsByThread.size > 0) return "running-turn";
    if (this.pendingServerRequests > 0) return "pending-server-request";
    if (this.helperThreadIds.size > 0
      || this.pendingHelperThreadStarts.size > 0
      || this.helperTurnWaiters.size > 0) {
      return "helper-turn";
    }
    if (this.ownedRealtimeThreads.size > 0 || this.directorWorkers.size > 0) return "realtime-session";
    // Its history exists only in this process until the first turn starts.
    if (this.threadsAwaitingFirstTurn.size > 0) return "thread-awaiting-first-turn";
    if (includeRequests && this.activeRequests.size > 0) return "in-flight-request";
    return undefined;
  }

  private setRestartStatus(status: CodexAppServerRestartStatus): void {
    if (!status.stopped && !this.restartStatus.stopped) return;
    this.restartStatus = status;
    for (const listener of this.restartStatusListeners) {
      try {
        listener(status);
      } catch (error) {
        this.host.logger.warn("Codex restart status listener failed", { error: String(error) });
      }
    }
  }

  private async waitForRestartBackoff(): Promise<void> {
    const delayMs = this.restartPolicy.remainingDelayMs();
    if (delayMs <= 0) return;
    this.host.logger.info("waiting to restart Codex app server", { delayMs });
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (this.cancelRestartBackoff === finish) this.cancelRestartBackoff = undefined;
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      this.cancelRestartBackoff = finish;
    });
  }

  /** An inline review can finish its exit item before the corresponding answer.
   * Keep that copy at the owner until the root turn settles. */
  private reconcileLiveReview(method: string, params: unknown): {
    params: unknown;
    exits: AppServerNotification[];
  } | null | undefined {
    const record = asRecord(params);
    if (!record) return;
    if (method === "thread/closed" || (method === "thread/status/changed" && readThreadStatus(record) === "notLoaded")) {
      const { threadId } = extractRequestMetadata(record);
      if (threadId) this.liveReviewCopies.delete(threadId);
      return;
    }
    const item = asRecord(record.item);
    const exit = item?.type === "exitedReviewMode";
    const completedItem = method === "item/completed";
    const decision = completedItem && hasTypedAnswerDecision(item) && readAnswerDisplay(item.moderation);
    const terminal = method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled";
    if (!terminal && !decision && !(exit && (method === "item/started" || completedItem))) return;
    if (exit && method === "item/started") return null;

    const { threadId, turnId } = extractRequestMetadata(record);
    if (!threadId || !turnId) return exit ? null : undefined;
    const turn = asRecord(record.turn);
    const root = pickString(turn ?? {}, ["rootTurnId", "root_turn_id"])
      ?? this.turnRoots.get(`${threadId}:${turnId}`) ?? turnId;
    let roots = this.liveReviewCopies.get(threadId);
    let state = roots?.get(root);
    if (!terminal && item && typeof item.id === "string") {
      if (!roots) {
        roots = new Map();
        this.liveReviewCopies.set(threadId, roots);
      }
      if (!state) {
        state = { answers: new Map(), exits: new Map() };
        roots.set(root, state);
      }
      if (exit) state.exits.set(item.id, record);
      else state.answers.set(item.id, item);
      return exit ? null : undefined;
    }
    if (!terminal || !state || !roots) return exit ? null : undefined;
    if (turnId === root) {
      roots.delete(root);
      if (!roots.size) this.liveReviewCopies.delete(threadId);
    }
    const pending = turnId === root ? [...state.exits.values()] : [];
    if (!pending.length && !(Array.isArray(turn?.items) && turn.items.some((value) => {
      const item = asRecord(value);
      return item && normalizeReviewEventItem(item)?.event === "exitedreviewmode";
    }))) return;
    // 0.174 can omit the exit or an earlier completed item from the terminal
    // snapshot. Project all three sources together, then emit only the original rows.
    const [snapshot, , projected] = reconcileAnswerCopies([
      { ...turn, rootTurnId: root },
      { rootTurnId: root, items: [...state.answers.values()] },
      { rootTurnId: root, items: pending.map((entry) => entry.item) },
    ]);
    const items = projected!.items as unknown[];
    return {
      params: turn ? { ...record, turn: snapshot } : record,
      exits: pending.map((entry, index) => normalizeServerNotification("item/completed",
        { ...entry, item: items[index] }, this.liveMessageMetadata, this.liveToolStarts, true)),
    };
  }

  private async closeConnection(): Promise<void> {
    this.resetConnectionState(new Error("codex app server client closed"));
    await this.stopTransport();
  }

  private resetConnectionState(helperTurnError: Error): void {
    for (const listener of this.realtimeDisconnectListeners) listener();
    this.initialized = false;
    this.tokenMiserActivationNegotiated = false;
    this.runningTurnIdsByThread.clear();
    this.silentWatchdog = INITIAL_CODEX_SILENT_WATCHDOG_STATE;
    this.guardianDenialLimitsByThread.clear();
    this.liveUsageSnapshots.clear();
    this.liveMessageMetadata.clear();
    this.liveToolStarts.clear();
    this.liveReviewCopies.clear();
    this.initializationPromise = null;
    this.initializeResult = null;
    this.holdProvisionalAgentText = true;
    this.threadGoalSupport = "unknown";
    this.modelCatalog = [];
    this.persistentCatalogIndex = undefined;
    this.admittedCatalogRead = undefined;
    this.hasReadModelCatalog = false;
    this.warnedHelperGlobalInstructionSource = false;
    this.rejectHelperTurnWaiters(helperTurnError);
    this.invalidateThreadListings();
    this.threadListTextCache.clear();
    this.freshNativeVoiceThreads.clear();
    this.admittedNativeVoiceThreads.clear();
    this.ownedRealtimeThreads.clear();
    this.threadsAwaitingFirstTurn.clear();
    this.pendingFirstTurnThreadResults.clear();
    this.factoryConfiguredThreads.clear();
    this.pendingFirstTurnShellEnvironments.clear();
    this.recordedThreadNames.clear();
    this.pendingThreadNameEchoes.clear();
    // A new process has loaded nothing; operations replay their own resume,
    // keyed on the server generation, so unload counts can start over.
    this.subscribedThreads.clear();
    this.keptSubAgentThreads.clear();
    this.threadUnloadGenerations.clear();
    for (const threadId of this.directorWorkers.keys()) {
      rememberBoundedMap(this.retiredDirectorWorkers, threadId, true, 256);
    }
    this.directorWorkers.clear();
    this.helperThreadIds.clear();
    this.retiredHelperThreadIds.clear();
    this.helperThreadToolHandlers.clear();
    this.helperToolTurnThreadIds.clear();
    this.completedHelperTurnResults.clear();
    this.mcpStartupStatusByContext.clear();
    this.helperTurnTitleObjects.clear();
    this.helperTurnTokenUsage.clear();
    this.helperThreadPredicates.clear();
    // Whether closed or exited, the process's turns are over; a recovery
    // waiting on them re-checks.
    this.noteLiveTurnActivity();
  }

  /**
   * Records a denial-limit warning, and returns it when the turn it named
   * completes. A later turn on the thread clears an unused warning.
   */
  private takeGuardianDenialLimitMessage(
    method: string,
    params: unknown,
  ): string | undefined {
    if (method !== "guardianWarning" && method !== "turn/started"
      && method !== "turn/completed" && method !== "thread/closed") {
      return undefined;
    }
    const record = asRecord(params) ?? {};
    const threadId = pickString(record, ["threadId", "thread_id"]);
    if (!threadId) return undefined;
    if (method === "guardianWarning") {
      if (typeof record.message === "string" && isGuardianDenialLimitWarning(record.message)) {
        const turnId = this.runningTurnIdsByThread.get(threadId);
        this.guardianDenialLimitsByThread.set(threadId, {
          message: record.message,
          ...(turnId ? { turnId } : {}),
        });
      }
      return undefined;
    }
    const pending = this.guardianDenialLimitsByThread.get(threadId);
    if (!pending) return undefined;
    this.guardianDenialLimitsByThread.delete(threadId);
    if (method !== "turn/completed") return undefined;
    const turnId = pickString(asRecord(record.turn) ?? {}, ["id"]);
    return !pending.turnId || !turnId || pending.turnId === turnId
      ? pending.message
      : undefined;
  }

  private noteLiveTurnActivity(): void {
    this.liveTurnActivitySequence += 1;
    const waiters = [...this.liveTurnActivityWaiters];
    this.liveTurnActivityWaiters.clear();
    for (const wake of waiters) wake();
  }

  private waitForLiveTurnActivity(sinceSequence: number): Promise<void> {
    if (this.liveTurnActivitySequence !== sinceSequence) return Promise.resolve();
    return new Promise((resolve) => this.liveTurnActivityWaiters.add(resolve));
  }

  /**
   * Turns that stopping this app-server process would kill. Call only inside
   * `runLifecycle`, after admitted RPCs have drained, so no new turn can start
   * between this answer and the stop.
   *
   * Codex is the authority for what is running: `thread/read` reports a loaded
   * thread `active` while a turn runs or waits on approval. A turn this client
   * saw start, or a helper turn in flight, still counts while its thread stays
   * loaded, because `turn/started` and `turn/completed` race the RPC responses
   * and a stop would drop a terminal still queued on stdout. A tracked turn on
   * a thread the process no longer has loaded died with an earlier process.
   */
  private async listTurnsBlockingProcessStop(): Promise<CodexRecoveryBlockingTurn[]> {
    const tracked = new Map<string, CodexRecoveryBlockingTurn>();
    for (const [threadId, turnId] of this.runningTurnIdsByThread) {
      tracked.set(threadId, { threadId, turnId });
    }
    for (const threadId of this.helperThreadIds) {
      if (!tracked.has(threadId)) tracked.set(threadId, { threadId });
    }
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const loadedThreadIds: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    do {
      let page: unknown;
      try {
        page = await this.rawConnection.request(
          "thread/loaded/list",
          cursor ? { cursor } : {},
          timeoutMs,
        );
      } catch (error) {
        // An app-server without the method cannot report status; the turns
        // this client tracks are then the only evidence available.
        if (isMethodUnavailableError(error, "thread/loaded/list")) {
          return [...tracked.values()];
        }
        throw error;
      }
      const record = asRecord(page);
      const data = Array.isArray(record?.data) ? record.data : [];
      loadedThreadIds.push(
        ...data.filter((entry): entry is string => typeof entry === "string"),
      );
      const nextCursor = typeof record?.nextCursor === "string" ? record.nextCursor : null;
      cursor = nextCursor && !seenCursors.has(nextCursor) ? nextCursor : null;
      if (cursor) seenCursors.add(cursor);
    } while (cursor);

    const blocking: CodexRecoveryBlockingTurn[] = [];
    for (const threadId of new Set(loadedThreadIds)) {
      const trackedTurn = tracked.get(threadId);
      if (trackedTurn) {
        blocking.push(trackedTurn);
        continue;
      }
      let result: unknown;
      try {
        result = await this.rawConnection.request(
          "thread/read",
          { threadId, includeTurns: false },
          timeoutMs,
        );
      } catch (error) {
        // Unloaded between the two requests: nothing of it can still run.
        if (/not (found|loaded)/i.test(error instanceof Error ? error.message : String(error))) {
          continue;
        }
        throw error;
      }
      const status = asRecord(asRecord(asRecord(result)?.thread)?.status);
      if (status?.type === "active") blocking.push({ threadId });
    }
    return blocking;
  }

  private stopTransport(): Promise<void> {
    if (this.transportClosePromise) return this.transportClosePromise;
    const stopped = this.rawConnection.close();
    this.transportClosePromise = stopped;
    void stopped.finally(() => {
      if (this.transportClosePromise === stopped) this.transportClosePromise = null;
    }).catch(() => undefined);
    return stopped;
  }

  /**
   * Repairs the protocol-identified rollout, which requires stopping this
   * app-server process: it owns this thread's live writer, and Codex unloads an
   * unsubscribed thread (closing its writer) only after an idle delay — a
   * fixed 30 minutes in 0.153. A stopped stdio app-server sends no terminal
   * for the turns it was running, so the stop waits until no turn runs here.
   * `onWaitingForTurns` hears which turns it is waiting for, each time that
   * set changes.
   */
  async recoverInvalidPersistedResponseMessageIds(params: {
    failureMessage: string;
    forkLineageThreadIds?: string[];
    onWaitingForTurns?: (
      turns: CodexRecoveryBlockingTurn[],
    ) => void | Promise<void>;
    /** Abandons the repair while it waits; never after Codex is stopped. */
    signal?: AbortSignal;
    threadId: string;
  }): Promise<CodexInvalidResponseMessageIdRecoveryResult> {
    if (!this.host.invalidResponseMessageIdRecovery?.isFailure(params.failureMessage)) {
      throw new Error(
        "Codex persisted-message-ID recovery requires the exact invalid ID prefix failure",
      );
    }
    if (this.pendingCloses > 0) throw new Error("codex app server client closed");
    const generation = this.closeGeneration;
    const assertNotClosed = () => {
      if (generation !== this.closeGeneration) {
        throw new Error("Codex history recovery cancelled because the client was closed");
      }
    };
    const assertNotAbandoned = () => {
      assertNotClosed();
      if (params.signal?.aborted) {
        throw new Error("Codex history recovery was abandoned while waiting for running turns");
      }
    };
    const abandoned = params.signal
      ? new Promise<void>((resolve) => {
          params.signal!.addEventListener("abort", () => resolve(), { once: true });
        })
      : undefined;
    let reportedWaitKey: string | undefined;
    while (true) {
      assertNotAbandoned();
      const attempt = await this.attemptInvalidIdRecovery(params, assertNotClosed);
      if ("recovered" in attempt) return attempt.recovered;
      // Other threads keep running while this waits: the lifecycle barrier is
      // released, so their RPCs, approvals, and terminals flow normally.
      const waitKey = attempt.blockingTurns
        .map((turn) => `${turn.threadId}:${turn.turnId ?? ""}`)
        .sort()
        .join("\n");
      if (waitKey !== reportedWaitKey) {
        reportedWaitKey = waitKey;
        this.host.logger.warn("Codex history recovery is waiting for running turns", {
          blockingThreadIds: attempt.blockingTurns.map((turn) => turn.threadId),
          threadId: params.threadId,
        });
        await params.onWaitingForTurns?.(attempt.blockingTurns);
      }
      const activity = this.waitForLiveTurnActivity(attempt.activitySequence);
      await (abandoned ? Promise.race([activity, abandoned]) : activity);
    }
  }

  private async attemptInvalidIdRecovery(
    params: {
      failureMessage: string;
      forkLineageThreadIds?: string[];
      threadId: string;
    },
    assertNotClosed: () => void,
  ): Promise<
    | { recovered: CodexInvalidResponseMessageIdRecoveryResult }
    | { activitySequence: number; blockingTurns: CodexRecoveryBlockingTurn[] }
  > {
    return await this.runLifecycle(async () => {
      assertNotClosed();
      await this.initializeConnection();
      // Read the sequence first: a turn that ends during the check below
      // bumps it, and the wait then re-checks at once instead of sleeping.
      const activitySequence = this.liveTurnActivitySequence;
      const blockingTurns = await this.listTurnsBlockingProcessStop();
      if (blockingTurns.length > 0) {
        return { activitySequence, blockingTurns };
      }
      // Codex thread/list searchTerm is title/content search, not an ID lookup.
      // Walk this profile-scoped app-server's protocol listing and select the
      // exact ID locally so legacy threads in alternate CODEX_HOME profiles are
      // resolved without guessing at Codex-owned storage paths.
      const matchingThreads = (
        await requestThreadListPages({
          listingDiagnostics: this.host.listingDiagnostics,
          logger: this.host.logger,
          textCache: this.threadListTextCache,
          archived: false,
          client: this.rawConnection,
          requestTimeoutMs:
            this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        })
      ).threads.filter((thread) => thread.id === params.threadId);
      if (matchingThreads.length !== 1) {
        throw new Error(
          `Codex recovery expected one protocol path for thread ${params.threadId}; found ${matchingThreads.length}`,
        );
      }
      const rolloutPath = matchingThreads[0]!.path?.trim();
      if (!rolloutPath) {
        throw new Error(
          `Codex App Server did not provide a persisted session path for thread ${params.threadId}`,
        );
      }

      const env = this.options.resolveEnv
        ? await this.options.resolveEnv()
        : this.options.env ?? process.env;
      const codexHome = path.resolve(
        extractStringProperty(this.initializeResult, "codexHome", "codex_home")
        || env.CODEX_HOME?.trim()
        || path.join(homedir(), ".codex"),
      );

      // The Codex app-server process is the only writer for this profile. Stop
      // it and wait for process exit before the narrowly authorized repair so
      // no in-memory writer can race the atomic replacement.
      assertNotClosed();
      await this.closeConnection();
      assertNotClosed();
      let recoveryResult: CodexInvalidResponseMessageIdRecoveryResult | undefined;
      let recoveryError: unknown;
      try {
        recoveryResult = await this.host.invalidResponseMessageIdRecovery!.repair({
          codexHome,
          forkLineageThreadIds: params.forkLineageThreadIds,
          rolloutPath,
          threadId: params.threadId,
        });
      } catch (error) {
        recoveryError = error;
      }

      assertNotClosed();
      try {
        await this.initializeConnection();
      } catch (restartError) {
        if (recoveryError) {
          throw new AggregateError(
            [recoveryError, restartError],
            `Codex history recovery and app-server restart both failed for thread ${params.threadId}`,
            { cause: restartError },
          );
        }
        throw restartError;
      }
      if (recoveryError) {
        throw recoveryError;
      }

      const [, resumePayload] = await this.withThreadResumeSettings([
        "thread/resume",
        { threadId: params.threadId, excludeTurns: true } satisfies CodexThreadResumeParams,
      ]);
      assertNotClosed();
      await requestWithFallbacks({
        client: this.rawConnection,
        methods: ["thread/resume"],
        payloads: [resumePayload],
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      });
      return { recovered: recoveryResult! };
    });
  }

  /**
   * Private subscription on this App Server generation. Only the returned
   * handle can issue realtime and retirement RPCs for this ephemeral thread.
   */
  async startDirectorWorker(
    params: Pick<Parameters<CodexAppServerClient["startThread"]>[0],
      "cwd" | "model" | "reasoningEffort" | "serviceTier"
      | "approvalPolicy" | "approvalsReviewer" | "sandbox" | "dynamicTools"
      | "defaultModeRequestUserInput" | "developerInstructions"> & {
        /** No shell, files or web: the worker can only call `dynamicTools`. */
        toolsOnly?: boolean;
      },
    handlers: DirectorWorkerHandlers,
  ) {
    await this.ensureInitialized();
    const generation = this.serverGeneration;
    const closeGeneration = this.closeGeneration;
    const connected = () => this.initialized && generation === this.serverGeneration
      && closeGeneration === this.closeGeneration && this.pendingCloses === 0;
    const servers = await this.readConfiguredMcpServerNames({ cwd: params.cwd });
    if (!connected()) throw new Error("Voice backend disconnected.");
    const worker = { ...handlers, unloaded: false };
    const { toolsOnly, ...startParams } = params;
    const result = await this.startHelperThread({
      client: this.connection,
      methods: ["thread/start"],
      payloads: [buildThreadStartPayload({
        ...startParams,
        ...(toolsOnly ? { environments: [] } : {}),
        ephemeral: true,
        config: buildCodexHelperConfig({
          thread_unload_delay_secs: 0,
          project_doc_max_bytes: 0,
          ...(toolsOnly ? { web_search: "disabled" } : {}),
          ...(params.reasoningEffort ? { model_reasoning_effort: params.reasoningEffort } : {}),
          features: {
            multi_agent: false, multi_agent_v2: false, enable_fanout: false,
            apps: false, plugins: false, memories: false,
            ...(toolsOnly ? { image_generation: false, standalone_web_search: false } : {}),
          },
        }, servers),
      }, this.getProtocolCompatibility())],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    }, (threadId) => {
      if (connected()) {
        this.subscribedThreads.delete(threadId);
        this.directorWorkers.set(threadId, worker);
      }
    }, this.pendingDirectorWorkerStarts);
    const threadId = extractThreadIdFromValue(result);
    if (!threadId || !connected()) throw new Error("Could not load the Director voice worker.");
    const owned = () => connected() && this.directorWorkers.get(threadId) === worker && !worker.unloaded;
    const request = (method: string, payload: unknown, timeoutMs: number) => {
      if (!owned()) throw new Error("Director voice worker disconnected.");
      return this.requestWhenAvailable(method, payload, timeoutMs);
    };
    let unsubscribed = false;
    const retire = async () => {
      let unloadDeadline = this.now() + 10_000;
      // Check provider state even when a terminal or thread/closed notice
      // went missing. The stop receipt alone only closes realtime.
      while (owned()) {
        const result = await request("thread/read", { threadId, includeTurns: false }, 10_000)
          .catch((error: unknown) => {
            if (isThreadNotFoundError(error)) worker.unloaded = true;
            if (owned()) throw error;
          });
        if (!owned()) break;
        if (!unsubscribed) {
          const status = readThreadStatus(result);
          const rawStatus = asRecord(asRecord(asRecord(result)?.thread)?.status)?.type;
          if (status === "idle" || status === "notLoaded" || rawStatus === "systemError") {
            handlers.idle();
            if (!this.pendingServerRequestsByThread.has(threadId)) {
              await request("thread/unsubscribe", { threadId }, 10_000)
                .catch((error: unknown) => { if (owned()) throw error; });
              unsubscribed = true;
              unloadDeadline = this.now() + 10_000;
            }
          } else if (status !== "active") {
            throw new Error("Could not confirm the Director voice worker is idle.");
          }
        }
        if (owned()) {
          if (unsubscribed && this.now() >= unloadDeadline) throw new Error("Codex has not unloaded the Director voice worker yet.");
          await new Promise<void>((resolve) => setTimeout(resolve, 500));
        }
      }
      this.directorWorkers.delete(threadId);
      this.subscribedThreads.delete(threadId);
      this.keptSubAgentThreads.delete(threadId);
      this.ownedRealtimeThreads.delete(threadId);
      this.mcpStartupStatusByContext.delete(`thread:${threadId}`);
      rememberBoundedMap(this.retiredDirectorWorkers, threadId, true, 256);
    };
    const thread = asRecord(asRecord(result)?.thread);
    if (thread?.ephemeral !== true || thread.path) {
      await retire();
      throw new Error("Codex did not confirm an ephemeral Director voice worker.");
    }
    // An older Codex ignores the empty list and gives the worker this machine.
    if (toolsOnly && !(Array.isArray(thread.environments) && thread.environments.length === 0)) {
      await retire();
      throw new DirectorWorkerIsolationError();
    }
    return {
      threadId,
      start: async (params: ThreadRealtimeStartParams) => {
        this.ownedRealtimeThreads.add(threadId);
        await request("thread/realtime/start", { ...params, threadId }, 20_000);
      },
      stop: async () => {
        if (owned()) {
          await request("thread/realtime/stop", { threadId }, 10_000)
            .catch((error: unknown) => { if (owned()) throw error; });
        }
        this.ownedRealtimeThreads.delete(threadId);
      },
      text: async (_threadId: string, text: string, role: ThreadRealtimeAppendTextParams["role"] = "user") => {
        await request("thread/realtime/appendText", { threadId, text, role } satisfies ThreadRealtimeAppendTextParams, 10_000);
      },
      /** Asks the live voice to say this. It may use other words, so read its transcript. */
      speak: async (text: string) => {
        await request("thread/realtime/appendSpeech", { threadId, text } satisfies ThreadRealtimeAppendSpeechParams, 10_000);
      },
      onEvent: (listener: (event: NativeVoiceNotification) => void) => this.onRealtimeEvent(listener, threadId),
      onDisconnect: (listener: () => void) => {
        if (!owned()) queueMicrotask(listener);
        return this.onRealtimeDisconnect(listener, threadId);
      },
      retire,
    };
  }

  onRealtimeEvent(listener: (event: NativeVoiceNotification) => void, _threadId?: string): () => void {
    this.realtimeListeners.add(listener);
    return () => { this.realtimeListeners.delete(listener); };
  }

  onRealtimeDisconnect(listener: () => void, _threadId?: string): () => void {
    this.realtimeDisconnectListeners.add(listener);
    return () => { this.realtimeDisconnectListeners.delete(listener); };
  }

  async startRealtime(params: ThreadRealtimeStartParams): Promise<void> {
    await this.ensureInitialized();
    this.ownedRealtimeThreads.add(params.threadId);
    try {
      await this.connection.request("thread/realtime/start", params, 20_000);
    } catch (error) {
      this.ownedRealtimeThreads.delete(params.threadId);
      throw error;
    }
  }

  async stopRealtime(threadId: string): Promise<void> {
    // Never restart a disconnected backend merely to stop voice.
    if (!this.initialized || this.pendingCloses > 0) return;
    await this.connection.request("thread/realtime/stop", { threadId }, 10_000);
    this.ownedRealtimeThreads.delete(threadId);
  }

  async appendRealtimeText(threadId: string, text: string, role: ThreadRealtimeAppendTextParams["role"] = "user"): Promise<void> {
    if (!this.initialized || this.pendingCloses > 0) throw new Error("Voice backend disconnected.");
    await this.connection.request("thread/realtime/appendText", { threadId, text, role } satisfies ThreadRealtimeAppendTextParams, 10_000);
  }

  onNotification(
    listener: (notification: AppServerNotification) => void | Promise<void>
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onRequest(
    listener: (
      request: AppServerPendingRequestNotification
    ) => Promise<unknown> | unknown
  ): () => void {
    this.requestListeners.add(listener);
    return () => {
      this.requestListeners.delete(listener);
    };
  }

  async getInitializeResult(): Promise<InitializeResult> {
    await this.ensureInitialized();
    return this.initializeResult ?? {};
  }

  async readThreadGoal(params: ThreadGoalGetParams): Promise<ThreadGoalView | null | undefined> {
    const initialization = asRecord(await this.getInitializeResult());
    const methods = initialization?.methods;
    const knownMethods = Array.isArray(methods)
      ? CODEX_GOAL_METHODS.every((method) => methods.includes(method))
      : this.getProtocolCompatibility().supportsThreadGoals;
    if (!knownMethods || this.threadGoalSupport === "unavailable") {
      return undefined;
    }
    let result: unknown;
    try {
      // Stock app-server does not advertise methods in initialize. Read the
      // stable goal endpoint itself without resuming or starting the thread.
      result = await this.connection.request("thread/goal/get", params, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (!isMethodUnavailableError(error, "thread/goal/get")
        && !(error instanceof Error && error.message.includes("goals feature is disabled"))) throw error;
      this.threadGoalSupport = "unavailable";
      return undefined;
    }
    const goal = asRecord(result)?.goal;
    const decoded = goal === null ? null : decodeThreadGoal(goal, params.threadId);
    this.threadGoalSupport = "available";
    return decoded;
  }

  async setThreadGoal(params: Omit<ThreadGoalSetParams, "origin">): Promise<ThreadGoalView> {
    await this.ensureInitialized();
    const payload: ThreadGoalSetParams = { ...params, origin: "user" };
    const result = await this.connection.request("thread/goal/set", payload, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    return decodeThreadGoal(asRecord(result)?.goal, params.threadId);
  }

  async clearThreadGoal(params: Omit<ThreadGoalClearParams, "origin">): Promise<boolean> {
    await this.ensureInitialized();
    const payload: ThreadGoalClearParams = { ...params, origin: "user" };
    const result = asRecord(await this.connection.request("thread/goal/clear", payload, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    if (typeof result?.cleared !== "boolean") throw new Error("Codex returned an invalid goal clearance.");
    return result.cleared;
  }

  isTokenMiserActivationNegotiated(): boolean {
    return this.initialized
      && this.pendingCloses === 0
      && this.tokenMiserActivationNegotiated;
  }

  async readServerCapabilities(): Promise<CodexServerCapabilities> {
    await this.ensureInitialized();
    const result = asRecord(
      await this.connection.request(
        "server/capabilities/read",
        {},
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ),
    );
    const outputReducer = asRecord(result?.codeModeOutputReducer);
    const actionableState = asRecord(outputReducer?.actionableState);
    const protocolVersion = outputReducer?.protocolVersion;
    const continuationGuidanceVersion =
      outputReducer?.continuationGuidanceVersion;
    const hasParentIntentContract =
      outputReducer?.intentContextVersion === 1
      && outputReducer.reducerRequestField === "parent_intent"
      && outputReducer.postToolUseField === "parent_intent";
    const grouping = asRecord(outputReducer?.postToolUseGrouping);
    const modelGuidance = asRecord(outputReducer?.modelGuidance);
    const exactOutput = asRecord(outputReducer?.postToolUseExactOutput);
    const deferredCompletion = asRecord(outputReducer?.deferredCompletion);
    const managedTokenMiser = asRecord(result?.pwrdrvrTokenMiser);
    const hasManagedTokenMiserActivationTransport =
      managedTokenMiser?.version === 1
      && managedTokenMiser.identity === "pwrdrvr.pwragent.token-miser"
      && managedTokenMiser.initializeCapabilityField === "pwrdrvrTokenMiser"
      && managedTokenMiser.threadStartField === "pwrdrvrTokenMiser"
      && managedTokenMiser.threadResumeField === "pwrdrvrTokenMiser"
      && managedTokenMiser.descriptorEnvironmentVariable
        === "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH"
      && managedTokenMiser.descriptorVersion === 1;
    const dynamicToolsResumeField =
      outputReducer?.dynamicToolsResumeField === "dynamicTools"
        ? "dynamicTools"
        : undefined;

    const managedCapability = hasManagedTokenMiserActivationTransport
      ? {
          pwrdrvrTokenMiser: {
            version: 1 as const,
            identity: "pwrdrvr.pwragent.token-miser" as const,
            initializeCapabilityField: "pwrdrvrTokenMiser" as const,
            threadStartField: "pwrdrvrTokenMiser" as const,
            threadResumeField: "pwrdrvrTokenMiser" as const,
            descriptorEnvironmentVariable:
              "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH" as const,
            descriptorVersion: 1 as const,
            ...(managedTokenMiser.codeModeNestedPostToolUse === false
              ? { codeModeNestedPostToolUse: false as const }
              : {}),
          },
        }
      : {};

    return typeof protocolVersion === "number"
      ? {
          ...managedCapability,
          codeModeOutputReducer: {
            ...(actionableState?.version === 1
              && actionableState.reducerRequestField === "actionable_state"
              && actionableState.reducerResponseField === "actionable_state"
              && actionableState.modelOutputTag === "codex_actionable_state"
              ? {
                  actionableState: {
                    version: 1 as const,
                    reducerRequestField: "actionable_state" as const,
                    reducerResponseField: "actionable_state" as const,
                    modelOutputTag: "codex_actionable_state" as const,
                  },
                }
              : {}),
            ...(typeof continuationGuidanceVersion === "number"
              ? { continuationGuidanceVersion }
              : {}),
            ...(deferredCompletion?.version === 1
              && deferredCompletion.terminalOnly === true
              && deferredCompletion.preservesOriginalCallId === true
              && deferredCompletion.preservesCellId === true
              && deferredCompletion.waitToolName === "wait"
              ? {
                  deferredCompletion: {
                    version: 1 as const,
                    terminalOnly: true as const,
                    preservesOriginalCallId: true as const,
                    preservesCellId: true as const,
                    waitToolName: "wait" as const,
                  },
                }
              : {}),
            ...(dynamicToolsResumeField
              ? { dynamicToolsResumeField }
              : {}),
            ...(hasParentIntentContract
              ? {
                  intentContextVersion: 1 as const,
                  postToolUseField: "parent_intent" as const,
                  reducerRequestField: "parent_intent" as const,
                }
              : {}),
            ...(modelGuidance?.version === 1
              && modelGuidance.toolDescriptionConfigKey
                === "features.code_mode.output_reducer.tool_description_guidance"
              && modelGuidance.continuationConfigKey
                === "features.code_mode.output_reducer.continuation_guidance"
              && modelGuidance.modelVisibleOverheadRequestField
                === "model_visible_overhead_characters"
              ? {
                  modelGuidance: {
                    version: 1 as const,
                    toolDescriptionConfigKey:
                      "features.code_mode.output_reducer.tool_description_guidance" as const,
                    continuationConfigKey:
                      "features.code_mode.output_reducer.continuation_guidance" as const,
                    modelVisibleOverheadRequestField:
                      "model_visible_overhead_characters" as const,
                  },
                }
              : {}),
            ...(typeof grouping?.versionField === "string"
              && typeof grouping.version === "number"
              && typeof grouping.cellIdField === "string"
              && typeof grouping.toolCallIdField === "string"
              ? {
                  postToolUseGrouping: {
                    versionField: grouping.versionField,
                    version: grouping.version,
                    cellIdField: grouping.cellIdField,
                    toolCallIdField: grouping.toolCallIdField,
                  },
                }
              : {}),
            ...(exactOutput?.version === 1
              && exactOutput.versionField
                === "token_miser_exact_tool_response_version"
              && exactOutput.responseField
                === "token_miser_exact_tool_response"
              ? {
                  postToolUseExactOutput: {
                    version: 1 as const,
                    versionField:
                      "token_miser_exact_tool_response_version" as const,
                    responseField:
                      "token_miser_exact_tool_response" as const,
                  },
                }
              : {}),
            protocolVersion,
          },
        }
      : managedCapability;
  }

  async readCodexHome(): Promise<string> {
    await this.ensureInitialized();
    const env = this.options.resolveEnv
      ? await this.options.resolveEnv()
      : this.options.env ?? process.env;
    return path.resolve(
      extractStringProperty(this.initializeResult, "codexHome", "codex_home")
      || env.CODEX_HOME?.trim()
      || path.join(homedir(), ".codex"),
    );
  }

  private getProtocolCompatibility(): CodexProtocolCompatibility {
    return resolveCodexProtocolCompatibility(
      this.initializeResult?.userAgent,
    );
  }

  async trustProject(params: {
    projectPath: string;
    configPath?: string;
  }): Promise<{ projectPath: string; configPath?: string }> {
    const projectPath = params.projectPath.trim();
    if (!projectPath) {
      throw new Error("projectPath is required");
    }
    await this.ensureInitialized();

    const payload: CodexConfigValueWriteParams = {
      keyPath: "projects",
      value: {
        [projectPath]: {
          trust_level: "trusted",
        },
      },
      mergeStrategy: "upsert",
      ...(params.configPath?.trim()
        ? { filePath: params.configPath.trim() }
        : {}),
    };

    await requestWithFallbacks({
      client: this.connection,
      methods: ["config/value/write"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      projectPath,
      ...(params.configPath?.trim()
        ? { configPath: params.configPath.trim() }
        : {}),
    };
  }

  private async recordThreadNameWithCodex(value: unknown): Promise<void> {
    const entry = extractThreadNameRecordFromValue(value);
    const previous = entry ? this.recordedThreadNames.get(entry.id) : undefined;
    if (
      !entry ||
      (previous &&
        (previous === entry.threadName ||
          !isPlaceholderThreadName(previous)))
    ) {
      return;
    }

    try {
      await this.setThreadNameWithCodex({
        threadId: entry.id,
        name: entry.threadName,
      });
      this.recordedThreadNames.set(entry.id, entry.threadName);
    } catch (error) {
      this.host.logger.warn("failed to set codex thread name", {
        threadId: entry.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async recordDerivedThreadNameWithCodex(params: {
    threadId: string;
    input: AppServerTurnInputItem[];
  }): Promise<void> {
    const previous = this.recordedThreadNames.get(params.threadId);
    const threadName = deriveThreadNameFromInput(params.input);
    if (!previous || !threadName || !isPlaceholderThreadName(previous)) {
      return;
    }

    try {
      await this.setThreadNameWithCodex({
        threadId: params.threadId,
        name: threadName,
      });
      this.recordedThreadNames.set(params.threadId, threadName);
    } catch (error) {
      this.host.logger.warn("failed to set derived codex thread name", {
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    // The first prompt named the thread. Announce it as derived; Codex's own
    // echo of this set is dropped because it cannot say where the name came from.
    for (const listener of this.notificationListeners) {
      await listener({
        method: "thread/name/updated",
        params: { threadId: params.threadId, threadName, titleSource: "derived" },
      });
    }
  }

  private async setThreadNameWithCodex(params: {
    threadId: string;
    name: string;
  }): Promise<void> {
    // Before the request: Codex sends the echo right after its response.
    const echo = params.name.trim();
    const now = Date.now();
    const pending = (this.pendingThreadNameEchoes.get(params.threadId) ?? []).filter((entry) => entry.expiresAt > now);
    // Delete first so a thread named again moves to the newest end of the map.
    this.pendingThreadNameEchoes.delete(params.threadId);
    rememberBoundedMap(this.pendingThreadNameEchoes, params.threadId,
      [...pending, { name: echo, expiresAt: now + THREAD_NAME_ECHO_WINDOW_MS }].slice(-8), 1_000);
    try {
      await requestWithThreadMetadataReadRetry(async () => {
        await requestWithFallbacks({
          client: this.connection,
          methods: ["thread/name/set"],
          payloads: [{ threadId: params.threadId, name: params.name }],
          timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        });
      });
      // The echo follows the response, so the window runs from here.
      const entry = this.pendingThreadNameEchoes.get(params.threadId)?.find((pending) => pending.name === echo);
      if (entry) entry.expiresAt = Date.now() + THREAD_NAME_ECHO_WINDOW_MS;
    } catch (error) {
      this.forgetThreadNameEcho(params.threadId, echo);
      throw error;
    }
  }

  /** Whether a `thread/name/updated` is Codex echoing a name this client set. */
  private consumeThreadNameEcho(params: unknown): boolean {
    const record = asRecord(params) ?? {};
    const threadId = pickString(record, ["threadId", "thread_id"]);
    const threadName = pickString(record, ["threadName", "thread_name"]);
    return threadId !== undefined && threadName !== undefined && this.forgetThreadNameEcho(threadId, threadName);
  }

  private forgetThreadNameEcho(threadId: string, name: string): boolean {
    const now = Date.now();
    const pending = this.pendingThreadNameEchoes.get(threadId);
    const index = pending?.findIndex((entry) => entry.name === name && entry.expiresAt > now) ?? -1;
    if (!pending || index < 0) return false;
    pending.splice(index, 1);
    if (!pending.length) this.pendingThreadNameEchoes.delete(threadId);
    return true;
  }

  private handleHelperThreadNotification(
    method: string,
    notification: AppServerNotification
  ): void {
    if (
      method !== "item/completed" &&
      method !== "turn/completed" &&
      method !== "turn/failed" &&
      method !== "thread/tokenUsage/updated"
    ) {
      return;
    }

    const threadId = readStringFromRecord(notification.params, "threadId");
    const turnId = extractTurnIdFromNotificationParams(notification.params);
    if (!threadId || !turnId) {
      return;
    }

    const predicate =
      this.helperThreadPredicates.get(threadId) ?? TITLE_RECORD_PREDICATE;
    const key = buildHelperTurnKey(threadId, turnId);
    if (method === "thread/tokenUsage/updated") {
      const tokenUsage = readHelperTokenUsage(notification.params);
      if (tokenUsage !== undefined) {
        this.helperTurnTokenUsage.set(key, tokenUsage);
      }
      return;
    }
    if (method === "item/completed") {
      const object = findStructuredRecord(notification.params, predicate);
      if (object) {
        this.helperTurnTitleObjects.set(key, object);
      }
      return;
    }

    const waiter = this.helperTurnWaiters.get(key);
    if (method === "turn/failed") {
      const error = new Error("codex_title_turn_failed");
      this.helperTurnTitleObjects.delete(key);
      this.helperTurnTokenUsage.delete(key);
      if (!waiter) {
        this.completedHelperTurnResults.set(key, {
          status: "failed",
          error,
        });
        return;
      }
      clearTimeout(waiter.timer);
      this.helperTurnWaiters.delete(key);
      waiter.reject(error);
      return;
    }

    const object =
      findStructuredRecord(notification.params, predicate) ??
      this.helperTurnTitleObjects.get(key);
    const tokenUsage =
      readHelperTokenUsage(notification.params) ?? this.helperTurnTokenUsage.get(key);
    this.helperTurnTitleObjects.delete(key);
    this.helperTurnTokenUsage.delete(key);
    if (!object && this.helperToolTurnThreadIds.has(threadId)) {
      // A tool turn's product is the side effects its tools had, not a final
      // JSON record. Completion alone is success; the caller reads what its
      // own tool handler captured.
      const completion: Extract<HelperTurnResult, { status: "ok" }> = {
        status: "ok",
        object: undefined,
        ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      };
      if (!waiter) {
        this.completedHelperTurnResults.set(key, completion);
        return;
      }
      clearTimeout(waiter.timer);
      this.helperTurnWaiters.delete(key);
      waiter.resolve(completion);
      return;
    }
    if (!object) {
      const error = new Error("codex_title_turn_completed_without_title");
      if (!waiter) {
        this.completedHelperTurnResults.set(key, {
          status: "failed",
          error,
        });
        return;
      }
      clearTimeout(waiter.timer);
      this.helperTurnWaiters.delete(key);
      waiter.reject(error);
      return;
    }

    if (!waiter) {
      this.completedHelperTurnResults.set(key, {
        status: "ok",
        object,
        ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      });
      return;
    }

    clearTimeout(waiter.timer);
    this.helperTurnWaiters.delete(key);
    waiter.resolve({
      status: "ok",
      object,
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    });
  }

  private waitForHelperTurnTitle(params: {
    threadId: string;
    turnId: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<Extract<HelperTurnResult, { status: "ok" }>> {
    params.signal?.throwIfAborted();
    const key = buildHelperTurnKey(params.threadId, params.turnId);
    const completed = this.completedHelperTurnResults.get(key);
    if (completed) {
      this.completedHelperTurnResults.delete(key);
      if (completed.status === "failed") {
        return Promise.reject(completed.error);
      }
      return Promise.resolve(completed);
    }

    const signal = params.signal;
    const abort = () => {
      const waiter = this.helperTurnWaiters.get(key);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.helperTurnWaiters.delete(key);
      waiter.reject(new Error("codex_helper_turn_cancelled"));
    };
    return new Promise<Extract<HelperTurnResult, { status: "ok" }>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.helperTurnWaiters.delete(key);
        reject(new Error("codex_title_turn_timeout"));
      }, Math.max(100, params.timeoutMs));
      this.helperTurnWaiters.set(key, {
        resolve,
        reject,
        timer,
      });
      signal?.addEventListener("abort", abort, { once: true });
    }).finally(() => signal?.removeEventListener("abort", abort));
  }

  /**
   * Returns the tool handler owning this request, or `undefined` to let the
   * ordinary listeners have it. Keyed on the helper thread, so a registered
   * intake turn services its own calls and every other thread is untouched.
   */
  private resolveHelperThreadToolHandler(
    method: string,
    params: Record<string, unknown>,
  ): HelperThreadToolCallHandler | undefined {
    if (method !== CODEX_DYNAMIC_TOOL_CALL_METHOD) return undefined;
    const threadId = readStringFromRecord(params, "threadId");
    if (!threadId) return undefined;
    return this.helperThreadToolHandlers.get(threadId);
  }

  private rejectHelperTurnWaiters(error: Error): void {
    for (const [key, waiter] of this.helperTurnWaiters) {
      clearTimeout(waiter.timer);
      this.helperTurnWaiters.delete(key);
      waiter.reject(error);
    }
  }

  /** Mutation fences also arrive locally through the registry, without a
   * notification on this connection. Existing readers keep their ownership;
   * callers after the fence cannot join the affected inventory's pre-mutation read.
   */
  invalidateThreadListings(
    notification?: AppServerNotification,
    scope: "active" | "all" | { activeThreadIds: Iterable<string> } = "all",
  ): void {
    if (notification) {
      if (this.threadListingInvalidations.has(notification)) return;
      this.threadListingInvalidations.add(notification);
    }
    // These events change PwrAgent overlays, not Codex inventory or ordering.
    // Navigation still rebuilds and rereads overlays; it may join the provider
    // scan already in progress. Unknown and provider mutations remain fences.
    if (notification && ["navigation/thread/seen", "thread/pin/added", "thread/pin/removed",
      "thread/pin/reordered", "thread/subAgents/updated"].includes(notification.method)) return;
    this.activeThreadListingGeneration += 1;
    if (scope === "active") return;
    // Starting a new thread, turns, status and viewer overlays leave archived
    // inventory alone. Archive/restore/delete still fence both inventories.
    // Keep its in-flight owner joinable while active navigation advances.
    if (!notification || !["turn/started", "turn/completed", "turn/failed", "turn/cancelled",
      "thread/started", "thread/status/changed", "navigation/thread/seen", "thread/pin/added", "thread/pin/removed",
      "thread/pin/reordered"].includes(notification.method)) {
      this.archivedThreadListingGeneration += 1;
      const unfiltered = this.archivedThreadMetadataByFilter.get("");
      this.archivedThreadMetadataByFilter.clear();
      this.archivedThreadMetadataScheduledByFilter.clear();
      this.archivedMetadataFailures.clear();
      this.linkArchiveCheck = undefined;
      this.pinnedArchiveDisplayCheck = undefined;
      if (typeof scope !== "object") return;
      // Complete active additions can hide a restore. Discard the old archive
      // check, but carry the raw active census forward if the owner just
      // published that exact complete inventory. Only the census survives.
      const observed = this.pinnedArchiveActiveIds;
      let unmatched = observed?.generation === this.activeThreadListingGeneration - 1 ? new Set(observed.ids) : undefined;
      let reusableMetadata = this.isArchivedThreadMetadataFresh(unfiltered?.refreshedAt) ? unfiltered : undefined;
      if (!unmatched && !reusableMetadata) return;
      for (const id of scope.activeThreadIds) {
        if (unmatched && !unmatched.delete(id)) unmatched = undefined;
        if (reusableMetadata?.rows.has(id)) reusableMetadata = undefined;
        if (!unmatched && !reusableMetadata) return;
      }
      if (observed && unmatched?.size === 0) {
        this.pinnedArchiveActiveIds = { ids: observed.ids, generation: this.activeThreadListingGeneration };
      }
      if (reusableMetadata) this.archivedThreadMetadataByFilter.set("", reusableMetadata);
    }
  }

  async listThreads(params?: {
    archived?: boolean;
    enrichDirectories?: boolean;
    revalidateDirectories?: boolean;
    filter?: string;
    limit?: number;
    maxPages?: number;
    requireComplete?: boolean;
    skipArchivedMetadataRefresh?: boolean;
    /** Consume already-observed display metadata without starting a sidecar walk. */
    cacheOnlyArchivedMetadata?: boolean;
    deadlineAt?: number;
  }, diagnostics?: JsonRpcObserverDiagnostics, onIncompletePageWalk?: () => void): Promise<AppServerThreadSummary[]> {
    await this.ensureInitialized();

    // Registry scopes and federation consumers can reach the same provider
    // through different cache keys. Share the complete listing, including
    // directory observations, until it settles. Never retain a completed scan.
    const key = JSON.stringify([
      params?.archived ? this.archivedThreadListingGeneration : this.activeThreadListingGeneration,
      params?.archived === true, params?.enrichDirectories ?? true,
      params?.revalidateDirectories === true,
      params?.filter?.trim() || "", params?.limit, params?.maxPages,
      params?.skipArchivedMetadataRefresh === true, params?.deadlineAt,
      params?.cacheOnlyArchivedMetadata === true,
      params?.requireComplete === true,
    ]);
    const existing = this.pendingThreadListings.get(key);
    const pending = existing ?? this.host.listingDiagnostics.trace("provider", {
      provider: "codex", caller: diagnostics?.callerReason, archived: params?.archived === true,
    }, () => this.loadThreadListing(params, diagnostics));
    if (existing) {
      this.host.listingDiagnostics.link("provider", "coalesced", existing, { caller: diagnostics?.callerReason });
    } else {
      this.pendingThreadListings.set(key, pending);
    }
    try {
      const { threads, cursorExhausted } = await pending;
      if (!cursorExhausted) onIncompletePageWalk?.();
      return existing ? structuredClone(threads) : threads;
    } finally {
      if (this.pendingThreadListings.get(key) === pending) this.pendingThreadListings.delete(key);
    }
  }

  private async readThreadInventory(
    params: Parameters<CodexAppServerClient["listThreads"]>[0],
    diagnostics?: JsonRpcObserverDiagnostics,
    displayGeneration?: number,
  ): Promise<RawThreadInventory> {
    // Directory enrichment and archived metadata merging happen after the
    // physical page walk. Different consumers can share that walk without
    // sharing mutable results or weakening limits, deadlines or mutation fences.
    const key = this.threadInventoryKey(params);
    const shared = this.pendingThreadInventories.get(key);
    if (shared) {
      if (displayGeneration === undefined) shared.inventoryReader = true;
      return structuredClone(await shared.result);
    }
    // A superseded display has no use for further pages. An explicit
    // inventory reader that joined this generation still owns the full walk.
    const checkpoint = displayGeneration === undefined ? undefined : (payload?: unknown) => {
      if (this.pendingThreadInventories.get(key)?.inventoryReader) return;
      if (displayGeneration !== this.archivedThreadListingGeneration) {
        throw new Error("Archive display observation was superseded.");
      }
      if (payload && !matchesArchiveMetadataScope(payload, params?.filter)) {
        throw new Error("Thread listing fallback does not select the requested archive.");
      }
    };
    const result = requestThreadListPages({
      listingDiagnostics: this.host.listingDiagnostics,
      logger: this.host.logger,
      textCache: this.threadListTextCache,
      archived: params?.archived === true,
      client: this.connection,
      diagnostics,
      checkpoint,
      filter: params?.filter,
      limit: params?.limit,
      maxPages: params?.maxPages,
      requireComplete: params?.requireComplete,
      requestTimeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      deadlineAt: params?.deadlineAt,
    });
    this.pendingThreadInventories.set(key, { result, inventoryReader: displayGeneration === undefined });
    try {
      return await result;
    } finally {
      this.pendingThreadInventories.delete(key);
    }
  }

  private threadInventoryKey(params: Parameters<CodexAppServerClient["listThreads"]>[0]): string {
    return JSON.stringify([
      params?.archived ? this.archivedThreadListingGeneration : this.activeThreadListingGeneration,
      params?.archived === true, params?.filter?.trim() || "", params?.limit,
      params?.maxPages, params?.deadlineAt, params?.requireComplete === true,
    ]);
  }

  /** Positive messaging archive membership from the same indexed listing as
   * navigation, optionally restricted to one page of specific candidates.
   * A superseded observation returns undefined so the owner can retry it. */
  async readArchivedThreadMembership(candidates: ReadonlySet<string>, diagnostics: JsonRpcObserverDiagnostics, scopedOnly = false): Promise<{
    threadIds: ReadonlySet<string>;
    coveredThreadIds?: ReadonlySet<string>;
    isCurrent: () => boolean;
  } | undefined> {
    return await this.host.listingDiagnostics.trace("provider", {
      provider: "codex", caller: diagnostics.callerReason, archived: true,
    }, () => this.loadArchivedThreadMembership(candidates, diagnostics, scopedOnly));
  }

  private async loadArchivedThreadMembership(candidates: ReadonlySet<string>, diagnostics: JsonRpcObserverDiagnostics, scopedOnly: boolean) {
    if (scopedOnly) {
      if (!this.initialized || !this.hasAppServerProcess()) return undefined;
    } else await this.ensureInitialized();
    const server = this.serverGeneration;
    const generation = this.archivedThreadListingGeneration;
    const isCurrent = () => this.initialized && !this.pendingCloses && !this.retired
      && server === this.serverGeneration && generation === this.archivedThreadListingGeneration
      && !this.isAuthenticationRequired();
    const params = { archived: true };
    // A compatible display that already owns the full inventory can supply
    // the same evidence. The scoped answer must never populate display metadata.
    if (candidates.size > 0 && candidates.size <= CODEX_THREAD_DISCOVERY_PAGE_SIZE
      && (scopedOnly || !this.pendingThreadInventories.has(this.threadInventoryKey(params)))
      && supportsCodexThreadListIdFilter(this.initializeResult?.userAgent)) {
      const threadIds = await this.tryReadArchivedMembershipPage(candidates, diagnostics);
      if (threadIds && isCurrent()) return { threadIds, coveredThreadIds: candidates, isCurrent };
    }
    if (scopedOnly || !isCurrent()) return undefined;
    const inventory = await this.readThreadInventory(params, diagnostics).catch((error) => {
      if (isCurrent()) throw error;
      return undefined;
    });
    if (!inventory || !isCurrent()) return undefined;
    if (!inventory.completeArchiveMetadata) throw new Error("Archived thread discovery did not exhaust an archive-scoped cursor.");
    const visible = filterVisibleCodexThreads(inventory.threads);
    if (inventory.exactCursorExhaustion && !this.isArchivedThreadMetadataFresh(this.archivedThreadMetadataByFilter.get("")?.refreshedAt)) {
      this.rememberArchivedThreadMetadata("", generation, visible);
    }
    return { threadIds: new Set(visible.map(({ id }) => id)), isCurrent };
  }

  private async tryReadArchivedMembershipPage(candidates: ReadonlySet<string>, diagnostics: JsonRpcObserverDiagnostics): Promise<ReadonlySet<string> | undefined> {
    const [base] = buildThreadDiscoveryPayloads(undefined, true);
    const result = await requestWithFallbacks({
      client: this.connection,
      diagnostics,
      listingDiagnostics: this.host.listingDiagnostics,
      listingPage: 1,
      methods: ["thread/list"],
      payloads: [{ ...base, includedThreadIds: [...candidates] }],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    }).catch(() => undefined);
    const record = asRecord(result);
    const data = record?.data;
    if (!Array.isArray(data) || record?.nextCursor !== null || data.length > candidates.size) return undefined;
    // The compatibility parser accepts other containers and ID aliases. For
    // scoped authority require the actual normalized rows to match wire data.
    const rows = extractThreadRecords(record);
    if (rows.length !== data.length || rows.some((row, index) => row !== data[index])) return undefined;
    const threads = [...threadSummariesFromRecords(rows, this.threadListTextCache)];
    if (threads.length !== rows.length) return undefined;
    const seen = new Set<string>();
    for (const [index, { id }] of threads.entries()) {
      if (id !== rows[index]?.id || !candidates.has(id) || seen.has(id)) return undefined;
      seen.add(id);
    }
    return new Set(filterVisibleCodexThreads(threads).map(({ id }) => id));
  }

  private async loadThreadListing(
    params: Parameters<CodexAppServerClient["listThreads"]>[0],
    diagnostics?: JsonRpcObserverDiagnostics,
  ): Promise<ThreadPageWalk<AppServerThreadSummary>> {
    const generation = this.archivedThreadListingGeneration;
    const activeGeneration = this.activeThreadListingGeneration;
    const { threads: raw, cursorExhausted, exactCursorExhaustion } = await this.readThreadInventory(params, diagnostics);
    const visible = filterVisibleCodexThreads(raw);
    const cacheKey = buildThreadMetadataCacheKey(params?.filter);
    if (!params?.archived && !cacheKey && params?.limit === undefined && params?.maxPages === undefined
      && activeGeneration === this.activeThreadListingGeneration) {
      this.pinnedArchiveActiveIds = exactCursorExhaustion && visible.length <= CODEX_THREAD_DISCOVERY_PAGE_SIZE
        ? { generation: activeGeneration, ids: new Set(visible.map(({ id }) => id)) } : undefined;
    }
    const cached = this.archivedThreadMetadataByFilter.get(cacheKey);
    // A complete explicit archive listing (including messaging reconciliation)
    // can satisfy display metadata for the same filter. Only the ordinary,
    // uncapped request shape and a canonical cursor chain certify equivalence.
    // The display cache is never a source of archive authority.
    if (params?.archived && !params.skipArchivedMetadataRefresh && exactCursorExhaustion && params.limit === undefined && params.maxPages === undefined
      && params.deadlineAt === undefined && !params.requireComplete && !this.isArchivedThreadMetadataFresh(cached?.refreshedAt)) {
      this.rememberArchivedThreadMetadata(cacheKey, generation, visible);
    }
    const useArchivedMetadata = !params?.archived && !params?.skipArchivedMetadataRefresh;
    const threads = useArchivedMetadata && cached
      ? mergeArchivedThreadMetadata({ activeThreads: visible, archivedById: cached.rows })
      : visible;
    if (useArchivedMetadata && !params?.cacheOnlyArchivedMetadata && generation === this.archivedThreadListingGeneration) {
      this.scheduleArchivedThreadMetadataRefresh(params?.filter, diagnostics);
    }
    return {
      threads: await this.enrichThreads(threads, {
        enrichDirectories: params?.enrichDirectories ?? true,
        revalidateDirectories: params?.revalidateDirectories,
      }),
      cursorExhausted,
    };
  }

  /**
   * Lists native Codex `spawn_agent` workers for parent-scoped disclosure.
   * Callers must not add these summaries to ordinary navigation.
   *
   * Discovery is deliberately one newest-first state-DB page. Its cost stays
   * fixed as native worker history grows; the navigation projection applies
   * the shorter display horizon after grouping nested workers.
   */
  async listNativeSubAgentThreads(params?: {
    ancestorThreadId?: string;
    filter?: string;
    limit?: number;
    /** Housekeeping needs every descendant before archiving a parent. */
    all?: boolean;
    archived?: boolean;
    /** Include internal Codex sub-agents (Guardian auto-review and review threads) for usage attribution. */
    includeInternalSubAgents?: boolean;
  }, diagnostics?: JsonRpcObserverDiagnostics): Promise<AppServerThreadSummary[]> {
    await this.ensureInitialized();

    const { threads: nativeThreads } = await requestThreadListPages({
      listingDiagnostics: this.host.listingDiagnostics,
      logger: this.host.logger,
      textCache: this.threadListTextCache,
      archived: params?.archived === true,
      client: this.connection,
      diagnostics,
      filter: params?.filter,
      limit: Math.max(
        1,
        Math.min(
          Math.floor(params?.limit ?? CODEX_NATIVE_SUBAGENT_DISCOVERY_LIMIT),
          CODEX_NATIVE_SUBAGENT_DISCOVERY_LIMIT,
        ),
      ),
      maxPages: params?.all ? undefined : 1,
      requireComplete: params?.all,
      requestTimeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      sourceKinds: params?.includeInternalSubAgents
        ? ["subAgent", "subAgentThreadSpawn", "subAgentReview", "subAgentOther"]
        : ["subAgent", "subAgentThreadSpawn"],
      ancestorThreadId: params?.ancestorThreadId,
    });

    return await this.enrichThreads(
      nativeThreads.filter((thread) =>
        Boolean(thread.codexNativeSubAgent)
        || (params?.includeInternalSubAgents === true && Boolean(thread.codexInternalSubAgent)),
      ),
      { enrichDirectories: false },
    );
  }

  async listThreadsForMigration(params?: {
    archived?: boolean;
    filter?: string;
  }): Promise<CodexThreadMigrationMetadata[]> {
    await this.ensureInitialized();

    const rawThreads = filterVisibleCodexThreads(
      (await requestThreadListPages({
        listingDiagnostics: this.host.listingDiagnostics,
        logger: this.host.logger,
        textCache: this.threadListTextCache,
        archived: params?.archived === true,
        client: this.connection,
        filter: params?.filter,
        requestTimeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      })).threads,
    );
    const enrichedThreads = await this.enrichThreads(rawThreads, {
      enrichDirectories: true,
    });
    const rolloutPathsByThreadId = new Map(
      rawThreads.map((thread) => [thread.id, thread.path?.trim() || undefined]),
    );

    return enrichedThreads.map((thread) => ({
      ...thread,
      rolloutPath: rolloutPathsByThreadId.get(thread.id),
    }));
  }

  /**
   * The working folders of the most recently updated visible threads, for
   * first-run project discovery. Reads only `thread/list` fields: no
   * directory enrichment, Git probe, overlay or archived-metadata refresh.
   * `complete` is false when the page budget ran out before the list did.
   */
  async listRecentThreadDirectories(params: {
    limit: number;
    maxPages: number;
    deadlineAt?: number;
  }): Promise<{ directories: Array<{ cwd: string; updatedAt?: number }>; complete: boolean }> {
    await this.ensureInitialized();
    const walk = await requestThreadListPages({
      listingDiagnostics: this.host.listingDiagnostics,
      logger: this.host.logger,
      textCache: this.threadListTextCache,
      archived: false,
      client: this.connection,
      diagnostics: { callerReason: "onboarding-project-discovery" },
      limit: params.limit,
      maxPages: params.maxPages,
      deadlineAt: params.deadlineAt,
      requestTimeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    const directories: Array<{ cwd: string; updatedAt?: number }> = [];
    for (const thread of filterVisibleCodexThreads(walk.threads)) {
      const cwd = thread.projectKey?.trim();
      if (!cwd) continue;
      directories.push(thread.updatedAt === undefined ? { cwd } : { cwd, updatedAt: thread.updatedAt });
    }
    return { directories, complete: walk.cursorExhausted };
  }

  private isArchivedThreadMetadataFresh(refreshedAt: number | undefined): boolean {
    return refreshedAt !== undefined && Date.now() - refreshedAt < ARCHIVED_THREAD_METADATA_REFRESH_INTERVAL_MS;
  }

  private rememberArchivedThreadMetadata(cacheKey: string, generation: number, threads: RawCodexThreadSummary[]): void {
    if (generation === this.archivedThreadListingGeneration) {
      this.archivedMetadataFailures.delete(cacheKey);
      this.archivedThreadMetadataByFilter.set(cacheKey, {
        refreshedAt: Date.now(), rows: new Map(threads.map((thread) => [thread.id, thread])),
      });
    }
  }

  /** A pending walk, fresh result, or failed attempt still in its retry window. */
  shouldDeferArchivedThreadMetadataRefresh(filter?: string): boolean {
    const key = buildThreadMetadataCacheKey(filter);
    return this.archivedThreadMetadataScheduledByFilter.has(key)
      || this.archivedThreadMetadataInFlightByFilter.get(key)?.generation === this.archivedThreadListingGeneration
      || this.isArchivedThreadMetadataFresh(this.archivedThreadMetadataByFilter.get(key)?.refreshedAt)
      || this.isArchivedThreadMetadataFresh(this.archivedMetadataFailures.get(key));
  }

  /** Only same-ID archive metadata can enrich a passive link. Batch one
   * page of encounters, then use the ordinary shared refresh for a wider
   * request. Never certify the full display cache from this negative. */
  checkThreadLinkArchiveDisplay(
    id: string,
    diagnostics: JsonRpcObserverDiagnostics,
    supersededMembershipRead?: Promise<unknown>,
  ): boolean {
    if (this.shouldDeferArchivedThreadMetadataRefresh()) return true;
    if (!this.initialized || this.pendingCloses || this.retired || this.isAuthenticationRequired()
      || !supportsCodexThreadListIdFilter(this.initializeResult?.userAgent)
      || this.archivedThreadMetadataByFilter.get("")?.rows.has(id)) return false;
    const joinInventory = () => {
      if (!this.pendingThreadInventories.has(this.threadInventoryKey({ archived: true }))) return false;
      this.startArchivedThreadMetadataRefresh(undefined, diagnostics);
      return true;
    };
    if (joinInventory()) return true;
    const previous = this.linkArchiveCheck;
    if (previous && this.isArchivedThreadMetadataFresh(previous.checkedAt)) return previous.ids.has(id);
    if (previous && previous.checkedAt === undefined) {
      if (!previous.ids.has(id)) {
        if (previous.dispatched || previous.ids.size >= CODEX_THREAD_DISCOVERY_PAGE_SIZE) return false;
        previous.ids.add(id);
      }
      return true;
    }
    const check: NonNullable<typeof this.linkArchiveCheck> = { ids: new Set([id]), dispatched: false };
    this.linkArchiveCheck = check;
    const server = this.serverGeneration;
    setTimeout(() => {
      if (this.linkArchiveCheck !== check) return;
      // An explicit listing can also start between admission and dispatch.
      if (this.serverGeneration !== server || !this.initialized || this.pendingCloses || this.retired
        || this.isAuthenticationRequired() || this.shouldDeferArchivedThreadMetadataRefresh() || joinInventory()) {
        this.linkArchiveCheck = undefined;
        return;
      }
      check.dispatched = true;
      const finish = (overlap?: ReadonlySet<string>) => {
        if (this.linkArchiveCheck !== check) return;
        if (server !== this.serverGeneration || this.isAuthenticationRequired()) {
          this.linkArchiveCheck = undefined;
        } else if (overlap?.size === 0) {
          check.checkedAt = Date.now();
        } else {
          // Archive mutations clear linkArchiveCheck. An active-only turn
          // can evict the original registry observation without cancelling
          // this generation's display demand.
          this.linkArchiveCheck = undefined;
          this.scheduleArchivedThreadMetadataRefresh(undefined, diagnostics, supersededMembershipRead);
        }
      };
      void withCodexRequestActivity({ countsAsActivity: false }, () => this.readArchivedThreadMembership(check.ids, {
        ...diagnostics, callerReason: `${diagnostics.callerReason}:link-archive-display-check`,
      }, true)).then((reply) => finish(reply?.isCurrent() ? reply.threadIds : undefined), () => finish());
    }, 0);
    return true;
  }

  /** A negative scoped check can avoid display work for these active IDs.
   * Keep it separate from the full display cache and archive authority. */
  checkPinnedNavigationArchiveDisplay(
    scope: "all" | "codex",
    displayed: ReadonlySet<string>,
    diagnostics: JsonRpcObserverDiagnostics,
    fallback: () => void,
  ): boolean {
    if (this.shouldDeferArchivedThreadMetadataRefresh()) return true;
    const active = this.pinnedArchiveActiveIds;
    if (!this.initialized || this.pendingCloses || this.retired || this.isAuthenticationRequired()
      || !active || active.generation !== this.activeThreadListingGeneration
      || !supportsCodexThreadListIdFilter(this.initializeResult?.userAgent)
      || [...displayed].some((id) => !active.ids.has(id))) return false;
    const { ids } = active;
    if (!ids.size) return true;
    const previous = this.pinnedArchiveDisplayCheck;
    const cached = this.archivedThreadMetadataByFilter.get("");
    if ([...ids].some((id) => cached?.rows.has(id))) return false;
    if (previous && previous.checkedAt === undefined) {
      // Keep the latest observation per scope. The in-flight reply can answer
      // subsets; wider observations share one follow-up after it settles.
      previous.readers.set(scope, { ids, fallback });
      return true;
    }
    if (previous && this.isArchivedThreadMetadataFresh(previous.checkedAt)
      && [...ids].every((id) => previous.ids.has(id))) return true;

    this.schedulePinnedArchiveDisplayCheck(ids, new Map([[scope, { ids, fallback }]]), diagnostics);
    return true;
  }

  private schedulePinnedArchiveDisplayCheck(
    ids: ReadonlySet<string>,
    readers: PinnedArchiveDisplayReaders,
    diagnostics: JsonRpcObserverDiagnostics,
  ): void {
    const check: NonNullable<typeof this.pinnedArchiveDisplayCheck> = { ids, readers };
    this.pinnedArchiveDisplayCheck = check;
    const server = this.serverGeneration;
    setTimeout(() => {
      const current = () => this.pinnedArchiveDisplayCheck === check && this.serverGeneration === server
        && this.initialized && !this.pendingCloses && !this.retired && !this.isAuthenticationRequired();
      const finish = (overlap?: ReadonlySet<string>) => {
        if (!current()) return;
        if (overlap?.size !== 0) {
          this.pinnedArchiveDisplayCheck = undefined;
          for (const reader of readers.values()) reader.fallback();
          return;
        }

        check.checkedAt = Date.now();
        const followUpIds = new Set<string>();
        const followUpReaders: typeof readers = new Map();
        for (const [scope, reader] of readers) {
          if ([...reader.ids].every((id) => ids.has(id))) continue;
          for (const id of reader.ids) followUpIds.add(id);
          followUpReaders.set(scope, reader);
        }
        readers.clear();
        if (followUpIds.size > CODEX_THREAD_DISCOVERY_PAGE_SIZE) {
          for (const reader of followUpReaders.values()) reader.fallback();
        } else if (followUpIds.size) {
          this.schedulePinnedArchiveDisplayCheck(followUpIds, followUpReaders, diagnostics);
        }
      };
      if (!current() || this.shouldDeferArchivedThreadMetadataRefresh()) {
        if (this.pinnedArchiveDisplayCheck === check) this.pinnedArchiveDisplayCheck = undefined;
        return;
      }
      void withCodexRequestActivity({ countsAsActivity: false }, () => this.tryReadArchivedMembershipPage(ids, {
        ...diagnostics, callerReason: `${diagnostics.callerReason}:pinned-archive-display-check`,
      })).then(finish, () => finish());
    }, 0);
  }

  /** Request display metadata for an active observation the caller already has. */
  scheduleArchivedThreadMetadataRefresh(
    filter?: string,
    diagnostics?: JsonRpcObserverDiagnostics,
    supersededMembershipRead?: Promise<unknown>,
  ): boolean {
    if (!this.initialized || this.pendingCloses > 0 || this.retired) return false;
    if (this.shouldDeferArchivedThreadMetadataRefresh(filter)) return true;
    const cacheKey = buildThreadMetadataCacheKey(filter);

    // Reserve the filter before yielding to the timer. Otherwise several
    // active listings can queue callbacks that start sequential full archive
    // walks after the first callback's page sequence has already settled.
    this.archivedThreadMetadataScheduledByFilter.add(cacheKey);
    const serverGeneration = this.serverGeneration;
    const generation = this.archivedThreadListingGeneration;
    const enqueue = () => setTimeout(() => {
      // A new display may already hold the reservation after an archive mutation.
      if (generation !== this.archivedThreadListingGeneration) return;
      this.archivedThreadMetadataScheduledByFilter.delete(cacheKey);
      if (serverGeneration !== this.serverGeneration || !this.initialized || this.pendingCloses > 0 || this.retired) return;
      if (this.isArchivedThreadMetadataFresh(this.archivedThreadMetadataByFilter.get(cacheKey)?.refreshedAt)) return;
      this.startArchivedThreadMetadataRefresh(filter, diagnostics);
    }, 0);
    // Let reconciliation start a current walk before the display's timer.
    // The display can join that walk or use the cache if it already finished.
    if (supersededMembershipRead) void supersededMembershipRead.then(enqueue, enqueue);
    else enqueue();
    return true;
  }

  private startArchivedThreadMetadataRefresh(filter?: string, diagnostics?: JsonRpcObserverDiagnostics): void {
    const generation = this.archivedThreadListingGeneration;
    void withCodexRequestActivity({ countsAsActivity: false }, () =>
      this.refreshArchivedThreadMetadata(filter, diagnostics)).catch((error) => {
      if (generation !== this.archivedThreadListingGeneration) return;
      this.host.logger.warn("archived thread metadata refresh failed", {
        error: error instanceof Error ? error.message : String(error),
        filter: filter?.trim() || null,
      });
    });
  }

  private async refreshArchivedThreadMetadata(
    filter?: string,
    diagnostics?: JsonRpcObserverDiagnostics,
  ): Promise<void> {
    const cacheKey = buildThreadMetadataCacheKey(filter);
    const generation = this.archivedThreadListingGeneration;
    const inFlight = this.archivedThreadMetadataInFlightByFilter.get(cacheKey);
    if (inFlight?.generation === generation) {
      return await inFlight.pending;
    }

    // Messaging's archive-membership reconciliation can join these exact
    // provider pages. It still owns its independent cleanup admission fence.
    const archiveDiagnostics = diagnostics && {
      ...diagnostics, callerReason: `${diagnostics.callerReason ?? "thread-list"}:archived-metadata`,
    };
    const pending = this.readThreadInventory({ archived: true, filter }, archiveDiagnostics, generation)
      .then(({ threads, completeArchiveMetadata }) => {
        if (completeArchiveMetadata && generation === this.archivedThreadListingGeneration) {
          this.rememberArchivedThreadMetadata(cacheKey, generation, filterVisibleCodexThreads(threads));
        }
      })
      .finally(() => {
        // Keep the last successful rows. Repeated displays of an unavailable
        // archive retry at the normal refresh cadence, including on a cached index.
        if (generation === this.archivedThreadListingGeneration
          && !this.isArchivedThreadMetadataFresh(this.archivedThreadMetadataByFilter.get(cacheKey)?.refreshedAt)) {
          this.archivedMetadataFailures.delete(cacheKey);
          if (this.archivedMetadataFailures.size >= MAX_ARCHIVED_METADATA_RETRY_FILTERS) {
            this.archivedMetadataFailures.delete(this.archivedMetadataFailures.keys().next().value!);
          }
          this.archivedMetadataFailures.set(cacheKey, Date.now());
        }
        if (this.archivedThreadMetadataInFlightByFilter.get(cacheKey)?.pending === pending) {
          this.archivedThreadMetadataInFlightByFilter.delete(cacheKey);
        }
      });

    this.archivedThreadMetadataInFlightByFilter.set(cacheKey, { generation, pending });
    return await pending;
  }

  /** `listArchiveCleanupThreadsPage` honors `sortKey: "updated_at"`. */
  readonly archiveCleanupRecencyReads = true;

  /** Archive safety reads own their cursor and pace each page and discovery
   * separately. No navigation overlays, native-worker reconciliation or
   * scheduled archived metadata walk belongs on this read-only path. */
  async readArchiveCleanupThreadSummary(
    threadId: string,
    checkpoint: () => Promise<void>,
    options?: { directoryFilter?: (cwd: string | undefined) => Promise<boolean> },
  ): Promise<AppServerThreadSummary> {
    await this.ensureInitialized();
    await checkpoint();
    const result = await requestWithThreadMetadataReadRetry(async () =>
      await this.connection.request("thread/read", { threadId, includeTurns: false },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    );
    const rows = extractThreadsFromValue({ data: [asRecord(result)?.thread] }, this.threadListTextCache);
    const raw = rows.find((row) => row.id === threadId);
    if (!raw) throw new Error(`Thread metadata was not found: ${threadId}`);
    const threads = await this.enrichRawThreadDirectories([raw], "thread-list", {
      checkpoint,
      strict: true,
      concurrency: 1,
      ...(options?.directoryFilter ? { directoryFilter: options.directoryFilter } : {}),
    });
    return threads[0]!;
  }

  /** Enrich a retained identity inventory without rereading provider membership.
   * Callers supply scan-local observations; these never authorize removal. */
  async enrichArchiveCleanupThreads(threads: AppServerThreadSummary[], params: {
    checkpoint: () => Promise<void>;
    directoryObservations: Map<string, Promise<ThreadDirectoryEnrichment>>;
    directoryFilter?: (cwd: string | undefined) => Promise<boolean>;
  }): Promise<AppServerThreadSummary[]> {
    return await this.enrichRawThreadDirectories(threads as RawCodexThreadSummary[], "thread-list", {
      ...params, strict: true, concurrency: 1,
    });
  }

  async listArchiveCleanupThreadsPage(params: {
    archived: boolean;
    /** Exact provider cwd for a scoped archived-owner check. */
    cwd?: string;
    cursor?: string;
    limit: number;
    checkpoint: () => Promise<void>;
    /** Candidate discovery also bounds title/preview normalization, even
     * when it deliberately defers all Git discovery to the coordinator. */
    rowCheckpoint?: () => Promise<void>;
    directoryObservations?: Map<string, Promise<ThreadDirectoryEnrichment>>;
    /** Admission still reads every identity; only disjoint Git probes skip. */
    directoryFilter?: (cwd: string | undefined) => Promise<boolean>;
    /**
     * `updated_at` reads newest-changed rows first, for archive admission's
     * incremental check. Complete inventories keep `created_at`, whose cursor
     * activity cannot reorder.
     */
    sortKey?: "created_at" | "updated_at";
  }): Promise<{ threads: AppServerThreadSummary[]; nextCursor?: string }> {
    await this.ensureInitialized();
    const result = await requestWithFallbacks({
      listingDiagnostics: this.host.listingDiagnostics,
      client: this.connection,
      diagnostics: { callerReason: "archive-cleanup" },
      methods: ["thread/list"] as CodexClientRequestMethod[],
      // A compatibility fallback that drops source/archived/page filters is
      // an incomplete safety inventory, even if the provider accepts it.
      payloads: [{
        archived: params.archived, cursor: params.cursor, limit: params.limit,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        // Title/turn updates must not move an existing checkout user across
        // the cursor while the paced safety inventory is being read.
        sortKey: params.sortKey ?? "created_at", sourceKinds: CODEX_WORKTREE_SAFETY_SOURCE_KINDS, useStateDbOnly: true,
      } satisfies CodexThreadListParams],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    let page: RawCodexThreadListPage;
    if (params.rowCheckpoint) {
      if (extractThreadRecords(result).length > params.limit) throw new Error("Archive discovery exceeded the requested provider page budget.");
      const summaries: RawCodexThreadSummary[] = [];
      const iterator = threadSummariesFromValue(result, this.threadListTextCache);
      while (true) {
        await params.rowCheckpoint();
        const next = iterator.next();
        if (next.done) break;
        summaries.push(next.value);
      }
      const record = asRecord(result);
      page = { threads: sortThreadSummaries(summaries),
        nextCursor: record ? pickString(record, ["nextCursor", "next_cursor", "after"]) : undefined };
    } else {
      page = extractThreadListPage(result, this.threadListTextCache);
    }
    if (page.threads.length > params.limit) throw new Error("Archive discovery exceeded the requested provider page budget.");
    // Native code-review children inherit their parent's cwd and have no
    // independent checkout to restore, even after retirement. Completed
    // Guardian approvals are also excluded from active checkout users. Keep
    // active/uncertain reviews and every ordinary thread or worker.
    const checkoutUsers = page.threads.filter((thread) =>
      (thread.codexThreadSourceKind !== "subAgentReview"
        && (params.archived || thread.codexThreadSourceKind !== "guardian_review"))
      || (thread.threadStatus !== "idle" && thread.threadStatus !== "notLoaded"),
    );
    const threads = await this.enrichRawThreadDirectories(checkoutUsers, "thread-list", {
      checkpoint: params.checkpoint,
      strict: true,
      concurrency: 1,
      directoryObservations: params.directoryObservations,
      directoryFilter: params.directoryFilter,
      rowCheckpoint: params.rowCheckpoint,
    });
    return { threads: hydrateMissingLinkedDirectoriesFromSiblingRepos(threads), nextCursor: page.nextCursor };
  }

  private async enrichThreads(
    threads: RawCodexThreadSummary[],
    options: { enrichDirectories: boolean; revalidateDirectories?: boolean },
  ): Promise<AppServerThreadSummary[]> {
    if (!options.enrichDirectories) {
      return threads.map((thread) => {
        const {
          codexThreadSourceKind: _codexThreadSourceKind,
          originator: _originator,
          path: _path,
          ...publicThread
        } = thread;
        const projectKey = publicThread.projectKey?.trim() || undefined;
        const remembered = projectKey ? this.lastDirectoryEnrichment.get(path.resolve(projectKey)) : undefined;
        return {
          ...publicThread,
          projectKey,
          gitBranch: publicThread.gitBranch,
          linkedDirectories: remembered?.linkedDirectories ?? buildProjectKeyLinkedDirectories(projectKey),
          observedGitBranch: remembered?.observedGitBranch,
          source: "codex" as const,
        };
      });
    }

    const enrichedThreads = await this.enrichRawThreadDirectories(
      threads, options.revalidateDirectories ? "verified-directory-list" : "thread-list",
    );

    return hydrateMissingLinkedDirectoriesFromSiblingRepos(enrichedThreads);
  }

  async enrichThreadDirectories(
    threads: AppServerThreadSummary[],
    caller: DirectoryEnrichmentCaller = "explicit-enrichment",
  ): Promise<AppServerThreadSummary[]> {
    const enrichedThreads = await this.enrichRawThreadDirectories(
      threads as RawCodexThreadSummary[],
      caller,
    );
    return hydrateMissingLinkedDirectoriesFromSiblingRepos(enrichedThreads);
  }

  private async enrichRawThreadDirectories(
    threads: RawCodexThreadSummary[],
    caller: DirectoryEnrichmentCaller,
    background?: {
      checkpoint: () => Promise<void>; strict: boolean; concurrency: number;
      directoryObservations?: Map<string, Promise<ThreadDirectoryEnrichment>>;
      directoryFilter?: (cwd: string | undefined) => Promise<boolean>;
      rowCheckpoint?: () => Promise<void>;
    },
  ): Promise<EnrichedCodexThread[]> {
    const enrichedThreads: Array<EnrichedCodexThread | undefined> = [];
    // A listing can span many mapper batches and contain hundreds of threads
    // sharing one checkout. Validate each directory once for this observation,
    // including failures, rather than once for every row. The next listing
    // observes it again so external workspace changes remain visible.
    const directories = background?.directoryObservations ?? new Map<string, Promise<ThreadDirectoryEnrichment>>();

    for await (const enrichedThread of new IterableMapper(
      threads.map((thread, index) => ({ index, thread })),
      async ({ index, thread }): Promise<{
        index: number;
        thread: EnrichedCodexThread;
      }> => {
        await background?.rowCheckpoint?.();
        const projectKey = await resolveThreadProjectKey(thread);
        let enrichment: ThreadDirectoryEnrichment;
        try {
          if (background?.directoryFilter && !await background.directoryFilter(projectKey)) {
            enrichment = { linkedDirectories: buildProjectKeyLinkedDirectories(projectKey) };
          } else {
            const directoryKey = projectKey ? path.resolve(projectKey) : "";
            let pending = directories.get(directoryKey);
            if (!pending) {
              // Publish the scan-local observation before yielding so
              // concurrent rows cannot start their own checkout reads.
              pending = background
                ? background.checkpoint().then(() => this.threadDirectoryEnricher(projectKey, caller))
                : this.threadDirectoryEnricher(projectKey, caller);
              directories.set(directoryKey, pending);
            }
            enrichment = await pending;
            if (projectKey) this.lastDirectoryEnrichment.set(path.resolve(projectKey), enrichment);
          }
        } catch (error) {
          if (background?.strict) throw error;
          this.host.logger.warn("thread directory enrichment failed", {
            threadId: thread.id,
            projectKey,
            error: error instanceof Error ? error.message : String(error),
          });
          enrichment = {
            linkedDirectories: buildProjectKeyLinkedDirectories(projectKey),
          };
        }
        const {
          codexThreadSourceKind: _codexThreadSourceKind,
          originator: _originator,
          path: _path,
          ...publicThread
        } = thread;
        return {
          index,
          thread: {
            ...publicThread,
            projectKey,
            gitBranch: thread.gitBranch,
            linkedDirectories: enrichment.linkedDirectories,
            observedGitBranch: enrichment.observedGitBranch,
            source: "codex" as const,
          },
        };
      },
      {
        concurrency: background?.concurrency ?? THREAD_DIRECTORY_ENRICHMENT_CONCURRENCY,
        maxUnread: THREAD_DIRECTORY_ENRICHMENT_MAX_UNREAD,
      },
    )) {
      enrichedThreads[enrichedThread.index] = enrichedThread.thread;
    }

    return enrichedThreads.filter(
      (thread): thread is EnrichedCodexThread => Boolean(thread),
    );
  }

  async listSkills(params?: {
    cwd?: string;
    cwds?: string[];
  }): Promise<SkillCatalogEntry[]> {
    await this.ensureInitialized();

    const cwds = [
      ...new Set(
        [...(params?.cwds ?? []), params?.cwd].filter(
          (cwd): cwd is string => typeof cwd === "string" && cwd.trim().length > 0
        )
      ),
    ];
    // Launchpads may have no active thread watching their repository. A
    // picker refresh must discover external additions/removals on disk too.
    const payload: CodexSkillsListParams = { cwds, forceReload: true };
    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["skills/list"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    });

    return extractSkillCatalog(result);
  }

  private async resolveMcpApp(
    request: ReadMcpAppRequest,
    resume: () => Promise<Omit<Parameters<typeof buildThreadResumePayloads>[0], "threadId">>,
  ) {
    const { backend, threadId, turnId, itemId } = request;
    if (backend !== "codex" || ![threadId, turnId, itemId].every(id => typeof id === "string" && id.trim())) {
      throw new Error("Missing Codex app invocation.");
    }
    await this.ensureInitialized();
    if (!this.getProtocolCompatibility().supportsThreadScopedMcpServerStatus) {
      throw new Error("Update Codex to open apps with thread-scoped permissions.");
    }
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const rpc = (method: string, params: object) => {
      let deadline = timeoutMs;
      if (method === "mcpServerStatus/list") deadline = this.options.mcpInventoryTimeoutMs ?? DEFAULT_MCP_INVENTORY_TIMEOUT_MS;
      if (method === "mcpServer/resource/read") deadline = DEFAULT_FULL_MCP_INVENTORY_TIMEOUT_MS;
      if (method === "mcpServer/tool/call") deadline = MCP_TOOL_TRANSPORT_TIMEOUT_MS;
      return this.connection.request(method, params, deadline);
    };
    const preflight = async () => {
      let item: CodexThreadItem | undefined;
      try {
        const response = await rpc("thread/items/read", { threadId, turnId, itemIds: [itemId] } satisfies CodexThreadItemsReadParams) as CodexThreadItemsReadResponse;
        const entry = response.data.length === 1 ? response.data[0] : undefined;
        if (entry?.turnId === turnId && entry.item.id === itemId) item = entry.item;
      } catch (error) {
        if (!isMethodUnavailableError(error, "thread/items/read")) throw error;
        const matches = await listCodexThreadItems({ client: this.connection, threadId, turnId, itemId, timeoutMs });
        if (matches.length === 1) item = matches[0];
      }
      const app = resolveMcpAppItem(item);
      const registration = await readMcpAppRegistration(rpc, threadId, app.item);
      return { ...app, registration, rpc };
    };
    try {
      return await preflight();
    } catch (error) {
      if (!isThreadNotFoundError(error)) throw error;
      await requestWithFallbacks({
        client: this.createThreadOperationConnection(), methods: ["thread/resume"],
        payloads: buildThreadResumePayloads({ ...await resume(), threadId }, this.getProtocolCompatibility()), timeoutMs,
      });
      return await preflight();
    }
  }

  async readMcpApp(
    request: ReadMcpAppRequest,
    resume: () => Promise<Omit<Parameters<typeof buildThreadResumePayloads>[0], "threadId">>,
  ) {
    const { item, uri, registration, rpc } = await this.resolveMcpApp(request, resume);
    return await readMcpAppDocument(rpc, request, item, uri, registration);
  }

  async callMcpAppTool(
    request: CallMcpAppToolRequest,
    resume: () => Promise<Omit<Parameters<typeof buildThreadResumePayloads>[0], "threadId">>,
  ) {
    const { item, registration, rpc } = await this.resolveMcpApp(request, resume);
    return await callMcpAppTool(rpc, request, item, registration);
  }

  async listMcpServers(params: {
    threadId?: string;
    detail: CodexMcpInventoryDetail;
  }): Promise<CodexMcpServerSummary[]> {
    await this.ensureInitialized();

    const timeoutMs = this.options.mcpInventoryTimeoutMs
      ?? this.options.requestTimeoutMs
      ?? (params.detail === "full"
        ? DEFAULT_FULL_MCP_INVENTORY_TIMEOUT_MS
        : DEFAULT_MCP_INVENTORY_TIMEOUT_MS);

    const listPages = async (threadId?: string) => {
      const servers: CodexMcpServerSummary[] = [];
      const contextKey = threadId ? `thread:${threadId}` : "global";
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await requestWithFallbacks({
          client: this.connection,
          methods: ["mcpServerStatus/list"],
          payloads: [{
            ...(threadId ? { threadId } : {}),
            detail: params.detail,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }],
          timeoutMs,
        });
        const page = readMcpServerStatusPage(result, params.detail);
        servers.push(...page.servers);
        cursor = page.nextCursor;
        if (cursor) {
          if (seenCursors.has(cursor)) {
            throw new Error("codex_mcp_inventory_repeated_cursor");
          }
          seenCursors.add(cursor);
        }
      } while (cursor);

      const names = new Set<string>();
      const ambiguous = new Set<string>();
      for (const server of servers) {
        if (names.has(server.name)) ambiguous.add(server.name);
        names.add(server.name);
      }
      return servers
        .map((server) => {
          // Without an environment selector the login RPC resolves by name.
          if (server.environmentId === null && ambiguous.has(server.name)) delete server.environmentId;
          const startup = this.mcpStartupStatusByContext
            .get(contextKey)
            ?.get(server.name);
          return startup
            ? {
                ...server,
                startupStatus: startup.status,
                ...(startup.error ? { startupError: startup.error } : {}),
              }
            : server;
        })
        .sort((left, right) => left.name.localeCompare(right.name));
    };

    if (!params.threadId) {
      return await listPages();
    }
    try {
      return await listPages(params.threadId);
    } catch (error) {
      if (!isThreadNotFoundError(error)) {
        throw error;
      }
      // A profile inventory is useful to display, but cannot identify the
      // registration of a missing thread for a scoped login.
      return (await listPages()).map(({ environmentId: _scope, ...server }) => server);
    }
  }

  async reloadMcpConfig(): Promise<void> {
    await this.ensureInitialized();
    this.mcpStartupStatusByContext.clear();
    await requestWithFallbacks({
      client: this.connection,
      methods: ["config/mcpServer/reload"],
      payloads: [undefined],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
  }

  async startMcpServerOAuthLogin(params: {
    name: string;
    threadId?: string;
    environmentId?: string | null;
  }): Promise<{ authorizationUrl: string; loginId?: string }> {
    if (!params.name.trim()) {
      throw new Error("MCP server name is required");
    }
    await this.ensureInitialized();
    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["mcpServer/oauth/login"],
      payloads: [{ ...params, timeoutSecs: 120 }],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    const authorizationUrl = readStringFromRecord(result, "authorizationUrl");
    if (!authorizationUrl) {
      throw new Error("codex_mcp_oauth_login_missing_authorization_url");
    }
    const loginId = readStringFromRecord(result, "loginId");
    return { authorizationUrl, ...(loginId ? { loginId } : {}) };
  }

  async removeMcpServer(params: { name: string }): Promise<void> {
    if (!params.name.trim()) {
      throw new Error("MCP server name is required");
    }
    await this.ensureInitialized();
    const quotedName = `"${params.name
      .replaceAll("\\", "\\\\")
      .replaceAll("\"", "\\\"")}"`;
    const payload: CodexConfigValueWriteParams = {
      keyPath: `mcp_servers.${quotedName}`,
      value: null,
      mergeStrategy: "replace",
    };
    await requestWithFallbacks({
      client: this.connection,
      methods: ["config/value/write"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    for (const statuses of this.mcpStartupStatusByContext.values()) {
      statuses.delete(params.name);
    }
    await this.reloadMcpConfig();
    const remaining = await this.listMcpServers({
      detail: "toolsAndAuthOnly",
    });
    if (remaining.some((server) => server.name === params.name)) {
      throw new Error(
        `${params.name} is managed by another Codex config layer and could not be removed`,
      );
    }
  }

  /**
   * The model and effort one helper turn runs, by the shared helper model
   * rule. Reuses the catalog from the last `model/list`, so a title, diff, or
   * tool-output summary never fetches a list of its own; the catalog is read
   * once only while nothing has been listed yet. Refresh updates it.
   */
  async resolveHelperModelSelection(params: {
    helper: HelperModelId;
    model?: string;
    reasoningEffort?: string;
  }): Promise<HelperModelResolution> {
    await this.ensureModelCatalog();
    const resolution = resolveHelperModel({
      helper: params.helper,
      settings: this.options.readHelperModelSettings?.(),
      models: this.modelCatalog,
      catalogRead: this.hasReadModelCatalog,
      requestedModel: params.model,
      requestedReasoningEffort: params.reasoningEffort,
    });
    const skipped = [
      resolution.unavailableHelperModel,
      resolution.unavailableDefaultModel,
    ].filter((model): model is string => model !== undefined);
    const warningKey = `${params.helper}:${skipped.join(",")}`;
    if (skipped.length > 0 && !this.helperModelWarnings.has(warningKey)) {
      this.helperModelWarnings.add(warningKey);
      this.host.logger.warn("helper model not offered by Codex", {
        helper: params.helper,
        skipped,
        model: resolution.model,
        source: resolution.source,
      });
    }
    return resolution;
  }

  private async ensureModelCatalog(): Promise<void> {
    // A successful empty catalog is authoritative. A failed read can be retried.
    if (this.hasReadModelCatalog) return;
    this.initialModelCatalogRead ??= this.listModels()
      .catch((error: unknown) => {
        this.host.logger.warn("model/list for turn input failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => { this.initialModelCatalogRead = null; });
    await this.initialModelCatalogRead;
  }

  private async loadAdmittedModelCatalog(): Promise<void> {
    // Already inside the operation's admission. Re-entering the lifecycle
    // barrier could wait on a recovery that is itself draining this RPC.
    const read = this.admittedCatalogRead ??= this.requestModelCatalog(
      undefined, undefined, this.rawConnection,
    );
    try {
      await read;
    } finally {
      if (this.admittedCatalogRead === read) this.admittedCatalogRead = undefined;
    }
  }

  private withSupportedPersistentEffort(params: unknown): unknown {
    const request = asRecord(params);
    if (request?.effort !== "persistent") return params;
    const threadId = pickString(request, ["threadId"]);
    const provider = threadId && this.reportedModelProviderForThread(threadId);
    const id = pickString(request, ["model"]);
    // Build once on first Persistent dispatch per accepted catalog. Keep
    // the first listing for duplicate ids, as the ordered picker does.
    if (!this.persistentCatalogIndex) {
      const index = new Map<string, BackendModelOption>();
      for (const entry of this.modelCatalog) {
        const key = entry.id;
        if (!index.has(key)) index.set(key, entry);
      }
      this.persistentCatalogIndex = index;
    }
    const model = id ? this.persistentCatalogIndex.get(id) : undefined;
    if (!this.getProtocolCompatibility().supportsPersistentEffort
      || (provider && provider !== "openai") || !id || parseCodexProviderModelId(id).providerId
      || !model?.reasoningEfforts?.length) {
      throw new Error("Persistent requires Codex 0.151.0 or later and a supported model on the active provider.");
    }
    if (model.reasoningEfforts.includes("persistent")) return params;

    // A saved selection can outlive a catalog refresh. Match Codex's
    // model_catalog_settings fallback in both fields, since a collaboration
    // mode replaces the entire top-level model/effort pair.
    const effort = normalizeCodexReasoningEffort(model.defaultReasoningEffort);
    if (!effort || !model.reasoningEfforts.includes(effort)) {
      throw new Error("Persistent is unavailable for this model. Choose a supported effort.");
    }
    const mode = asRecord(request.collaborationMode);
    return {
      ...request,
      effort,
      ...(mode ? { collaborationMode: {
        ...mode,
        settings: { ...asRecord(mode.settings), reasoning_effort: effort },
      } } : {}),
    };
  }

  private async supportsTurnAudio(input: AppServerTurnInputItem[], model: string | undefined): Promise<boolean> {
    if (!model || !input.some((item) => (item.type === "file" || item.type === "localFile")
      && audioMimeForTurnInput(item))) return false;
    await this.ensureModelCatalog();
    const upstreamModel = parseCodexProviderModelId(model).model;
    return this.modelCatalog.some((entry) => entry.id === upstreamModel && entry.supportsAudio === true);
  }

  async listModels(
    diagnostics?: JsonRpcObserverDiagnostics,
  ): Promise<BackendModelOption[]> {
    await this.ensureInitialized();
    return this.requestModelCatalog(diagnostics);
  }

  /** Background discovery must never wake Codex or reset its idle time. */
  async listModelsIfRunning(
    diagnostics?: JsonRpcObserverDiagnostics,
    sameAccount?: () => boolean,
  ): Promise<BackendModelOption[] | undefined> {
    if (!this.initialized || !this.hasAppServerProcess() || this.isAuthenticationRequired()) return undefined;
    return withCodexRequestActivity({ countsAsActivity: false }, () => this.requestModelCatalog(diagnostics, sameAccount));
  }

  private async requestModelCatalog(
    diagnostics?: JsonRpcObserverDiagnostics,
    sameAccount?: () => boolean,
    client: Pick<JsonRpcConnection, "request"> = this.connection,
  ): Promise<BackendModelOption[]> {
    const startedAt = performance.now();
    const generation = this.closeGeneration;
    const revision = ++this.modelCatalogRequestRevision;
    const payload: CodexModelListParams = {};
    const result = await requestWithFallbacks({
      client,
      diagnostics,
      methods: ["model/list"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    });
    if (generation !== this.closeGeneration || !this.initialized || this.retired) {
      throw new Error("codex app server changed during model/list");
    }

    const parsed = usesGeneratedCodexModelListResponse(this.initializeResult?.userAgent)
      ? parseConsumedCodexModelListResponse(result, this.host.logger)
      : undefined;
    const models = parsed ? extractGeneratedModelOptions(parsed) : extractModelOptions(result);
    // Older servers can advertise arbitrary strings without implementing the
    // native Persistent turn budget. Never offer that as a selectable mode.
    if (!this.getProtocolCompatibility().supportsPersistentEffort) {
      for (const model of models) {
        if (model.reasoningEfforts?.includes("persistent")) {
          model.reasoningEfforts = model.reasoningEfforts.filter((effort) => effort !== "persistent");
          model.supportsReasoning = model.reasoningEfforts.length > 0;
        }
        if (model.defaultReasoningEffort === "persistent") delete model.defaultReasoningEffort;
      }
    }
    // A later successful read supersedes this one. A failed overlapping
    // request must not prevent the last good catalog from reaching helpers.
    if (revision > this.modelCatalogSuccessRevision && (sameAccount?.() ?? true)) {
      this.modelCatalogSuccessRevision = revision;
      this.modelCatalog = models;
      this.persistentCatalogIndex = undefined;
      this.hasReadModelCatalog = true;
      this.helperModelWarnings.clear();
    }
    this.host.logger.info("model/list", {
      durationMs: Math.round(performance.now() - startedAt),
      normalizedModelIds: models.map((model) => model.id),
    });
    this.host.logger.debug("model/list raw models", {
      rawModels: parsed ? summarizeGeneratedModelList(parsed) : summarizeRawModelList(result),
    });

    return models;
  }

  async readAccount(): Promise<BackendAccountSummary> {
    await this.ensureInitialized();

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["account/read"],
      payloads: [{ refreshToken: false }, { refresh_token: false }, {}],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    });

    return extractAccountSummary(result);
  }

  async readRateLimits(): Promise<BackendRateLimitSummary[]> {
    await this.ensureInitialized();

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["account/rateLimits/read"],
      payloads: [{}],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    });

    return extractRateLimitSummaries(result);
  }

  async readAccountUsage(): Promise<unknown> {
    await this.ensureInitialized();

    return await requestWithFallbacks({
      client: this.connection,
      methods: ["account/usage/read"],
      payloads: [{}],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
  }

  /**
   * The PwrAgent-configured model provider a thread runs on, as Codex last
   * reported it. Undefined for Codex's default provider and for threads this
   * connection has not read yet.
   */
  modelProviderForThread(threadId: string): string | undefined {
    return this.modelProviderTranslator?.providerForThread(threadId);
  }

  /**
   * The model provider Codex last reported for a thread, whether or not
   * PwrAgent configured it: `openai` for Codex's default. Undefined when this
   * connection has not been told, which callers must treat as unknown.
   */
  reportedModelProviderForThread(threadId: string): string | undefined {
    return this.modelProviderTranslator?.reportedProviderForThread(threadId);
  }

  private async readReportedThreadUsage(threadId: string) {
    let usage: Record<string, unknown> | undefined;
    try {
      const result = asRecord(await this.connection.request("account/usage/read", { threadId },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
      const reported = asRecord(result?.threadUsage);
      if (reported?.threadId === threadId) usage = reported;
    } catch (error) {
      this.host.logger.debug("thread pricing snapshot unavailable", { threadId, error: String(error) });
    }
    return { usage, nativeUsageUsdMicros: usageCount(usage?.nativeUsageUsdMicros) };
  }

  async readThreadPricingSnapshot(threadId: string, scope: "full" | "native-usage" = "full"): Promise<ThreadPricingSnapshot> {
    await this.ensureInitialized();
    const key = `${scope}:${threadId}`;
    const existing = this.pricingSnapshotReads.get(key);
    if (existing) return await existing;
    const pending = this.runAdmittedRequest(async () => {
      if (scope === "native-usage") {
        const { nativeUsageUsdMicros } = await this.readReportedThreadUsage(threadId);
        return nativeUsageUsdMicros === undefined ? {} : { nativeUsageUsdMicros };
      }
      const result = await this.connection.request("thread/read", { threadId, includeTurns: false },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      const thread = asRecord(asRecord(result)?.thread);
      if (thread?.id !== threadId) return {};
      const modelProvider = pickString(thread, ["modelProvider"]);
      const qualifyModel = (model: string | undefined): string | undefined =>
        model && modelProvider && modelProvider !== "openai" && !model.startsWith("@")
          ? formatCodexProviderModelId(modelProvider, model) : model;
      const model = qualifyModel(pickString(thread, ["model"]));
      const { usage, nativeUsageUsdMicros } = await this.readReportedThreadUsage(threadId);
      const estimatedCostMicros = usageCount(usage?.estimatedUsageUsdMicros);
      const snapshot: ThreadPricingSnapshot = {
        model,
        ...(nativeUsageUsdMicros !== undefined ? { nativeUsageUsdMicros } : {}),
        ...(estimatedCostMicros !== undefined ? { estimatedCostMicros, pricingSource: "provider" } : {}),
      };
      // A live notification may arrive (or invalidate the tokens) during the read.
      const live = this.liveUsageSnapshots.get(threadId);
      if (live?.tokens) return {
        ...snapshot, model: model ?? live.model, tokens: live.tokens,
        ...(live.serviceTier ? { serviceTier: live.serviceTier } : {}),
      };
      if (!Array.isArray(usage?.groups) || !usage.groups.length) return snapshot;
      const groups = usage.groups.map((group) => asRecord(group) ?? {});
      const sum = (key: string): number | undefined => {
        let total = 0;
        for (const group of groups) {
          const value = usageCount(group[key]);
          if (value === undefined) return undefined;
          total += value;
        }
        return usageCount(total);
      };
      const tokens: ThreadUsageTokenBreakdown = {
        inputTokens: sum("inputTokens"), cachedInputTokens: sum("cachedInputTokens"),
        uncachedInputTokens: sum("netNewInputTokens"), outputTokens: sum("outputTokens"), totalTokens: sum("totalTokens"),
      };
      return { ...snapshot, tokens, pricingSource: "provider" as const,
        ...(estimatedCostMicros === undefined ? { groups: groups.map((group) => {
          const recordedModel = pickString(group, ["model"]);
          const speed = pickString(group, ["speed"]);
          return {
            // A provider's plain model id must not borrow OpenAI's price.
            model: qualifyModel(recordedModel),
            serviceTier: speed === "fast" ? "priority" : speed,
            tokens: {
              inputTokens: usageCount(group.inputTokens), cachedInputTokens: usageCount(group.cachedInputTokens),
              uncachedInputTokens: usageCount(group.netNewInputTokens), outputTokens: usageCount(group.outputTokens),
              totalTokens: usageCount(group.totalTokens),
            },
          };
        }) } : {}),
      };
    });
    this.pricingSnapshotReads.set(key, pending);
    try {
      return await pending;
    } finally {
      this.pricingSnapshotReads.delete(key);
    }
  }

  /** Exact server-reported ancestry, using live metadata before metadata-only history pages. */
  async readTurnRoot(params: { threadId: string; turnId: string }): Promise<string | undefined> {
    await this.ensureInitialized();
    const key = `${params.threadId}:${params.turnId}`;
    if (this.turnRoots.has(key)) return this.turnRoots.get(key) ?? undefined;
    if (!this.getProtocolCompatibility().supportsTurnAncestry) return undefined;
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.connection.request("thread/turns/list", {
        threadId: params.threadId,
        ...(cursor ? { cursor } : {}),
        limit: CODEX_THREAD_HISTORY_PAGE_SIZE,
        sortDirection: "desc",
        itemsView: "notLoaded",
      } satisfies CodexThreadTurnsListParams,
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS) as CodexThreadTurnsListResponse;
      const turn = page.data.find((turn) => turn.id === params.turnId);
      if (turn) {
        const root = typeof turn.rootTurnId === "string" ? turn.rootTurnId : null;
        rememberBoundedMap(this.turnRoots, key, root, 1_000);
        return root ?? undefined;
      }
      cursor = page.nextCursor ?? undefined;
      if (!cursor || seen.has(cursor)) return undefined;
      seen.add(cursor);
    } while (cursor);
    return undefined;
  }

  /**
   * One turn's replay, normalized through the same adapter as a history page,
   * so its messages carry the same parts: a turn's tool screenshots attach to
   * its final reply. Reads only that turn's items, never a transcript page.
   */
  async readThreadTurn(params: {
    threadId: string;
    turnId: string;
    resolvingOutput?: boolean;
  }): Promise<AppServerThreadReplay> {
    await this.ensureInitialized();
    const items = await listCodexThreadItems({
      client: this.connection,
      threadId: params.threadId,
      turnId: params.turnId,
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    return extractThreadReplayFromReadResult({ thread: {
      id: params.threadId, turns: [{ id: params.turnId, items }],
    } }, { threadId: params.threadId, resolvingOutput: params.resolvingOutput });
  }

  /** A single invocation's bodies, with no claim about its transcript group. */
  async readThreadToolInvocation(params: {
    threadId: string;
    turnId: string;
    itemId: string;
  }): Promise<AppServerThreadActivityDetail[]> {
    if (!params.threadId || !params.turnId || !params.itemId) throw new Error("Invalid tool invocation detail request.");
    await this.ensureInitialized();
    let items: CodexThreadItem[] | undefined;
    try {
      // initialize deliberately opts into experimentalApi. Exact invocation
      // reads are isolated from replay: one item cannot establish a group.
      const payload = { threadId: params.threadId, turnId: params.turnId, itemIds: [params.itemId] } satisfies CodexThreadItemsReadParams;
      const response = await requestWithThreadMetadataReadRetry(async () =>
        await this.connection.request("thread/items/read", payload,
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
      ) as CodexThreadItemsReadResponse;
      const entry = Array.isArray(response?.data) && response.data.length === 1 ? response.data[0] : undefined;
      if (entry?.turnId === params.turnId && !entry.outputDeferred && entry.item?.id === params.itemId && entry.item.type === "commandExecution") {
        items = [{ ...entry.item, ...codexItemTimes(entry.item, entry) }];
      }
    } catch (error) {
      if (!isMethodUnavailableError(error, "thread/items/read")) throw error;
    }
    // Older servers enumerate only the requested turn. Select the raw item
    // before normalization so adjacent commands cannot become its details.
    items ??= (await listCodexThreadItems({
      client: this.connection, threadId: params.threadId, turnId: params.turnId,
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    })).filter((item) => item.id === params.itemId && item.type === "commandExecution");
    if (items.length !== 1) throw new Error("Tool invocation details are no longer available. Reload the thread.");
    const replay = extractThreadReplayFromReadResult({ thread: { id: params.threadId,
      turns: [{ id: params.turnId, items }],
    } }, { threadId: params.threadId });
    return replay.entries.flatMap((entry) => entry.type === "activity" ? entry.details : []);
  }

  async readThreadActivity(params: {
    threadId: string;
    turnId: string;
    entryId: string;
    itemIds?: string[];
  }): Promise<AppServerThreadActivityEntry> {
    const ids = params.itemIds;
    if (ids && ids.length > 0 && ids.length <= 100
      && ids.every((id) => typeof id === "string" && id.length > 0)
      && new Set(ids).size === ids.length && params.entryId === `activity-${ids[0]}`) {
      await this.ensureInitialized();
      try {
        // initialize deliberately opts into experimentalApi. This endpoint is
        // for an already-discovered group, never transcript enumeration.
        const payload = { threadId: params.threadId, turnId: params.turnId, itemIds: ids } satisfies CodexThreadItemsReadParams;
        const response = await requestWithThreadMetadataReadRetry(async () =>
          await this.connection.request("thread/items/read", payload,
            this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
        ) as CodexThreadItemsReadResponse;
        const remaining = new Set(ids);
        const valid = Array.isArray(response?.data) && response.data.length === ids.length
          && response.data.every((entry) => entry?.turnId === params.turnId && !entry.outputDeferred
            && (entry.item?.type === "commandExecution" || entry.item?.type === "mcpToolCall")
            && remaining.delete(entry.item.id));
        if (valid) {
          // Envelopes arrive in canonical stored order, not request order.
          // The viewer retains the original row's timestamps and turn status.
          const replay = extractThreadReplayFromReadResult({ thread: { id: params.threadId,
            turns: [{ id: params.turnId, items: response.data.map((entry) => ({ ...entry.item, ...codexItemTimes(entry.item, entry) })) }],
          } }, { threadId: params.threadId, resolvingOutput: true });
          const entry = replay.entries.find((candidate) => candidate.type === "activity" && candidate.id === params.entryId);
          if (entry?.type === "activity") return entry;
        }
      } catch (error) {
        if (!isMethodUnavailableError(error, "thread/items/read")) throw error;
      }
    }
    // No transcript file, whole-thread replay, or accounting read is needed.
    // Several rows or viewers can expand the same turn before its last page
    // arrives. Share that walk and its index only while the read is pending.
    const key = JSON.stringify([this.closeGeneration, params.threadId, params.turnId]);
    let pending = this.activityReadsByTurn.get(key);
    if (!pending) {
      pending = this.readThreadTurn({ threadId: params.threadId, turnId: params.turnId, resolvingOutput: true })
        .then((replay) => {
          const activities = new Map<string, AppServerThreadActivityEntry>();
          for (const entry of replay.entries) {
            if (entry.type === "activity") activities.set(entry.id, entry);
          }
          return activities;
        })
        .finally(() => this.activityReadsByTurn.delete(key));
      this.activityReadsByTurn.set(key, pending);
    }
    const entry = (await pending).get(params.entryId);
    if (!entry) throw new Error("Activity details are no longer available. Reload the thread.");
    return entry;
  }

  async readThreadName(threadId: string): Promise<string | undefined> {
    await this.ensureInitialized();
    const result = await requestWithThreadMetadataReadRetry(async () =>
      await this.connection.request("thread/read", { threadId, includeTurns: false },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    ) as CodexThreadReadResponse;
    if (result.thread?.id !== threadId) throw new Error(`Thread metadata was not found: ${threadId}`);
    // Undo needs the persisted name, before display-title normalization or
    // preview fallback changes the value shown in thread summaries.
    return typeof result.thread.name === "string" ? result.thread.name : undefined;
  }

  async readThreadSummary(threadId: string, options?: { ifRunning?: boolean }): Promise<AppServerThreadSummary> {
    if (options?.ifRunning) {
      if (!this.initialized || !this.hasAppServerProcess() || this.isAuthenticationRequired()) {
        throw new Error("Codex is unavailable for inspection.");
      }
    } else await this.ensureInitialized();
    const result = await requestWithThreadMetadataReadRetry(async () =>
      await this.connection.request("thread/read", { threadId, includeTurns: false },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    );
    const summaries = await this.enrichThreads(extractThreadsFromValue({ data: [asRecord(result)?.thread] }, this.threadListTextCache), {
      enrichDirectories: false,
    });
    const thread = summaries.find((summary) => summary.id === threadId);
    if (!thread) throw new Error(`Thread metadata was not found: ${threadId}`);
    return { ...thread, linkedDirectories: buildProjectKeyLinkedDirectories(thread.projectKey) };
  }

  async listBackgroundTerminals(threadId: string): Promise<ListBackgroundTerminalsResponse> {
    await this.ensureInitialized();
    const terminals: CodexBackgroundTerminal[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      let response: ThreadBackgroundTerminalsListResponse;
      try {
        response = await this.connection.request(
          "thread/backgroundTerminals/list",
          { threadId, limit: 100, ...(cursor ? { cursor } : {}) },
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        ) as ThreadBackgroundTerminalsListResponse;
      } catch (error) {
        if (isMethodUnavailableError(error, "thread/backgroundTerminals/list")) {
          return { supported: false, terminals: [] };
        }
        // Unlike thread/read, this RPC consults only the loaded thread's
        // process registry. An unloaded history thread owns no sessions here.
        const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
        if (message.includes("thread not found:") || message.includes("thread not loaded")) {
          return { supported: true, terminals: [] };
        }
        throw error;
      }
      if (!Array.isArray(response.data)) {
        throw new Error("Codex returned an invalid background terminal list.");
      }
      for (const terminal of response.data) {
        if (typeof terminal.itemId !== "string" || typeof terminal.processId !== "string"
          || typeof terminal.command !== "string" || typeof terminal.cwd !== "string") {
          throw new Error("Codex returned an invalid background terminal.");
        }
        const memoryKb = terminal.rssKb == null ? undefined : Number(terminal.rssKb);
        terminals.push({
          itemId: terminal.itemId, processId: terminal.processId,
          command: terminal.command, cwd: terminal.cwd,
          ...(terminal.osPid != null ? { osPid: terminal.osPid } : {}),
          ...(terminal.cpuPercent != null ? { cpuPercent: terminal.cpuPercent } : {}),
          ...(memoryKb !== undefined && Number.isSafeInteger(memoryKb) ? { memoryKb } : {}),
        });
      }
      cursor = response.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) {
        throw new Error("Codex repeated a background terminal cursor.");
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return { supported: true, terminals };
  }

  async terminateBackgroundTerminal(threadId: string, processId: string): Promise<boolean> {
    await this.ensureInitialized();
    const response = await this.connection.request(
      "thread/backgroundTerminals/terminate",
      { threadId, processId },
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    ) as ThreadBackgroundTerminalsTerminateResponse;
    if (typeof response.terminated !== "boolean") {
      throw new Error("Codex returned an invalid terminal termination response.");
    }
    return response.terminated;
  }

  async cleanBackgroundTerminals(threadId: string): Promise<boolean> {
    await this.ensureInitialized();
    try {
      await this.connection.request(
        "thread/backgroundTerminals/clean",
        { threadId },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      if (isMethodUnavailableError(error, "thread/backgroundTerminals/clean")) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Operator override for a Guardian / auto-review denial. Sends Codex's
   * `thread/approveGuardianDeniedAction` RPC so the agent can retry the action.
   */
  async approveGuardianDeniedAction(
    threadId: string,
    event: Record<string, unknown>,
  ): Promise<boolean> {
    await this.ensureInitialized();
    try {
      await this.connection.request(
        "thread/approveGuardianDeniedAction",
        { threadId, event },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      if (isMethodUnavailableError(error, "thread/approveGuardianDeniedAction")) {
        return false;
      }
      throw error;
    }
  }

  async listHooks(params?: { cwds?: string[]; threadId?: string }): Promise<ListCodexHooksResponse> {
    await this.ensureInitialized();
    try {
      const response = await this.connection.request(
        "hooks/list",
        params?.threadId ? { threadId: params.threadId } : params?.cwds?.length ? { cwds: params.cwds } : {},
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ) as CodexHooksListResponse;
      const entries = Array.isArray(response?.data) ? response.data : [];
      return {
        supported: true,
        data: entries.map((entry): CodexHooksListDirectoryEntry => ({
          cwd: entry.cwd,
          warnings: Array.isArray(entry.warnings) ? [...entry.warnings] : [],
          errors: Array.isArray(entry.errors)
            ? entry.errors.map((err) => ({ path: err.path, message: err.message }))
            : [],
          hooks: Array.isArray(entry.hooks)
            ? entry.hooks.map((hook): CodexHookMetadataSummary => ({
                key: hook.key,
                eventName: hook.eventName,
                matcher: hook.matcher,
                statusMessage: hook.statusMessage,
                sourcePath: hook.sourcePath,
                source: hook.source,
                pluginId: hook.pluginId,
                enabled: hook.enabled,
                isManaged: hook.isManaged,
                currentHash: hook.currentHash,
                trustStatus: hook.trustStatus,
                handlerType: hook.handlerType,
                ...(hook.handlerType === "command" ? { command: hook.command } : {}),
                ...(hook.handlerType === "mcpTool"
                  ? { server: hook.server, tool: hook.tool }
                  : {}),
              }))
            : [],
        })),
      };
    } catch (error) {
      if (isMethodUnavailableError(error, "hooks/list")) {
        return { supported: false, data: [] };
      }
      throw error;
    }
  }

  async batchWriteConfig(
    params: CodexConfigBatchWriteParams,
  ): Promise<CodexConfigWriteResponse> {
    await this.ensureInitialized();
    return await this.connection.request(
      "config/batchWrite",
      params,
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    ) as CodexConfigWriteResponse;
  }

  async readConfigRequirements(): Promise<CodexConfigRequirementsReadResponse | null> {
    await this.ensureInitialized();
    try {
      return await this.connection.request(
        "configRequirements/read",
        undefined,
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ) as CodexConfigRequirementsReadResponse;
    } catch (error) {
      if (isMethodUnavailableError(error, "configRequirements/read")) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Protocol-mediated rate-limit reset credit consumption. Always delegates to
   * Codex App Server's `account/rateLimitResetCredit/consume` RPC.
   */
  async consumeRateLimitResetCredit(params: {
    idempotencyKey: string;
    creditId?: string | null;
  }): Promise<CodexConsumeAccountRateLimitResetCreditResponse> {
    await this.ensureInitialized();
    return await this.connection.request(
      "account/rateLimitResetCredit/consume",
      {
        idempotencyKey: params.idempotencyKey,
        ...(params.creditId !== undefined ? { creditId: params.creditId } : {}),
      },
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    ) as CodexConsumeAccountRateLimitResetCreditResponse;
  }

  async sampleThread(
    params: CodexThreadSampleParams,
  ): Promise<CodexThreadSampleResponse | null> {
    await this.ensureInitialized();
    try {
      return await this.connection.request(
        "thread/sample",
        params,
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ) as CodexThreadSampleResponse;
    } catch (error) {
      if (isMethodUnavailableError(error, "thread/sample")) {
        return null;
      }
      throw error;
    }
  }

  async cancelThreadSample(
    params: CodexThreadSampleCancelParams & { threadId?: string },
  ): Promise<boolean> {
    await this.ensureInitialized();
    try {
      await this.connection.request(
        "thread/sample/cancel",
        { requestId: params.requestId },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      if (isMethodUnavailableError(error, "thread/sample/cancel")) {
        return false;
      }
      throw error;
    }
  }

  /** Raw protocol response retained for hosts with an existing protocol CLI. */
  async readThreadProtocolResult(params: CodexThreadReadParams): Promise<CodexThreadReadResponse> {
    await this.ensureInitialized();
    return await this.connection.request("thread/read", params,
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS) as CodexThreadReadResponse;
  }

  /** A passive display read. Never initialize, resume a thread or walk a second page. */
  async readHistoryTail(request: TailRequest): Promise<TailResult> {
    checkTailBounds(request);
    try {
      return await this.readHistoryTailPage(request);
    } catch (error) {
      request.signal.throwIfAborted();
      // A paginated historyMode does not imply item access. In particular
      // ephemeral Codex sessions explicitly refuse even the metadata page.
      if (isMethodUnavailableError(error, "thread/turns/list") || isMethodUnavailableError(error, "thread/items/list")
        || /ephemeral threads do not support thread\/turns\/list|unknown field.*deferOutput|deferOutput.*not supported/i.test(String(error))) {
        return { kind: "unavailable", reason: "unsupported" };
      }
      if (isUnmaterializedThreadError(error)) return { kind: "unavailable", reason: "offline" };
      throw error;
    }
  }

  private async readHistoryTailPage(request: TailRequest): Promise<TailResult> {
    const { threadId, signal, before } = request;
    const generation = this.serverGeneration;
    const running = () => this.initialized && !this.pendingCloses && this.hasAppServerProcess()
      && generation === this.serverGeneration && !this.isAuthenticationRequired();
    if (!running()) return { kind: "unavailable", reason: "offline" };
    if (this.lifecycleBarrier) return { kind: "unavailable", reason: "busy" };
    if (this.threadsAwaitingFirstTurn.has(threadId)) {
      // A local thread/start can precede the first materialized turn. Just
      // like readThread, use its result without asking Codex to create
      // history. Forks with inherited turns never enter this set.
      const thread = asRecord(asRecord(this.pendingFirstTurnThreadResults.get(threadId))?.thread);
      if (thread?.id !== threadId || thread.ephemeral === true
        || (thread.turns !== undefined && (!Array.isArray(thread.turns) || thread.turns.length))) {
        return { kind: "unavailable", reason: "unsupported" };
      }
      if (before || request.at) return { kind: "unavailable", reason: "changed" };
      return selectTail(request, { source: "items", length: 0, at: () => undefined, before: () => undefined });
    }
    if (!this.getProtocolCompatibility().supportsDeferredCommandOutput) return { kind: "unavailable", reason: "unsupported" };
    const deadline = performance.now() + Math.min(30000, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const timeout = () => Math.max(1, Math.ceil(deadline - performance.now()));
    const turns = await this.connection.request("thread/turns/list", {
      threadId, ...(before?.page && { cursor: before.page }), limit: 1, sortDirection: "desc", itemsView: "notLoaded",
    } satisfies CodexThreadTurnsListParams, timeout()) as CodexThreadTurnsListResponse;
    signal.throwIfAborted();
    if (!Array.isArray(turns?.data) || turns.data.length > 1 || (turns.data.length && !turns.data[0])
      || (turns.nextCursor != null && (typeof turns.nextCursor !== "string" || !turns.nextCursor))) {
      return { kind: "unavailable", reason: "unsupported" };
    }
    const turn = turns.data[0];
    if (!running() || (before?.turnId && turn?.id !== before.turnId)
      || (turns.nextCursor && turns.nextCursor === before?.page)) return { kind: "unavailable", reason: "changed" };
    const older = turns.nextCursor ? { page: turns.nextCursor } : undefined;
    if (!turn) return selectTail(request, { source: "items", length: 0, at: () => { throw new RangeError(); }, before: () => older });
    if (typeof turn.id !== "string" || !turn.id || turn.id.length > 512
      || turn.itemsView !== "notLoaded" || !Array.isArray(turn.items) || turn.items.length) {
      return { kind: "unavailable", reason: "unsupported" };
    }
    if (this.lifecycleBarrier || performance.now() >= deadline) return { kind: "unavailable", reason: "busy" };
    const cursor = before?.beforeItem ? { type: "item" as const, itemId: before.beforeItem } : before?.items;
    const page = await this.connection.request("thread/items/list", {
      threadId, turnId: turn.id, ...(cursor && { cursor }), limit: request.items, sortDirection: "desc",
      deferOutput: { commandExecution: true },
    } satisfies CodexThreadItemsListParams, timeout()) as CodexThreadItemsListResponse;
    signal.throwIfAborted();
    if (!running() || (page?.nextCursor && page.nextCursor === cursor)) return { kind: "unavailable", reason: "changed" };
    if (!Array.isArray(page?.data) || page.data.length > request.items
      || (page.nextCursor != null && (typeof page.nextCursor !== "string" || !page.nextCursor))
      || page.data.some(row => row?.turnId !== turn.id || typeof row.item?.id !== "string" || !row.item.id
        || row.item.id.length > 512 || row.item.id === before?.beforeItem || typeof row.item.type !== "string")) {
      return { kind: "unavailable", reason: "unsupported" };
    }
    const position = { ...(before?.page && { page: before.page }), turnId: turn.id };
    return selectTail(request, {
      source: "items", length: page.data.length,
      before(i) {
        if (i === page.data.length) return page.nextCursor ? { ...position, items: page.nextCursor } : older;
        // Re-seek from the preceding item if the byte cap landed inside
        // this provider page. The next cursor would skip unselected items.
        return i ? { ...position, beforeItem: page.data[i - 1]!.item.id } : { ...before, ...position };
      },
      at(i) {
        const record = page.data[i]!;
        const item = record.item;
        const identity = { id: item.id, turnId: turn.id, status: normalizeTurnStatus(turn.status),
          ...(turn.rootTurnId && { rootTurnId: turn.rootTurnId }) };
        // No output, tool result, image data or reasoning is needed for a
        // locator. Never pass those payloads through the full normalizer.
        if (item.type === "agentMessage" && typeof item.text === "string") {
          // Avoid walking unrelated provider extensions. Apply moderation
          // before choosing a piece, including a complete replacement.
          const displayed = presentCodexAgentMessage({ type: item.type, text: item.text, moderation: item.moderation });
          const text = typeof displayed.text === "string" ? displayed.text.trim() : "";
          if (text && !isReviewActionText(text)) {
            return { ...identity, type: "message", role: "assistant", text,
              phase: normalizeAgentMessagePhase(item.phase ?? undefined),
              ...(record.startedAtMs != null && { createdAt: record.startedAtMs }) };
          }
          return { ...identity, type: "deferred", kind: "message", count: 1 };
        }
        if (item.type === "userMessage" && Array.isArray(item.content) && item.content.length <= 32
          && item.content.every(part => part?.type === "text" && typeof part.text === "string")
          && item.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0) <= tailPieceBytes) {
          // Preserve the same suppression and input presentation as replay.
          const entry = extractThreadReplayFromReadResult({
            thread: { id: threadId, turns: [{ ...turn, items: [{ ...item, ...codexItemTimes(item, record) }] }] },
          }, { threadId }).entries[0];
          if (entry?.type === "message") return tailCandidate(entry);
        }
        const summary = codexTailDeferredSummary(item);
        return {
          ...identity,
          type: "deferred",
          kind: item.type === "userMessage"
            ? "message"
            : item.type === "reasoning"
              ? "reasoning"
              : item.type === "plan"
                ? "plan"
                : item.type === "enteredReviewMode" || item.type === "exitedReviewMode"
                  ? "review"
                  : "activity",
          count: 1,
          ...(summary && { summary }),
        };
      },
    });
  }

  async readThread(params: {
    threadId: string;
    deferCommandOutput?: boolean;
    includeTurns?: boolean;
    before?: string;
    limit?: number;
  }): Promise<AppServerThreadReplay> {
    await this.ensureInitialized();

    if (params.includeTurns !== false && this.threadsAwaitingFirstTurn.has(params.threadId)) {
      // Environment setup can block the first turn after thread/start. Do
      // not ask for paginated history whose source rollout does not exist.
      return extractThreadReplayFromReadResult(
        this.pendingFirstTurnThreadResults.get(params.threadId),
        { threadId: params.threadId },
      );
    }

    let result: unknown;
    try {
      // Full-history hydration on thread/read is deprecated for paginated
      // threads. Read metadata first, then hydrate turns and items through
      // their cursor-based list methods.
      const payload = buildThreadReadPayload(params);
      result = await requestWithThreadMetadataReadRetry(async () => {
        return await requestWithFallbacks({
          client: this.connection,
          methods: ["thread/read"],
          payloads: [payload],
          timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        });
      });
      if (params.includeTurns === false) {
        const record = asRecord(result) ?? {};
        const thread = asRecord(record.thread) ?? {};
        if (thread.status === "systemError" || asRecord(thread.status)?.type === "systemError") {
          // Cold inspection can lack the live failure marker. Request only
          // the last turn's metadata, never its tool outputs.
          const latest = Array.isArray(thread.turns) ? thread.turns.at(-1) : undefined;
          const turn = latest ?? await this.connection.request("thread/turns/list", {
            threadId: params.threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
          } satisfies CodexThreadTurnsListParams, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
            .then((page) => (page as CodexThreadTurnsListResponse).data[0]).catch(() => undefined);
          const replay = extractThreadReplayFromReadResult({
            ...record, thread: { ...thread, turns: turn ? [turn] : [] },
          });
          const lastError = replay.entries.at(-1)?.turn?.error;
          return {
            threadStatus: "systemError", entries: [], messages: [], pagination: replay.pagination,
            ...(lastError ? { lastError } : {}),
          };
        }
        result = {
          ...record,
          thread: {
            ...thread,
            turns: [],
          },
        };
      } else if (!threadReadResultIncludesTurns(result)) {
        result = await hydrateCodexThreadHistory({
          deferCommandOutput: params.deferCommandOutput && !params.before && params.limit !== undefined
            && this.getProtocolCompatibility().supportsDeferredCommandOutput,
          before: params.before,
          client: this.connection,
          limit: params.limit,
          readResult: result,
          threadId: params.threadId,
          timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        });
      }
    } catch (error) {
      if (!isUnmaterializedThreadError(error)) {
        throw error;
      }

      return {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false
        }
      };
    }

    return extractThreadReplayFromReadResult(result, { threadId: params.threadId });
  }

  /**
   * Bounded incremental recovery for background Codex accepted-turn completion.
   * Reads only turns strictly newer than `coveredTurnId` (plus `recoverTurnId`
   * itself if it sits at the cursor), hydrates items selectively with deferred
   * command output when supported, and falls back cleanly on older or
   * capability-limited servers without ever touching Codex-owned storage.
   */
  async readThreadCompletionDelta(
    params: CodexCompletionRecoveryRequest,
  ): Promise<CodexCompletionRecoveryResult> {
    await this.ensureInitialized();
    const emptyResult = (
      replay: AppServerThreadReplay = {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
      usedInlineFallback = false,
    ): CodexCompletionRecoveryResult => ({
      replay,
      coverage: {
        complete: false,
        matchedCursor: false,
        scannedTurns: [],
        alreadyCoveredTurnIds: [],
      },
      metrics: {
        headerTurnsRead: 0,
        hydratedTurns: 0,
        projectedTurns: 0,
        usedInlineFallback,
        usedDeferredCommandOutput: false,
      },
    });

    if (this.threadsAwaitingFirstTurn.has(params.threadId)) {
      return emptyResult(
        extractThreadReplayFromReadResult(
          this.pendingFirstTurnThreadResults.get(params.threadId),
          { threadId: params.threadId },
        ),
      );
    }

    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const buildInlineRecovery = (
      readResult: unknown,
      usedInlineFallback: boolean,
    ): CodexCompletionRecoveryResult => {
      const record = asRecord(readResult) ?? {};
      const thread = asRecord(record.thread) ?? {};
      const rawTurns = Array.isArray(thread.turns) ? thread.turns : [];
      const turnIdOf = (turn: unknown): string | undefined =>
        pickString(asRecord(turn) ?? {}, ["id", "turnId", "turn_id", "runId", "run_id"]);

      let cursorIndex = -1;
      if (params.coveredTurnId !== undefined) {
        for (let index = rawTurns.length - 1; index >= 0; index -= 1) {
          if (turnIdOf(rawTurns[index]) === params.coveredTurnId) {
            cursorIndex = index;
            break;
          }
        }
      }

      const matchedCursor = cursorIndex >= 0;
      const uncoveredRawTurns = matchedCursor
        ? rawTurns.slice(cursorIndex + 1)
        : rawTurns;
      const alreadyCoveredTurnIds: string[] = [];
      const extraRawTurns: unknown[] = [];

      if (matchedCursor) {
        const inUncovered = uncoveredRawTurns.some(
          (turn) => turnIdOf(turn) === params.recoverTurnId,
        );
        if (!inUncovered) {
          for (let index = cursorIndex; index >= 0; index -= 1) {
            if (turnIdOf(rawTurns[index]) === params.recoverTurnId) {
              extraRawTurns.push(rawTurns[index]);
              alreadyCoveredTurnIds.push(params.recoverTurnId);
              break;
            }
          }
        }
      }

      const selectedRawTurns = [...extraRawTurns, ...uncoveredRawTurns];
      const slicedResult = {
        ...record,
        thread: {
          ...thread,
          turns: selectedRawTurns,
        },
        supportsPagination: false,
        hasPreviousPage: matchedCursor && cursorIndex >= 0,
      };
      const replay = extractThreadReplayFromReadResult(slicedResult, {
        threadId: params.threadId,
      });
      const uncoveredHeaders = uncoveredRawTurns.flatMap((turn) => {
        const turnRecord = asRecord(turn);
        const id = turnIdOf(turn);
        if (!turnRecord || !id) return [];
        const rawRoot = "rootTurnId" in turnRecord
          ? turnRecord.rootTurnId
          : turnRecord.root_turn_id;
        return [{
          id,
          status: normalizeTurnStatus(pickString(turnRecord, ["status"])),
          ...(typeof rawRoot === "string" || rawRoot === null
            ? { rootTurnId: rawRoot }
            : {}),
        }];
      });
      const scannedTurns = summarizeScannedTurnsFromReplay(
        filterUncoveredReplayEntries(replay, alreadyCoveredTurnIds),
        uncoveredHeaders,
      );
      return {
        replay,
        coverage: {
          complete: true,
          matchedCursor,
          scannedTurns,
          alreadyCoveredTurnIds,
        },
        metrics: {
          headerTurnsRead: rawTurns.length,
          hydratedTurns: 0,
          projectedTurns: selectedRawTurns.length,
          usedInlineFallback,
          usedDeferredCommandOutput: false,
        },
      };
    };

    const readInlineFallback = async (): Promise<CodexCompletionRecoveryResult> => {
      try {
        const inlineResult = await requestWithThreadMetadataReadRetry(async () =>
          await requestWithFallbacks({
            client: this.connection,
            methods: ["thread/read"],
            payloads: [{ threadId: params.threadId, includeTurns: true } satisfies CodexThreadReadParams],
            timeoutMs,
          }),
        );
        return buildInlineRecovery(inlineResult, true);
      } catch (error) {
        if (isUnmaterializedThreadError(error)) {
          return emptyResult(undefined, true);
        }
        throw error;
      }
    };

    let metadataResult: unknown;
    try {
      const payload = buildThreadReadPayload({ threadId: params.threadId });
      metadataResult = await requestWithThreadMetadataReadRetry(async () =>
        await requestWithFallbacks({
          client: this.connection,
          methods: ["thread/read"],
          payloads: [payload],
          timeoutMs,
        }),
      );
    } catch (error) {
      if (isUnmaterializedThreadError(error)) {
        return emptyResult();
      }
      throw error;
    }

    if (threadReadResultIncludesTurns(metadataResult)) {
      return buildInlineRecovery(metadataResult, false);
    }

    const compatibility = this.getProtocolCompatibility();
    const walkTurns = async (
      itemsView: "notLoaded" | "full",
      initialLimitOverride?: number,
    ) => {
      const uncoveredDesc: CodexTurn[] = [];
      const seenTurnIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let nextCursor: string | undefined;
      let pageIndex = 0;
      let headerTurnsRead = 0;
      let matchedCursor = false;
      let cursorTurn: CodexTurn | undefined;
      let recoveredCoveredTurn: CodexTurn | undefined;
      let sawRecoverTurn = false;
      let repeatedCursor = false;
      let malformedPage = false;

      while (true) {
        const limit = params.coveredTurnId === undefined
          ? CODEX_THREAD_HISTORY_PAGE_SIZE
          : pageIndex === 0 && initialLimitOverride !== undefined
            ? initialLimitOverride
            : itemsView === "notLoaded" && compatibility.supportsTurnAncestry
              ? (pageIndex === 0 ? 8 : CODEX_THREAD_HISTORY_PAGE_SIZE)
              : (pageIndex === 0 ? 2 : pageIndex === 1 ? 16 : CODEX_THREAD_HISTORY_PAGE_SIZE);
        const page = await requestWithThreadMetadataReadRetry(async () =>
          await requestWithFallbacks({
            client: this.connection,
            methods: ["thread/turns/list"],
            payloads: [{
              threadId: params.threadId,
              ...(cursor ? { cursor } : {}),
              limit,
              sortDirection: "desc",
              itemsView,
            } satisfies CodexThreadTurnsListParams],
            timeoutMs,
          }),
        ) as CodexThreadTurnsListResponse;
        pageIndex += 1;
        if (!Array.isArray(page?.data)) {
          malformedPage = true;
          break;
        }
        headerTurnsRead += page.data.length;
        for (const turn of page.data) {
          if (!turn || typeof turn.id !== "string" || !turn.id || seenTurnIds.has(turn.id)) {
            continue;
          }
          seenTurnIds.add(turn.id);
          if (matchedCursor) {
            if (turn.id === params.recoverTurnId) {
              recoveredCoveredTurn = turn;
              sawRecoverTurn = true;
              break;
            }
            continue;
          }
          if (turn.id === params.recoverTurnId) {
            sawRecoverTurn = true;
          }
          if (params.coveredTurnId !== undefined && turn.id === params.coveredTurnId) {
            matchedCursor = true;
            cursorTurn = turn;
            if (sawRecoverTurn) {
              break;
            }
            continue;
          }
          uncoveredDesc.push(turn);
        }
        nextCursor = page.nextCursor ?? undefined;
        if (matchedCursor || !nextCursor) {
          break;
        }
        if (seenCursors.has(nextCursor)) {
          repeatedCursor = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      return {
        uncoveredAsc: uncoveredDesc.reverse(),
        matchedCursor,
        cursorTurn,
        recoveredCoveredTurn,
        nextCursor,
        headerTurnsRead,
        complete: !repeatedCursor && !malformedPage,
      };
    };

    let scan: Awaited<ReturnType<typeof walkTurns>>;
    try {
      // Cold scans (no cursor yet) must cover the whole history once; use bulk
      // `itemsView: "full"` pages (O(N/100) RPCs) instead of one
      // `thread/items/list` RPC per turn. Warm scans probe `itemsView: "notLoaded"`
      // first so small deltas hydrate only uncovered turns with deferred outputs.
      scan = await walkTurns(params.coveredTurnId === undefined ? "full" : "notLoaded");
    } catch (error) {
      if (isUnmaterializedThreadError(error)) {
        return emptyResult();
      }
      if (
        isMethodUnavailableError(error, "thread/turns/list")
        || /ephemeral threads do not support thread\/turns\/list/i.test(String(error))
      ) {
        return await readInlineFallback();
      }
      throw error;
    }

    const buildPaginatedResult = async (
      currentScan: Awaited<ReturnType<typeof walkTurns>>,
      allowFullTurnsFallback: boolean,
    ): Promise<CodexCompletionRecoveryResult> => {
      const alreadyCoveredTurnIds: string[] = [];
      const extraAsc: CodexTurn[] = [];
      let directRecoverPlaceholder = false;
      if (currentScan.matchedCursor) {
        const inUncovered = currentScan.uncoveredAsc.some(
          (turn) => turn.id === params.recoverTurnId,
        );
        if (!inUncovered) {
          if (currentScan.cursorTurn && params.recoverTurnId === currentScan.cursorTurn.id) {
            extraAsc.push(currentScan.cursorTurn);
            alreadyCoveredTurnIds.push(currentScan.cursorTurn.id);
          } else if (currentScan.recoveredCoveredTurn) {
            extraAsc.push(currentScan.recoveredCoveredTurn);
            alreadyCoveredTurnIds.push(currentScan.recoveredCoveredTurn.id);
          } else {
            // `coveredTurnId` is already more than one page ahead of
            // `recoverTurnId`; hydrate `recoverTurnId` directly so
            // `emitCompletedTurnFromReplay` still delivers its assistant reply
            // without re-scanning older history.
            directRecoverPlaceholder = true;
            extraAsc.push({
              id: params.recoverTurnId,
              status: "completed",
              error: null,
              items: [],
              itemsView: "notLoaded",
              rootTurnId: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            });
            alreadyCoveredTurnIds.push(params.recoverTurnId);
          }
        }
      }

      const selectedTurns = [...extraAsc, ...currentScan.uncoveredAsc];
      const turnsNeedingItemHydration = selectedTurns.filter(
        (turn) =>
          turn.itemsView !== "full"
          && !(
            turn.id === params.recoverTurnId
            && normalizeTurnStatus(turn.status) === "in_progress"
            && !turn.rootTurnId
          ),
      );
      if (allowFullTurnsFallback && turnsNeedingItemHydration.length > 8) {
        // Large uncovered gap (for example after an offline rewind removed
        // `coveredTurnId`): fetch bulk `itemsView: "full"` pages in O(N/100)
        // RPCs instead of issuing one `thread/items/list` per turn.
        const fullScan = await walkTurns("full", CODEX_THREAD_HISTORY_PAGE_SIZE);
        const bulkResult = await buildPaginatedResult(fullScan, false);
        return {
          ...bulkResult,
          metrics: {
            ...bulkResult.metrics,
            headerTurnsRead: currentScan.headerTurnsRead + bulkResult.metrics.headerTurnsRead,
          },
        };
      }
      const deferCommandOutput = compatibility.supportsDeferredCommandOutput;
      let hydratedTurnsCount = 0;
      let usedDeferredCommandOutput = false;
      const hydratedTurns: Array<CodexTurn | undefined> = [];

      try {
        for await (const hydrated of new IterableMapper(
          selectedTurns.map((turn, index) => ({ index, turn })),
          async ({ index, turn }) => {
            if (turn.itemsView === "full") {
              return { index, turn, skippedInProgress: false };
            }
            if (
              turn.id === params.recoverTurnId
              && normalizeTurnStatus(turn.status) === "in_progress"
              && !turn.rootTurnId
            ) {
              return { index, turn, skippedInProgress: true };
            }
            hydratedTurnsCount += 1;
            let turnUsedDeferredOutput = deferCommandOutput;
            const items = await listCodexThreadItems({
              client: this.connection,
              threadId: params.threadId,
              timeoutMs,
              turnId: turn.id,
              deferCommandOutput,
              onDeferOutputFallback: () => {
                turnUsedDeferredOutput = false;
              },
            });
            if (turnUsedDeferredOutput) {
              usedDeferredCommandOutput = true;
            }
            if (directRecoverPlaceholder && turn.id === params.recoverTurnId && items.length === 0) {
              return { index, turn: undefined, skippedInProgress: false };
            }
            return {
              index,
              turn: {
                ...turn,
                items,
                itemsView: "full" as const,
              },
              skippedInProgress: false,
            };
          },
          {
            concurrency: CODEX_THREAD_ITEM_HYDRATION_CONCURRENCY,
            maxUnread: CODEX_THREAD_ITEM_HYDRATION_CONCURRENCY,
          },
        )) {
          hydratedTurns[hydrated.index] = hydrated.turn;
        }
      } catch (error) {
        if (isUnmaterializedThreadError(error)) {
          return emptyResult();
        }
        if (
          allowFullTurnsFallback
          && (
            isMethodUnavailableError(error, "thread/items/list")
            || isMethodUnavailableError(error, "thread/turns/items/list")
          )
        ) {
          const fullScan = await walkTurns("full", CODEX_THREAD_HISTORY_PAGE_SIZE);
          const fullHasRecoverTurn =
            !fullScan.matchedCursor
            || fullScan.uncoveredAsc.some((turn) => turn.id === params.recoverTurnId)
            || fullScan.cursorTurn?.id === params.recoverTurnId
            || fullScan.recoveredCoveredTurn?.id === params.recoverTurnId;
          const stillUnloaded = !fullHasRecoverTurn || [
            ...(fullScan.cursorTurn && params.recoverTurnId === fullScan.cursorTurn.id
              ? [fullScan.cursorTurn]
              : fullScan.recoveredCoveredTurn
                ? [fullScan.recoveredCoveredTurn]
                : []),
            ...fullScan.uncoveredAsc,
          ].some(
            (turn) =>
              turn.itemsView !== "full"
              && !(
                turn.id === params.recoverTurnId
                && normalizeTurnStatus(turn.status) === "in_progress"
                && !turn.rootTurnId
              ),
          );
          if (stillUnloaded) {
            return await readInlineFallback();
          }
          const fallbackResult = await buildPaginatedResult(fullScan, false);
          return {
            ...fallbackResult,
            metrics: {
              ...fallbackResult.metrics,
              headerTurnsRead: currentScan.headerTurnsRead + fallbackResult.metrics.headerTurnsRead,
            },
          };
        }
        throw error;
      }

      const orderedHydratedTurns = hydratedTurns.filter(
        (turn): turn is CodexTurn => Boolean(turn),
      );
      const projectedTurns = orderedHydratedTurns.filter(
        (turn) => turn.itemsView === "full" || (Array.isArray(turn.items) && turn.items.length > 0),
      ).length;
      const record = asRecord(metadataResult) ?? {};
      const thread = asRecord(record.thread) ?? {};
      const replay = extractThreadReplayFromReadResult(
        {
          ...record,
          thread: {
            ...thread,
            turns: orderedHydratedTurns,
          },
          supportsPagination: true,
          hasPreviousPage: currentScan.matchedCursor || Boolean(currentScan.nextCursor),
          ...(currentScan.nextCursor ? { previousCursor: currentScan.nextCursor } : {}),
        },
        { threadId: params.threadId },
      );

      const uncoveredHeaders = currentScan.uncoveredAsc.map((turn) => ({
        id: turn.id,
        status: normalizeTurnStatus(turn.status),
        rootTurnId: turn.rootTurnId,
      }));
      const scannedTurns = summarizeScannedTurnsFromReplay(
        filterUncoveredReplayEntries(replay, alreadyCoveredTurnIds),
        uncoveredHeaders,
      );

      return {
        replay,
        coverage: {
          complete: currentScan.complete,
          matchedCursor: currentScan.matchedCursor,
          scannedTurns,
          alreadyCoveredTurnIds,
        },
        metrics: {
          headerTurnsRead: currentScan.headerTurnsRead,
          hydratedTurns: hydratedTurnsCount,
          projectedTurns,
          usedInlineFallback: false,
          usedDeferredCommandOutput,
        },
      };
    };

    return await buildPaginatedResult(scan, true);
  }

  /**
   * The model and effort Codex reports for a thread: its configured settings
   * while loaded, otherwise the latest persisted ones. Turns are not read.
   */
  async readThreadModelSettings(params: {
    threadId: string;
  }): Promise<{ model?: string; reasoningEffort?: string } | undefined> {
    await this.ensureInitialized();
    const result = await this.connection.request(
      "thread/read",
      buildThreadReadPayload({ threadId: params.threadId }),
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const thread = asRecord(asRecord(result)?.thread);
    if (!thread || thread.id !== params.threadId) {
      return undefined;
    }
    const model = pickString(thread, ["model"]);
    const reasoningEffort = pickString(thread, ["reasoningEffort", "reasoning_effort"]);
    return model || reasoningEffort
      ? { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) }
      : undefined;
  }

  /** Export bytes through Codex; never open or parse its private storage. */
  async exportThreadForHandoff(threadId: string): Promise<import("@pwragent/shared/contracts/thread-instance-handoff").ThreadHandoffExport> {
    await this.ensureInitialized();
    const result = await this.connection.request("thread/read", { threadId, includeTurns: false },
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const thread = asRecord(asRecord(result)?.thread);
    if (!thread || thread.id !== threadId || typeof thread.path !== "string") {
      throw new Error("Codex did not provide a persisted thread to export.");
    }
    if (asRecord(thread.status)?.type === "active") throw new Error("Wait for the source turn to finish before handoff.");
    const replay = await this.readThread({ threadId });
    const file = asRecord(await this.connection.request("fs/readFile", { path: thread.path },
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    if (typeof file?.dataBase64 !== "string") throw new Error("Codex does not support exporting thread bytes through fs/readFile.");
    return {
      rolloutBase64: file.dataBase64,
      replay,
      ...(typeof thread.cwd === "string" ? { cwd: thread.cwd } : {}),
      ...(typeof thread.name === "string" ? { title: thread.name } : {}),
    };
  }

  private buildSandboxPolicy(sandbox?: string, cwd?: string): CodexSandboxPolicy | undefined {
    return this.host.buildSandboxPolicy
      ? this.host.buildSandboxPolicy(sandbox, cwd)
      : buildCodexSandboxPolicy(sandbox);
  }

  /** Drops the captured setup variables when the profile withholds them. */
  private withAgentEnvironmentPolicy<
    T extends { codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime },
  >(params: T): T {
    const runtime = withAgentSetupVariablePolicy(
      params.codexEnvironmentRuntime,
      this.options.passSetupVariablesToAgents?.() ?? true,
    );
    return runtime === params.codexEnvironmentRuntime
      ? params
      : { ...params, codexEnvironmentRuntime: runtime };
  }

  /**
   * A stock runtime can reuse its acknowledged catalog across owned realtime
   * handoffs. First-turn rollout bookkeeping is separate from catalog proof.
   * Unknown turns, mutations and reset revoke admission; drift needs refresh.
   */
  async prepareFreshNativeVoiceThread(params: Parameters<CodexAppServerClient["refreshThreadTools"]>[0]): Promise<boolean> {
    params = this.withAgentEnvironmentPolicy(params);
    await this.ensureInitialized();
    const admitted = this.admittedNativeVoiceThreads.get(params.threadId);
    const fresh = admitted ?? this.freshNativeVoiceThreads.get(params.threadId);
    if (!fresh || (!admitted && !this.pendingFirstTurnThreadResults.has(params.threadId))) return false;
    const payload = buildThreadStartPayload({
      ...params, pwrdrvrTokenMiser: params.pwrdrvrTokenMiser ?? undefined,
      bundledToolsDirectory: this.options.bundledToolsDirectory,
      buildShellEnvironment: this.host.buildShellEnvironment,
    }, this.getProtocolCompatibility());
    if (!isDeepStrictEqual(fresh.dynamicTools, payload.dynamicTools ?? [])
      || fresh.cwd !== payload.cwd
      || !isDeepStrictEqual(fresh.runtime, params.codexEnvironmentRuntime)
      || fresh.defaultModeRequestUserInput !== params.defaultModeRequestUserInput) return false;

    // thread/start has no effort field. Even an unchanged overlay can require
    // an effort update; await all effective settings, including permissions,
    // before automatic realtime handoffs can run a coding turn.
    await this.connection.request("thread/settings/update", {
      ...buildThreadSettingsUpdatePayload(params),
      threadId: params.threadId,
      approvalPolicy: payload.approvalPolicy,
      approvalsReviewer: payload.approvalsReviewer,
      sandboxPolicy: this.buildSandboxPolicy(params.sandbox, params.cwd),
    }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const current = admitted
      ? this.admittedNativeVoiceThreads.get(params.threadId)
      : this.freshNativeVoiceThreads.get(params.threadId);
    if (current !== fresh) return false;
    this.admittedNativeVoiceThreads.set(params.threadId, fresh);
    return true;
  }

  /**
   * Refresh the catalog without starting inference. The registry negotiates
   * dynamicToolsResumeField and reserves the idle thread before calling this.
   */
  async refreshThreadTools(params: Parameters<typeof buildThreadResumePayloads>[0] & {
    dynamicTools: CodexDynamicToolSpec[];
  }): Promise<void> {
    await this.prepareIdleNativeVoiceThread(params);
  }

  /**
   * Resume realtime with persisted dynamic tools or a thread's scoped MCP
   * config. The registry admits only threads whose catalog it can account for.
   */
  async resumeNativeVoiceThread(params: Omit<Parameters<CodexAppServerClient["refreshThreadTools"]>[0], "dynamicTools">): Promise<void> {
    await this.prepareIdleNativeVoiceThread({ ...params, dynamicTools: undefined });
  }

  private async prepareIdleNativeVoiceThread(params: Parameters<typeof buildThreadResumePayloads>[0]): Promise<void> {
    params = this.withAgentEnvironmentPolicy(params);
    await this.ensureInitialized();
    this.freshNativeVoiceThreads.delete(params.threadId);
    this.admittedNativeVoiceThreads.delete(params.threadId);
    const connection = this.createThreadOperationConnection();
    const current = await requestWithFallbacks({
      client: connection,
      methods: ["thread/read"],
      payloads: [buildThreadReadPayload({ threadId: params.threadId })],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    if (readThreadStatus(current) === "active") {
      throw new Error("Wait for the current turn to finish or stop it, then change Agent thread status.");
    }
    const [resumePayload] = buildThreadResumePayloads({
      ...params, bundledToolsDirectory: this.options.bundledToolsDirectory,
      buildShellEnvironment: this.host.buildShellEnvironment,
    }, this.getProtocolCompatibility());
    await requestWithFallbacks({
      client: connection,
      methods: ["thread/resume"],
      payloads: [resumePayload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    // Rejoining a loaded thread preserves its model/effort. Automatic voice
    // handoffs have no turn/start settings override, so update the live thread
    // explicitly and await acknowledgement before admitting realtime.
    const settings = buildThreadSettingsUpdatePayload(params);
    if (settings || params.approvalPolicy || params.approvalsReviewer || params.sandbox) {
      const payload: CodexThreadSettingsUpdateParams = {
        ...settings, threadId: params.threadId,
        approvalPolicy: resumePayload.approvalPolicy as CodexThreadSettingsUpdateParams["approvalPolicy"],
        approvalsReviewer: resumePayload.approvalsReviewer,
        sandboxPolicy: this.buildSandboxPolicy(params.sandbox, params.cwd),
      };
      await connection.request("thread/settings/update", payload,
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    }
  }

  /**
   * Replace an idle thread's Agent instructions so the next turn uses them.
   *
   * Codex 0.164 keeps developer instructions for the life of a loaded session
   * and shows them to the model only when it builds a full context: on the
   * first turn and after each compaction. A changed text therefore needs two
   * things. The session must be loaded again with the new text, or the next
   * compaction would restore the old one. Codex reloads an idle thread on
   * resume only when nobody is subscribed and the resume carries an override,
   * so this unsubscribes first. The model must also be told now, because a
   * reload does not rebuild the context: `updateMessage` is appended to the
   * thread's history as a developer message.
   *
   * A thread that has not run its first turn has no rollout to reload from.
   * It gets the message now and the reload before its next resumed turn.
   */
  async replaceThreadDeveloperInstructions(params: Parameters<typeof buildThreadResumePayloads>[0] & {
    /** The new instructions. An empty string means the thread has none now. */
    developerInstructions: string;
    updateMessage: string;
  }): Promise<void> {
    await this.ensureInitialized();
    const { updateMessage, ...resume } = params;
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const current = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/read"],
      payloads: [buildThreadReadPayload({ threadId: params.threadId })],
      timeoutMs,
    });
    if (readThreadStatus(current) === "active") {
      throw new Error("Wait for the current turn to finish or stop it, then change Agent thread status.");
    }
    const awaitingFirstTurn = this.pendingFirstTurnThreadResults.has(params.threadId);
    if (awaitingFirstTurn) {
      this.staleDeveloperInstructionThreads.add(params.threadId);
    } else {
      await this.unsubscribeThreadForReload(params.threadId);
    }
    // Before its first turn only the dynamic-tools resume extension can
    // resume a thread, and the registry supplies tools only after negotiating it.
    if (!awaitingFirstTurn || resume.dynamicTools !== undefined) {
      await this.prepareIdleNativeVoiceThread(resume);
    }
    await this.injectThreadItems({
      threadId: params.threadId,
      items: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: updateMessage }],
        },
      ],
    });
  }

  /** Drop this connection's subscription so the next resume loads the thread again. */
  private async unsubscribeThreadForReload(threadId: string, changed = "Agent instructions"): Promise<CodexThreadUnsubscribeResponse["status"] | undefined> {
    let releaseStatus: CodexThreadUnsubscribeResponse["status"] | undefined;
    if (!this.threadUnsubscribeUnsupported) {
      try {
        const reply = await this.connection.request("thread/unsubscribe", { threadId },
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
        releaseStatus = asRecord(reply)?.status as typeof releaseStatus;
      } catch (error) {
        if (!isMethodUnavailableError(error, "thread/unsubscribe")) throw error;
        this.threadUnsubscribeUnsupported = true;
      }
    }
    if (this.threadUnsubscribeUnsupported) {
      // The resume that follows rejoins the loaded thread, and Codex ignores
      // its developer instructions.
      this.host.logger.warn(`thread/unsubscribe is unavailable; changes to ${changed} need a Codex session reload`, {
        threadId,
      });
      return undefined;
    }
    this.subscribedThreads.delete(threadId);
    this.noteThreadUnloaded(threadId);
    return releaseStatus;
  }

  /** A subscribed stock Codex thread ignores config overrides on resume. */
  private async reloadThreadForHookStateChange(
    threadId: string,
    config: CodexThreadResumeParams["config"],
  ): Promise<boolean> {
    const desired = asRecord(config?.["hooks.state"]);
    if (!desired) return false;
    const inventory = await this.listHooks({ threadId }).catch(() => undefined);
    if (!inventory?.data.some((entry) => entry.hooks.some((hook) => {
      const enabled = asRecord(desired[hook.key])?.enabled;
      return typeof enabled === "boolean" && enabled !== hook.enabled;
    }))) return false;

    await this.waitForThreadReload(threadId, "hook state", false);
    return true;
  }

  private async waitForThreadReload(threadId: string, changed: string, requireUnload: boolean): Promise<void> {
    // Unsubscribe acknowledges before the server drops the loaded session. A
    // resume in that gap is refused, so wait for the observed unload event.
    let timer: NodeJS.Timeout | undefined;
    const unloaded = new Promise<boolean>((resolve) => {
      this.hookStateUnloadWaiters.set(threadId, () => resolve(true));
      timer = setTimeout(() => resolve(false), 5000);
    });
    try {
      const status = await this.unsubscribeThreadForReload(threadId, changed);
      if (status === "unsubscribed" && !await unloaded) {
        throw new Error(`Codex is still reloading this thread's ${changed}. Send again once the thread is idle.`);
      }
      if (requireUnload && status !== "unsubscribed" && status !== "notLoaded") {
        throw new Error(`Codex could not confirm a session reload for ${changed}.`);
      }
    } finally {
      clearTimeout(timer);
      this.hookStateUnloadWaiters.delete(threadId);
    }
  }

  async injectThreadItems(params: {
    threadId: string;
    items: CodexThreadInjectItemsParams["items"];
  }): Promise<void> {
    await this.ensureInitialized();

    await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/inject_items"],
      payloads: [
        {
          threadId: params.threadId,
          items: params.items,
        } satisfies CodexThreadInjectItemsParams,
      ],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
  }

  /** Stock Codex cannot unload and resume a thread before its first turn. */
  hasPendingFirstTurn(threadId: string): boolean {
    return this.pendingFirstTurnThreadResults.has(threadId);
  }

  async startThread(params: {
    cwd?: string;
    ephemeral?: boolean;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: ApprovalsReviewer;
    sandbox?: string;
    serviceTier?: string | null;
    reasoningEffort?: string;
    fastMode?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadStartParams["config"];
    skillExclusions?: readonly string[];
    defaultModeRequestUserInput?: boolean;
    dynamicTools?: CodexDynamicToolSpec[];
    threadSource?: CodexThreadStartParams["threadSource"];
    pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation;
    /** The thread's Agent instructions, sent as Codex developer instructions. */
    developerInstructions?: string;
    includeStartScope?: boolean;
  }): Promise<{ threadId: string; codexHome?: string; model?: string; reasoningEffort?: string }> {
    params = this.withAgentEnvironmentPolicy(params);
    await this.ensureInitialized();
    const codexHome = params.includeStartScope ? extractStringProperty(this.initializeResult, "codexHome", "codex_home") : undefined;

    const startPayload = buildThreadStartPayload({
      ...params,
      config: await this.withSkillExclusions(params.config, params.skillExclusions),
      bundledToolsDirectory: this.options.bundledToolsDirectory,
      buildShellEnvironment: this.host.buildShellEnvironment,
    }, this.getProtocolCompatibility());
    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/start"],
      payloads: [startPayload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    const threadId = extractThreadIdFromValue(result);
    if (!threadId) {
      throw new Error("codex app server thread/start did not return threadId");
    }

    this.freshNativeVoiceThreads.set(threadId, {
      dynamicTools: structuredClone(startPayload.dynamicTools ?? []),
      cwd: params.cwd?.trim() || undefined,
      runtime: structuredClone(params.codexEnvironmentRuntime),
      defaultModeRequestUserInput: params.defaultModeRequestUserInput,
    });
    this.pendingFirstTurnThreadResults.set(threadId, result);
    this.threadsAwaitingFirstTurn.add(threadId);
    this.pendingFirstTurnShellEnvironments.set(
      threadId,
      JSON.stringify(params.codexEnvironmentRuntime?.shellEnvironment),
    );
    await this.recordThreadNameWithCodex(result);

    const resultThread = asRecord(asRecord(result)?.thread);
    const reportedModel = extractStringProperty(result, "model")
      ?? extractStringProperty(resultThread, "model");
    const reportedReasoningEffort = extractStringProperty(result, "reasoningEffort", "reasoning_effort", "effort")
      ?? extractStringProperty(resultThread, "reasoningEffort", "reasoning_effort", "effort");

    return {
      threadId,
      ...(codexHome ? { codexHome } : {}),
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedReasoningEffort ? { reasoningEffort: reportedReasoningEffort } : {}),
    };
  }

  async forkThread(params: {
    threadId: string;
    lastTurnId?: string;
    beforeTurnId?: string;
    path?: string;
    cwd?: string;
    model?: string;
    modelProvider?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: ApprovalsReviewer;
    sandbox?: string;
    serviceTier?: string;
    fastMode?: boolean;
    deferGoalContinuation?: boolean;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadForkParams["config"];
    skillExclusions?: readonly string[];
  }): Promise<{ threadId: string }> {
    params = this.withAgentEnvironmentPolicy(params);
    await this.ensureInitialized();

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/fork"],
      payloads: [
        buildThreadForkPayload(
          {
            ...params,
            config: await this.withSkillExclusions(params.config, params.skillExclusions),
            bundledToolsDirectory: this.options.bundledToolsDirectory,
            buildShellEnvironment: this.host.buildShellEnvironment,
          },
          this.getProtocolCompatibility(),
        ),
      ],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    const threadId = extractThreadIdFromValue(result);
    if (!threadId) {
      throw new Error("codex app server thread/fork did not return threadId");
    }

    this.pendingFirstTurnThreadResults.set(threadId, result);
    this.pendingFirstTurnShellEnvironments.set(
      threadId,
      JSON.stringify(params.codexEnvironmentRuntime?.shellEnvironment),
    );
    await this.recordThreadNameWithCodex(result);

    return {
      threadId,
    };
  }

  /** Require a fresh provider session and an attested, workspace-only profile before sending input. */
  async startFactoryBuilderTurn(params: {
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    threadId: string;
    cwd: string;
    input: AppServerTurnInputItem[];
    permissionProfile: string;
    onBeforeStart(): Promise<boolean>;
  }): Promise<{ threadId: string; turnId: string }> {
    const refuse = () => new DurableTurnRequestError("request_start_refused");
    if (this.startingTurns.has(params.threadId)) throw refuse();
    return await this.withTurnStart(params.threadId, () => this.startRestrictedTurn(params, refuse));
  }

  private async startRestrictedTurn(
    params: Parameters<CodexAppServerClient["startFactoryBuilderTurn"]>[0],
    refuse: () => DurableTurnRequestError,
  ): Promise<{ threadId: string; turnId: string }> {
    await this.ensureInitialized();
    const generation = this.serverGeneration;
    const timeout = Math.min(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 20_000);
    const { threadId, cwd, permissionProfile } = params;
    const compatibility = this.getProtocolCompatibility();
    return await this.runAdmittedRequest(async () => {
      const rpc = (method: string, payload: object) => {
        if (this.serverGeneration !== generation || !this.initialized || this.pendingCloses) throw refuse();
        return this.rawConnection.request(method, payload, timeout,
          { callerReason: CODEX_CONNECTION_MCP_CONFIG_READ_REASON });
      };
      let input: CodexUserInput[];
      try {
        const capabilities = asRecord(await rpc("server/capabilities/read", {}).catch((error: unknown) => {
          if (!isMethodUnavailableError(error, "server/capabilities/read")) throw error;
          return undefined;
        }));
        const reducer = asRecord(capabilities?.codeModeOutputReducer);
        if (!compatibility.supportsThreadSkillExclusions || reducer?.protocolVersion !== 1
            || reducer.dynamicToolsResumeField !== "dynamicTools") {
          this.host.logger.warn("Factory workers require Codex with dynamic tool replacement on resume.", { threadId });
          throw refuse();
        }
        const servers = readConfiguredMcpServerNames(await rpc("config/read", { cwd, includeLayers: false }));
        if (servers.length > 128) throw refuse();
        const resume = asRecord(await this.reloadFactorySession(threadId, rpc, () => {
          this.factoryConfiguredThreads.add(threadId);
          return rpc("thread/resume", {
            threadId, cwd, runtimeWorkspaceRoots: [cwd], modelProvider: "openai", excludeTurns: true,
            approvalPolicy: "never", approvalsReviewer: "user", permissions: permissionProfile,
            developerInstructions: "", dynamicTools: [],
            config: buildCodexHelperConfig({
              ...CODEX_THREAD_TITLE_CONFIG,
              allow_login_shell: false,
              features: { ...asRecord(CODEX_THREAD_TITLE_CONFIG.features), shell_snapshot: false },
              shell_environment_policy: { inherit: "core", ignore_default_excludes: false },
            }, servers),
          } satisfies CodexThreadResumePayload);
        }));
        const roots = resume?.runtimeWorkspaceRoots;
        const environments = asRecord(resume?.thread)?.environments;
        if (extractThreadIdFromValue(resume) !== threadId || resume?.cwd !== cwd || resume.modelProvider !== "openai"
            || resume.approvalPolicy !== "never" || asRecord(resume.activePermissionProfile)?.id !== permissionProfile
            || !Array.isArray(roots) || roots.length !== 1 || roots[0] !== cwd
            || !Array.isArray(environments) || environments.length !== 0) throw refuse();
        const inventory = readMcpServerInventoryPage(await rpc("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly", limit: 1 }));
        if (inventory.names.length || inventory.nextCursor) throw refuse();
        input = await prepareCodexUserInput({ input: params.input });
        if (!await params.onBeforeStart() || !this.factoryConfiguredThreads.has(threadId)) throw refuse();
      } catch {
        // No model input has crossed the provider boundary. The caller may
        // safely record a refused start, including config/inventory failures.
        throw refuse();
      }
      const result = await rpc("turn/start", {
        threadId, cwd, runtimeWorkspaceRoots: [cwd], input,
        ...(params.model ? { model: params.model } : {}),
        ...(params.reasoningEffort ? { effort: normalizeCodexReasoningEffort(params.reasoningEffort) } : {}),
        ...(params.serviceTier ? { serviceTier: normalizeCodexServiceTier(params.serviceTier) } : {}),
        approvalPolicy: "never", approvalsReviewer: "user", permissions: permissionProfile,
      } satisfies CodexTurnStartPayload);
      const turnId = extractTurnIdFromValue(result);
      const resultThreadId = extractThreadIdFromValue(result);
      if (!turnId || (resultThreadId && resultThreadId !== threadId)) {
        throw new Error("Factory builder turn identity is unknown.");
      }
      const turn = asRecord(asRecord(result)?.turn);
      const terminalStatus = pickString(turn ?? {}, ["status"]);
      if (
        terminalStatus !== "completed"
        && terminalStatus !== "failed"
        && terminalStatus !== "interrupted"
      ) {
        this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
          kind: "turn-accepted",
          threadId,
          turnId,
          now: this.now(),
        });
      }
      const reportedModel = extractStringProperty(turn, "model")
      ?? extractStringProperty(result, "model");
    const reportedReasoningEffort = extractStringProperty(turn, "reasoningEffort", "reasoning_effort", "effort")
      ?? extractStringProperty(result, "reasoningEffort", "reasoning_effort", "effort");

    return {
      threadId,
      turnId,
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedReasoningEffort ? { reasoningEffort: reportedReasoningEffort } : {}),
    };
    });
  }

  private async reloadFactorySession(
    threadId: string,
    rpc: (method: string, payload: object) => Promise<unknown>,
    resume: () => Promise<unknown>,
  ): Promise<unknown> {
    const generation = this.serverGeneration;
    const current = await rpc("thread/read", { threadId, includeTurns: false });
    const status = readThreadStatus(current);
    if (extractThreadIdFromValue(current) !== threadId || (status !== "notLoaded" && status !== "idle")
        || this.pendingServerRequestsByThread.has(threadId) || this.ownedRealtimeThreads.has(threadId)) {
      throw new Error("Factory worker session is not idle.");
    }
    if (this.threadsAwaitingFirstTurn.has(threadId)) {
      const thread = asRecord(asRecord(current)?.thread);
      if (thread?.historyMode !== "paginated" || thread.ephemeral !== false) {
        this.host.logger.warn("An unused Factory worker needs Codex paginated thread history.", { threadId });
        throw new Error("Factory worker history could not be materialized.");
      }
      // Codex materializes an untouched paginated thread when asked for its
      // turns. This bounded first-turn read preserves the identity without inference.
      const saved = await rpc("thread/read", { threadId, includeTurns: true });
      if (extractThreadIdFromValue(saved) !== threadId || readThreadStatus(saved) !== "idle") {
        throw new Error("Codex did not materialize the idle Factory worker.");
      }
      this.threadsAwaitingFirstTurn.delete(threadId);
    }
    this.pendingFirstTurnThreadResults.delete(threadId);
    this.pendingFirstTurnShellEnvironments.delete(threadId);
    const release = asRecord(await rpc("thread/unsubscribe", { threadId }));
    const releaseStatus = release?.status as CodexThreadUnsubscribeResponse["status"] | undefined;
    if (releaseStatus !== "unsubscribed" && releaseStatus !== "notSubscribed" && releaseStatus !== "notLoaded") {
      throw new Error("Codex did not acknowledge the Factory worker subscription release.");
    }
    this.noteThreadUnloaded(threadId);
    // An override resume rebuilds an idle, unsubscribed session immediately.
    // A successful rejoin can ignore those overrides. Require Codex's unload
    // evidence for this thread before accepting the resume response.
    const reload = { unloaded: releaseStatus === "notLoaded" };
    this.factorySessionReloads.set(threadId, reload);
    try {
      const result = await resume();
      if (generation !== this.serverGeneration || !reload.unloaded
          || extractThreadIdFromValue(result) !== threadId || readThreadStatus(result) !== "idle") {
        throw new Error("Codex did not confirm the Factory worker session replacement.");
      }
      return result;
    } finally {
      this.factorySessionReloads.delete(threadId);
    }
  }

  private async withTurnStart<T>(threadId: string, start: () => Promise<T>): Promise<T> {
    this.startingTurns.add(threadId);
    try {
      return await start();
    } finally {
      this.startingTurns.delete(threadId);
    }
  }

  async startTurn(params: {
    threadId: string;
    onFactoryBuilderConfigReplaced?: () => void;
    /** Hosts with durable jobs can retain a terminal response before the call returns. */
    onTerminalResult?: (result: {
      threadId: string;
      turn: { id: string; status: "completed" | "failed" | "interrupted"; error?: { message: string; codexErrorInfo?: unknown } };
    }) => void;
    agentMemoryContext?: string;
    additionalContext?: CodexTurnStartParams["additionalContext"];
    /** Delegation attribution only. */
    parentTurnId?: string;
    rootTurnId?: string;
    input: AppServerTurnInputItem[];
    clientUserMessageId?: string;
    onInputTextPrepared?: (text: string | undefined) => void;
    cwd?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: ApprovalsReviewer;
    sandbox?: string;
    model?: string;
    collaborationMode?: AppServerCollaborationModeRequest;
    serviceTier?: string | null;
    reasoningEffort?: string;
    reasoningSummary?: AppServerReasoningSummary;
    fastMode?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadResumeParams["config"];
    defaultModeRequestUserInput?: boolean;
    dynamicTools?: CodexDynamicToolSpec[];
    /** Await successful admission of the thread's required MCP configuration on resume. */
    requireThreadResume?: boolean;
    /** Require confirmed unload for mandatory catalogs. Optional tools must not block older servers. */
    reloadThreadForMcpConfig?: true | "if_supported";
    pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation | null;
  }): Promise<{
    threadId: string;
    turnId: string;
    model?: string;
    reasoningEffort?: string;
  }> {
    if (this.startingTurns.has(params.threadId)) throw new Error("This Codex thread already has a turn starting.");
    return await this.withTurnStart(params.threadId, () => this.startOrdinaryTurn(params));
  }

  private async startOrdinaryTurn(params: Parameters<CodexAppServerClient["startTurn"]>[0]): Promise<{
    threadId: string;
    turnId: string;
    model?: string;
    reasoningEffort?: string;
  }> {
    params = this.withAgentEnvironmentPolicy(params);
    await this.ensureInitialized();
    const restoreFactoryConfig = this.factoryConfiguredThreads.has(params.threadId);
    if (restoreFactoryConfig && params.dynamicTools === undefined) {
      throw new Error("The operator's Codex tool catalog is unavailable for Factory worker restoration.");
    }
    const timeout = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const connection = this.createThreadOperationConnection(restoreFactoryConfig
      ? (method, submit) => {
          if (method !== "thread/resume") return submit();
          // The Outpost transport supplies the ordinary named permission
          // profile. Codex treats it as an override even if the mode matches.
          return this.reloadFactorySession(params.threadId,
            (name, payload) => this.rawConnection.request(name, payload, timeout), submit);
        }
      : undefined);

    const pendingFirstTurnResult = this.pendingFirstTurnThreadResults.get(params.threadId);
    if (params.reloadThreadForMcpConfig) {
      if (pendingFirstTurnResult || restoreFactoryConfig) throw new Error("Codex cannot reload MCP tools for this session yet.");
      await this.waitForThreadReload(params.threadId, "MCP tools", params.reloadThreadForMcpConfig === true);
    }
    // thread/resume primes the per-thread permission profile in codex
    // before later turn/start calls. A just-created thread has no rollout
    // yet, so stock Codex cannot resume it before the first turn. The
    // PwrAgent fork explicitly advertises a dynamic-tools resume extension
    // that supports this no-rollout refresh. The registry passes a complete
    // replacement catalog only after negotiating that exact capability.
    const shellEnvironmentChanged = pendingFirstTurnResult !== undefined
      && this.pendingFirstTurnShellEnvironments.get(params.threadId)
        !== JSON.stringify(params.codexEnvironmentRuntime?.shellEnvironment);
    // The registry negotiates dynamicTools before supplying it. Environment
    // changes must negotiate the same no-rollout resume extension themselves.
    let supportsPendingEnvironmentRefresh = params.dynamicTools !== undefined;
    if (shellEnvironmentChanged && !supportsPendingEnvironmentRefresh) {
      const capabilities = await this.readServerCapabilities().catch(() => undefined);
      supportsPendingEnvironmentRefresh =
        capabilities?.codeModeOutputReducer?.protocolVersion === 1
        && capabilities.codeModeOutputReducer.dynamicToolsResumeField === "dynamicTools";
    }
    const refreshPendingFirstTurn =
      pendingFirstTurnResult !== undefined
      && supportsPendingEnvironmentRefresh
      && (params.dynamicTools !== undefined || shellEnvironmentChanged);
    if (shellEnvironmentChanged && !supportsPendingEnvironmentRefresh) {
      // Stock Codex has no shell-environment override on turn/start. Preserve
      // the existing thread and apply the selection via resume on the next turn.
      for (const listener of this.notificationListeners) {
        await listener({
          method: "warning",
          params: {
            threadId: params.threadId,
            message: "This Codex version cannot change the environment before the first turn. This turn uses the thread's original environment; the selected environment will apply from the next turn.",
          },
        });
      }
    }
    let reloadDeveloperInstructions: string | undefined;
    if (!pendingFirstTurnResult && this.staleDeveloperInstructionThreads.delete(params.threadId)) {
      // The instructions changed before this thread had a rollout. It has one
      // now, so load it again with the current text before this turn. Codex
      // reloads only for a resume that carries an override, so removed
      // instructions are sent as an empty string.
      reloadDeveloperInstructions =
        (await this.threadDeveloperInstructionsResolver?.(params.threadId))?.trim() ?? "";
      try {
        if (!restoreFactoryConfig && !params.reloadThreadForMcpConfig) await this.unsubscribeThreadForReload(params.threadId);
      } catch (error) {
        this.staleDeveloperInstructionThreads.add(params.threadId);
        throw error;
      }
    }
    // A fork already has a rollout and can reload even before its first reply.
    const refreshHookState = !this.threadsAwaitingFirstTurn.has(params.threadId)
      && !restoreFactoryConfig && !params.reloadThreadForMcpConfig && reloadDeveloperInstructions === undefined
      && await this.reloadThreadForHookStateChange(params.threadId, params.config);
    let resumeResult = pendingFirstTurnResult;
    if (!pendingFirstTurnResult || refreshPendingFirstTurn || refreshHookState) {
      // Resume can replace the catalog or environment even if input
      // preparation or turn/start later fails. Drop proof before sending it.
      this.freshNativeVoiceThreads.delete(params.threadId);
      this.admittedNativeVoiceThreads.delete(params.threadId);
      const resume = requestWithFallbacks({
        client: connection,
        methods: ["thread/resume"],
        payloads: buildThreadResumePayloads(
          {
            threadId: params.threadId,
            cwd: params.cwd,
            approvalPolicy: params.approvalPolicy,
            approvalsReviewer: params.approvalsReviewer,
            sandbox: params.sandbox,
            model: params.model,
            serviceTier: params.serviceTier,
            reasoningEffort: params.reasoningEffort,
            fastMode: params.fastMode,
            codexEnvironmentRuntime: params.codexEnvironmentRuntime,
            config: params.config,
            defaultModeRequestUserInput: params.defaultModeRequestUserInput,
            bundledToolsDirectory: this.options.bundledToolsDirectory,
            buildShellEnvironment: this.host.buildShellEnvironment,
            dynamicTools: params.dynamicTools,
            pwrdrvrTokenMiser: params.pwrdrvrTokenMiser,
            developerInstructions: reloadDeveloperInstructions,
          },
          this.getProtocolCompatibility(),
        ),
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      }).catch((error: unknown) => {
        // A reload that did not happen is still owed to the next turn.
        if (reloadDeveloperInstructions !== undefined) {
          this.staleDeveloperInstructionThreads.add(params.threadId);
        }
        // This exact provider refusal proves that no turn was admitted by
        // this start. Keep the stage in a typed error; a turn/start failure
        // or transport timeout must never be mistaken for safe non-admission.
        throw classifyCodexResumeError(error, params.threadId);
      });
      // Environment overrides are applied by resume; continuing after a
      // failure would silently run the turn with the previous toolchain.
      resumeResult = params.requireThreadResume || params.reloadThreadForMcpConfig
        || restoreFactoryConfig
        || params.dynamicTools !== undefined
        || params.codexEnvironmentRuntime?.shellEnvironment !== undefined
        || shellEnvironmentChanged
        ? await resume
        : await resume.catch((error: unknown) => {
            // A shared Codex profile can be readable here while another
            // app-server holds its writer. turn/start cannot claim that
            // thread and would mask the conflict with "thread not found".
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof CodexThreadBusyBeforeStartError
              || message.toLowerCase().includes("already has an active writer")) {
              throw error;
            }
            this.host.logger.warn("thread/resume failed before turn/start", {
              threadId: params.threadId,
              requestedApprovalPolicy: params.approvalPolicy ?? null,
              requestedSandbox: params.sandbox ?? null,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          });
    }

    const resumedModel = extractStringProperty(resumeResult, "model");
    const payload = buildTurnStartPayload(
      {
        threadId: params.threadId,
        clientUserMessageId: params.clientUserMessageId,
        additionalContext: params.additionalContext,
        input: [],
        parentTurnId: params.parentTurnId,
        rootTurnId: params.rootTurnId,
        cwd: params.cwd,
        model: params.model,
        cyberAccessProgram: params.cyberAccessProgram,
        reasoningEffort: params.reasoningEffort,
        reasoningSummary: params.reasoningSummary,
        serviceTier: params.serviceTier,
        fastMode: params.fastMode,
        approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer,
        sandbox: params.sandbox,
        sandboxPolicy: this.buildSandboxPolicy(params.sandbox, params.cwd),
        collaborationMode: params.collaborationMode,
        collaborationFallbackModel: params.model?.trim() || resumedModel,
        collaborationFallbackReasoningEffort: extractStringProperty(
          resumeResult,
          "reasoningEffort",
          "reasoning_effort"
        ),
      },
      this.getProtocolCompatibility(),
    );
    if (payload.effort === "persistent") payload.model ??= resumedModel;
    const codexInput = await prepareCodexUserInput({
      supportsAudio: await this.supportsTurnAudio(params.input, payload.model ?? resumedModel),
      input: params.input,
      onInputTextPrepared: params.onInputTextPrepared,
    });
    payload.input = params.agentMemoryContext
      ? [...codexInput, { type: "text", text: params.agentMemoryContext, text_elements: [] }]
      : codexInput;
    if (restoreFactoryConfig) this.factoryConfiguredThreads.delete(params.threadId);
    params.onFactoryBuilderConfigReplaced?.();
    const result = await requestWithFallbacks({
      client: connection,
      methods: ["turn/start"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    const threadId = extractThreadIdFromValue(result) ?? params.threadId;
    const turnId = extractTurnIdFromValue(result) ?? buildPendingTurnId(threadId);
    const turn = asRecord(asRecord(result)?.turn);
    const status = pickString(turn ?? {}, ["status"]);
    const completion = turn && failedTaskCompletion(turn, turnId);
    const failure = asRecord(turn?.error) ?? asRecord(completion?.error);
    const terminalStatus = completion || (status === "completed" && failure) ? "failed" : status;
    if (terminalStatus === "completed" || terminalStatus === "failed" || terminalStatus === "interrupted") {
      const message = pickString(failure ?? {}, ["message"]);
      const codexErrorInfo = sanitizeCodexErrorInfoForTurnFailure(failure?.codexErrorInfo ?? failure?.codex_error_info);
      params.onTerminalResult?.({ threadId, turn: { id: turnId, status: terminalStatus,
        ...(message || terminalStatus === "failed" ? { error: {
          message: parseCodexTurnErrorMessage(message),
          ...(codexErrorInfo !== undefined ? { codexErrorInfo } : {}),
        } } : {}) } });
    } else {
      this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
        kind: "turn-accepted",
        threadId,
        turnId,
        now: this.now(),
      });
    }
    if (typeof turn?.rootTurnId === "string" || turn?.rootTurnId === null) {
      rememberBoundedMap(this.turnRoots, `${threadId}:${turnId}`, turn.rootTurnId, 1_000);
    }
    this.threadsAwaitingFirstTurn.delete(params.threadId);
    this.freshNativeVoiceThreads.delete(params.threadId);
    this.admittedNativeVoiceThreads.delete(params.threadId);
    this.pendingFirstTurnThreadResults.delete(params.threadId);
    this.pendingFirstTurnShellEnvironments.delete(params.threadId);
    await this.recordDerivedThreadNameWithCodex({
      threadId: params.threadId,
      input: params.input,
    });

    const reportedModel = extractStringProperty(turn, "model")
      ?? extractStringProperty(result, "model");
    const reportedReasoningEffort = extractStringProperty(turn, "reasoningEffort", "reasoning_effort", "effort")
      ?? extractStringProperty(result, "reasoningEffort", "reasoning_effort", "effort");

    return {
      threadId,
      turnId,
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedReasoningEffort ? { reasoningEffort: reportedReasoningEffort } : {}),
    };
  }

  async generateTitle(params: ThreadTitleAdapterParams): Promise<ThreadTitleAdapterResult> {
    return await this.runHelperStructuredTurn({
      helper: "thread_titles",
      model: params.model,
      // Codex's TUI uses this source for its own temporary title turns.
      // Evaluate lazily after ensureInitialized() so dynamic provider setup can update it.
      threadSource: () => (
        typeof this.options.tagTitleHelperThread === "function"
          ? this.options.tagTitleHelperThread()
          : this.options.tagTitleHelperThread
      ) ? "thread_title" : undefined,
      prompt: params.prompt,
      schema: params.schema,
      isMatch: TITLE_RECORD_PREDICATE,
      timeoutMs: params.timeoutMs,
      turnTimeoutMs: params.turnTimeoutMs,
    });
  }

  /**
   * Run a single ephemeral helper turn that returns a structured object of an
   * arbitrary schema (e.g. drafting an automation prompt). Mirrors the title
   * generation path; the output record is identified by `isMatch`.
   */
  async generateStructuredObject(params: {
    requireExactModel?: boolean;
    /** Which helper is running, for its per-helper override and effort. */
    signal?: AbortSignal;
    helper: HelperModelId;
    /** Overrides the row for this call only, when Codex offers it. */
    model?: string;
    reasoningEffort?: string;
    prompt: string;
    schema: Record<string, unknown>;
    system?: string;
    /** Explicitly remove execution and delegation tools for data-only helpers. */
    disableExecution?: boolean;
    isMatch: StructuredRecordPredicate;
    timeoutMs?: number;
    turnTimeoutMs?: number;
  }): Promise<ThreadTitleAdapterResult> {
    return await this.runHelperStructuredTurn(params);
  }

  /**
   * Run one ephemeral helper turn that may call PwrAgent dynamic tools.
   *
   * The same isolation as `generateStructuredObject` — a throwaway thread, a
   * scratch cwd, no project docs, every configured MCP server disabled and
   * attested — with exactly one capability added: the tools in
   * `dynamicTools`, serviced by `onToolCall` for this turn only.
   *
   * There is no return value beyond success or failure. The turn's product is
   * whatever its tools did, so the caller reads the outcome from the handler
   * it supplied.
   */
  async runHelperToolTurn(params: {
    helper: HelperModelId;
    model?: string;
    reasoningEffort?: string;
    prompt: string;
    system?: string;
    dynamicTools: CodexDynamicToolSpec[];
    onToolCall: HelperThreadToolCallHandler;
    timeoutMs?: number;
    turnTimeoutMs?: number;
  }): Promise<{ status: "ok" } | { status: "failed"; reason: string }> {
    const result = await this.runHelperStructuredTurn(params);
    return result.status === "ok"
      ? { status: "ok" }
      : { status: "failed", reason: result.reason };
  }

  /**
   * Returns only the effective MCP server names. Connection setup uses this to
   * avoid creating a transport-less disable entry for an alias that Codex did
   * not inherit. The protocol observer redacts the complete config response.
   */
  async readConfiguredMcpServerNames(params?: {
    cwd?: string;
  }): Promise<string[]> {
    await this.ensureInitialized();
    const result = await requestWithFallbacks({
      client: this.connection,
      diagnostics: { callerReason: CODEX_CONNECTION_MCP_CONFIG_READ_REASON },
      methods: ["config/read"],
      payloads: [{
        includeLayers: false,
        ...(params?.cwd ? { cwd: params.cwd } : {}),
      }],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    return readConfiguredMcpServerNames(result);
  }

  /** Read only configured MCP names; the observer wrapper strips secret values. */
  private async readHelperMcpServerNames(
    cwd: string,
    timeoutMs: number,
  ): Promise<string[]> {
    const result = await requestWithFallbacks({
      client: this.connection,
      diagnostics: { callerReason: CODEX_THREAD_TITLE_CONFIG_READ_REASON },
      methods: ["config/read"],
      payloads: [{ includeLayers: false, cwd }],
      timeoutMs,
    });
    return readConfiguredMcpServerNames(result);
  }

  private async attestHelperHasNoMcpTools(
    threadId: string,
    timeoutMs: number,
  ): Promise<void> {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    do {
      const result = await requestWithFallbacks({
        client: this.connection,
        methods: ["mcpServerStatus/list"],
        payloads: [{
          threadId,
          detail: "toolsAndAuthOnly",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }],
        timeoutMs,
      });
      const page = readMcpServerInventoryPage(result);
      if (page.namesWithTools.length > 0) {
        throw new Error("codex_title_helper_mcp_tools_present");
      }
      cursor = page.nextCursor;
      if (cursor) {
        if (seenCursors.has(cursor)) {
          throw new Error("codex_title_helper_mcp_inventory_repeated_cursor");
        }
        seenCursors.add(cursor);
      }
    } while (cursor);
  }

  private async runHelperStructuredTurn(params: {
    requireExactModel?: boolean;
    signal?: AbortSignal;
    helper: HelperModelId;
    model?: string;
    reasoningEffort?: string;
    prompt: string;
    threadSource?: CodexThreadStartParams["threadSource"] | (() => CodexThreadStartParams["threadSource"]);
    /** Omitted by a tool turn, whose product is its tool calls. */
    schema?: Record<string, unknown>;
    system?: string;
    disableExecution?: boolean;
    isMatch?: StructuredRecordPredicate;
    /**
     * PwrAgent tools this helper may call. Supplying these also supplies
     * `onToolCall`; one without the other either advertises tools nothing can
     * service or registers a handler nothing can reach.
     */
    dynamicTools?: CodexDynamicToolSpec[];
    onToolCall?: HelperThreadToolCallHandler;
    timeoutMs?: number;
    /**
     * How long the model itself may take to answer, separately from the
     * protocol round-trips around it. `timeoutMs` governs seven different
     * requests here — an MCP config read, thread start, MCP attestation,
     * turn start, and, in `finally`, a turn interrupt and an unsubscribe —
     * so raising it to buy a harder question more thinking time also grants
     * every wedged round-trip the same extra hang, including the cleanup
     * that runs on the timeout path. A caller with a big prompt needs the
     * one budget raised and the other left alone. Defaults to `timeoutMs`,
     * so a caller that does not care is unaffected.
     */
    turnTimeoutMs?: number;
  }): Promise<ThreadTitleAdapterResult> {
    await this.ensureInitialized();

    let helperThreadId: string | undefined;
    let helperTurnId: string | undefined;
    let helperTurnCompleted = false;
    const timeoutMs = params.timeoutMs ?? DEFAULT_CODEX_THREAD_TITLE_TIMEOUT_MS;
    const turnTimeoutMs = params.turnTimeoutMs ?? timeoutMs;
    const helperWorkspaceDir = await ensureCodexThreadTitleWorkspace();
    const selection = await this.resolveHelperModelSelection({
      helper: params.helper,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
    });
    const helperModel = selection.model;
    if (params.requireExactModel && helperModel !== params.model) {
      return { status: "unavailable", reason: "configured_helper_model_unavailable" };
    }
    if (!helperModel) {
      return { status: "unavailable", reason: "codex_helper_no_available_model" };
    }
    // Captured now, awaited with the result, so the helper turn does not wait on it.
    const accountKeyRead = (this.options.resolveUsageAccountKey?.()
      ?? this.readAccount().then((account) => usageAccountKey(account))).catch(() => undefined);
    const helperReasoningEffort = normalizeCodexReasoningEffort(
      selection.reasoningEffort,
    );
    const helperSystem = params.system?.trim() || "";
    const isToolTurn = Boolean(params.onToolCall);
    // A tool turn has no output schema, so nothing it emits should be
    // mistaken for a result. Never matching keeps `turn/completed` the only
    // thing that ends it.
    const helperPredicate: StructuredRecordPredicate =
      params.isMatch ?? (isToolTurn ? () => false : TITLE_RECORD_PREDICATE);
    const protocolCompatibility = this.getProtocolCompatibility();
    try {
      const mcpServerNames = await this.readHelperMcpServerNames(
        helperWorkspaceDir,
        timeoutMs,
      );
      const helperConfig = buildCodexHelperConfig(
        CODEX_THREAD_TITLE_CONFIG,
        mcpServerNames,
        params.disableExecution,
      );
      const legacyHelperConfig = buildCodexHelperConfig(
        LEGACY_CODEX_THREAD_TITLE_CONFIG,
        mcpServerNames,
        params.disableExecution,
      );
      const threadSource = typeof params.threadSource === "function"
        ? params.threadSource()
        : params.threadSource;
      const threadStartResult = await this.startHelperThread({
        client: this.connection,
        methods: ["thread/start"],
        payloads: [
          buildThreadStartPayload(
            {
              cwd: helperWorkspaceDir,
              runtimeWorkspaceRoots: [helperWorkspaceDir],
              environments: [],
              baseInstructions: helperSystem,
              model: helperModel,
              serviceTier: null,
              ephemeral: true,
              threadSource,
              config: helperConfig,
              ...this.options.helperExecutionPolicy,
              ...(params.dynamicTools ? { dynamicTools: params.dynamicTools } : {}),
            },
            protocolCompatibility,
          ),
          buildThreadStartPayload(
            {
              cwd: helperWorkspaceDir,
              runtimeWorkspaceRoots: [helperWorkspaceDir],
              environments: [],
              baseInstructions: helperSystem,
              model: helperModel,
              serviceTier: null,
              ephemeral: true,
              threadSource,
              config: legacyHelperConfig,
              ...this.options.helperExecutionPolicy,
              ...(params.dynamicTools ? { dynamicTools: params.dynamicTools } : {}),
            },
            protocolCompatibility,
          ),
        ],
        timeoutMs,
      });
      helperThreadId = extractThreadIdFromValue(threadStartResult);
      if (!helperThreadId) {
        return {
          status: "failed",
          reason: "codex_title_thread_start_missing_thread_id",
        };
      }
      const instructionSources = readThreadInstructionSources(threadStartResult);
      if (!instructionSources) {
        return {
          status: "failed",
          reason: "codex_title_thread_start_missing_instruction_sources",
        };
      }
      if (instructionSources.length > 0) {
        // Current Codex has no thread-level switch for process-owned global
        // AGENTS.md. The helper cwd and project-doc budget still exclude
        // project instructions, while the remaining global source is bounded
        // to one fresh copy because every helper uses a new ephemeral thread.
        const logPayload = {
          threadId: helperThreadId,
          instructionSourceCount: instructionSources.length,
        };
        if (instructionSources.length > 1 || !this.warnedHelperGlobalInstructionSource) {
          if (instructionSources.length === 1) {
            this.warnedHelperGlobalInstructionSource = true;
          }
          this.host.logger.warn("codex helper thread retained global instruction source", logPayload);
        } else {
          logCodexClientDebug(
            this.host.logger,
            "codex helper thread retained global instruction source",
            logPayload,
          );
        }
      }
      if (protocolCompatibility.supportsThreadScopedMcpServerStatus) {
        await this.attestHelperHasNoMcpTools(
          helperThreadId,
          timeoutMs,
        );
      } else {
        // Before 0.144, mcpServerStatus/list is process-wide even when a
        // threadId is supplied. Configured servers are still disabled in the
        // helper overlay, but that legacy inventory cannot attest the helper
        // without falsely rejecting tools active on interactive threads.
        logCodexClientDebug(this.host.logger, "codex helper skipped unavailable thread-scoped MCP attestation", {
          threadId: helperThreadId,
        });
      }
      this.helperThreadPredicates.set(helperThreadId, helperPredicate);
      if (params.onToolCall) {
        // Registered only after the attestation above proves this thread has
        // no MCP tools, and torn down in `finally`. Between those two points
        // the thread is the sole holder of this handler.
        this.helperThreadToolHandlers.set(helperThreadId, params.onToolCall);
        this.helperToolTurnThreadIds.add(helperThreadId);
      }

      params.signal?.throwIfAborted();
      const turnStartResult = await requestWithFallbacks({
        client: this.connection,
        methods: ["turn/start"],
        payloads: [
          buildTurnStartPayload(
            {
              threadId: helperThreadId,
              input: [{ type: "text", text: params.prompt, text_elements: [] }],
              model: helperModel,
              serviceTier: null,
              reasoningEffort: helperReasoningEffort,
              ...this.options.helperExecutionPolicy,
              ...(this.options.helperExecutionPolicy ? { sandboxPolicy: this.buildSandboxPolicy(this.options.helperExecutionPolicy.sandbox, helperWorkspaceDir) } : {}),
              ...(params.schema
                ? {
                    outputSchema:
                      params.schema as CodexTurnStartParams["outputSchema"],
                  }
                : {}),
            },
            protocolCompatibility,
          ),
        ],
        // This request can carry the finished answer (see the immediate
        // record check below), so it is the one round-trip that also has to
        // honour the model's budget. Bounding it at `timeoutMs` would make
        // a raised `turnTimeoutMs` a no-op whenever the app server
        // completes the helper turn inside `turn/start`.
        timeoutMs: Math.max(timeoutMs, turnTimeoutMs),
      });
      helperTurnId = extractTurnIdFromValue(turnStartResult);
      const immediateObject = findStructuredRecord(turnStartResult, helperPredicate);
      if (immediateObject) {
        helperTurnCompleted = true;
        const tokenUsage = readHelperTokenUsage(turnStartResult);
        const accountKey = await accountKeyRead;
        return {
          status: "ok",
          object: immediateObject,
          ...(accountKey ? { accountKey } : {}),
          helperThreadId,
          ...(helperTurnId ? { helperTurnId } : {}),
          model: helperModel,
          reasoningEffort: helperReasoningEffort,
          ...(tokenUsage !== undefined ? { tokenUsage } : {}),
        };
      }

      if (!helperTurnId) {
        return {
          status: "failed",
          reason: "codex_title_turn_start_missing_turn_id",
        };
      }

      const helperResult = await this.waitForHelperTurnTitle({
        threadId: helperThreadId,
        turnId: helperTurnId,
        timeoutMs: turnTimeoutMs,
        signal: params.signal,
      });
      helperTurnCompleted = true;
      const accountKey = await accountKeyRead;
      return {
        status: "ok",
        object: helperResult.object,
        ...(accountKey ? { accountKey } : {}),
        helperThreadId,
        helperTurnId,
        model: helperModel,
        reasoningEffort: helperReasoningEffort,
        ...(helperResult.tokenUsage !== undefined
          ? { tokenUsage: helperResult.tokenUsage }
          : {}),
      };
    } catch (error) {
      if (params.requireExactModel && params.disableExecution && error instanceof ModelStartRefused) throw error;
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (helperThreadId) {
        if (helperTurnId && !helperTurnCompleted) {
          await requestWithFallbacks({
            client: this.connection,
            methods: ["turn/interrupt"],
            payloads: [{ threadId: helperThreadId, turnId: helperTurnId }],
            timeoutMs,
          }).catch((error: unknown) => {
            this.host.logger.warn("codex helper turn cleanup interrupt failed", {
              threadId: helperThreadId,
              turnId: helperTurnId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        await requestWithFallbacks({
          client: this.connection,
          methods: ["thread/unsubscribe"],
          payloads: [{ threadId: helperThreadId }],
          timeoutMs,
        }).catch((error: unknown) => {
          this.host.logger.warn("codex helper thread unsubscribe failed", {
            threadId: helperThreadId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        if (helperTurnId) {
          const helperTurnKey = buildHelperTurnKey(helperThreadId, helperTurnId);
          this.completedHelperTurnResults.delete(helperTurnKey);
          this.helperTurnTitleObjects.delete(helperTurnKey);
          this.helperTurnTokenUsage.delete(helperTurnKey);
        }
        rememberBoundedMap(
          this.retiredHelperThreadIds,
          helperThreadId,
          true,
          RETIRED_HELPER_THREAD_MAX_SIZE,
        );
        this.helperThreadIds.delete(helperThreadId);
        this.subscribedThreads.delete(helperThreadId);
        this.keptSubAgentThreads.delete(helperThreadId);
        this.mcpStartupStatusByContext.delete(`thread:${helperThreadId}`);
        this.helperThreadPredicates.delete(helperThreadId);
        this.helperThreadToolHandlers.delete(helperThreadId);
        this.helperToolTurnThreadIds.delete(helperThreadId);
        this.noteLiveTurnActivity();
      }
    }
  }

  private async startHelperThread(
    params: Parameters<typeof requestWithFallbacks>[0],
    register = (threadId: string) => {
      this.retiredHelperThreadIds.delete(threadId);
      this.helperThreadIds.add(threadId);
    },
    pendingStarts = this.pendingHelperThreadStarts,
  ): Promise<unknown> {
    let resolveStarted!: (threadId: string | undefined) => void;
    const started = new Promise<string | undefined>((resolve) => { resolveStarted = resolve; });
    pendingStarts.add(started);
    let threadId: string | undefined;
    try {
      const result = await requestWithFallbacks(params);
      threadId = extractThreadIdFromValue(result);
      // Own notifications before instruction validation and MCP attestation
      // await further RPCs. Tool handlers still require successful attestation.
      if (threadId) register(threadId);
      return result;
    } finally {
      resolveStarted(threadId);
      pendingStarts.delete(started);
    }
  }

  async startReview(params: {
    threadId: string;
    target: AppServerReviewTarget;
    delivery?: AppServerReviewDelivery;
    model?: string;
    serviceTier?: string | null;
    reasoningEffort?: string;
    fastMode?: boolean;
    cwd?: string;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadStartParams["config"];
    dynamicTools?: CodexDynamicToolSpec[];
    requireThreadResume?: boolean;
  }): Promise<{ threadId: string; reviewThreadId: string; turnId: string }> {
    params = this.withAgentEnvironmentPolicy(params);
    await this.ensureInitialized();
    const reviewPayload = buildReviewStartPayload(params, this.initializeResult?.userAgent);
    const connection = this.createThreadOperationConnection();

    // Resume and settings updates can mutate the loaded thread even when
    // review/start fails. Revoke catalog admission before either request.
    this.freshNativeVoiceThreads.delete(params.threadId);
    this.admittedNativeVoiceThreads.delete(params.threadId);

    const pendingFirstTurn = this.pendingFirstTurnThreadResults.has(
      params.threadId,
    );
    const refreshHookState = !this.threadsAwaitingFirstTurn.has(params.threadId)
      && await this.reloadThreadForHookStateChange(params.threadId, params.config);
    if (!pendingFirstTurn || params.dynamicTools !== undefined || refreshHookState) {
      const resume = requestWithFallbacks({
        client: connection,
        methods: ["thread/resume"],
        payloads: buildThreadResumePayloads(
          {
            threadId: params.threadId,
            cwd: params.cwd,
            model: params.model,
            serviceTier: params.serviceTier,
            reasoningEffort: params.reasoningEffort,
            fastMode: params.fastMode,
            codexEnvironmentRuntime: params.codexEnvironmentRuntime,
            config: params.config,
            bundledToolsDirectory: this.options.bundledToolsDirectory,
            buildShellEnvironment: this.host.buildShellEnvironment,
            dynamicTools: params.dynamicTools,
          },
          this.getProtocolCompatibility(),
        ),
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      });
      if (params.requireThreadResume || params.dynamicTools !== undefined) {
        await resume;
      } else {
        await resume.catch(() => undefined);
      }
    }

    const settingsPayload = buildThreadSettingsUpdatePayload({
      threadId: params.threadId,
      model: params.model,
      serviceTier: params.serviceTier,
      reasoningEffort: params.reasoningEffort,
      fastMode: params.fastMode,
    });
    if (settingsPayload) {
      await requestWithFallbacks({
        client: connection,
        methods: ["thread/settings/update"],
        payloads: [settingsPayload],
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      });
    }

    const result = await requestWithFallbacks({
      client: connection,
      methods: ["review/start"],
      payloads: [reviewPayload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    const record = asRecord(result);
    const reviewThreadId =
      pickString(record ?? {}, ["reviewThreadId", "review_thread_id"]) ?? params.threadId;
    const turnRecord = asRecord(record?.turn);
    const turnId =
      extractTurnIdFromValue(result) ??
      pickString(turnRecord ?? {}, ["id", "turnId", "turn_id"]);
    if (!turnId) {
      throw new Error("codex app server review/start did not return turnId");
    }
    const terminalReviewStatus = pickString(turnRecord ?? {}, ["status"]);
    if (
      terminalReviewStatus !== "completed"
      && terminalReviewStatus !== "failed"
      && terminalReviewStatus !== "interrupted"
    ) {
      this.silentWatchdog = stepCodexSilentWatchdog(this.silentWatchdog, {
        kind: "turn-accepted",
        threadId: reviewThreadId,
        turnId,
        now: this.now(),
      });
    }
    this.threadsAwaitingFirstTurn.delete(reviewThreadId);
    this.pendingFirstTurnThreadResults.delete(params.threadId);
    this.pendingFirstTurnShellEnvironments.delete(params.threadId);

    return {
      threadId: params.threadId,
      reviewThreadId,
      turnId,
    };
  }

  async setTurnApprovalReviewer(params: TurnSettingsUpdateParams): Promise<TurnSettingsUpdateResponse> {
    await this.ensureInitialized();
    if (!this.getProtocolCompatibility().supportsAutoReview) {
      throw new Error("Changing the approval reviewer during a turn requires Codex 0.153.0 or later.");
    }
    const result = asRecord(await this.connection.request(
      "turn/settings/update",
      params,
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    ));
    if (result?.status !== "applied" && result?.status !== "targetUnavailable") {
      throw new Error("Codex returned an invalid approval reviewer update result.");
    }
    return { status: result.status };
  }

  async setThreadPermissions(params: {
    threadId: string;
    cwd?: string;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: ApprovalsReviewer;
    sandbox?: string;
    serviceTier?: string;
    reasoningEffort?: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();

    // A new thread has no rollout to resume until its first turn. Update the
    // loaded thread directly, preserving the selected reviewer before that turn.
    if (this.pendingFirstTurnThreadResults.has(params.threadId)
      && this.getProtocolCompatibility().supportsAutoReview) {
      const [permissions] = buildThreadResumePayloads(params, this.getProtocolCompatibility());
      const payload: CodexThreadSettingsUpdateParams = {
        threadId: params.threadId,
        approvalPolicy: permissions.approvalPolicy as CodexThreadSettingsUpdateParams["approvalPolicy"],
        approvalsReviewer: permissions.approvalsReviewer,
        sandboxPolicy: this.buildSandboxPolicy(params.sandbox, params.cwd),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
        ...(params.reasoningEffort ? { effort: normalizeCodexReasoningEffort(params.reasoningEffort) } : {}),
      };
      await this.connection.request("thread/settings/update", payload,
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      return { threadId: params.threadId };
    }

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/resume"],
      payloads: buildThreadResumePayloads(
        params,
        this.getProtocolCompatibility(),
      ),
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    });

    return {
      threadId: extractThreadIdFromValue(result) ?? params.threadId,
    };
  }

  async archiveThread(params: { threadId: string }): Promise<{ threadId: string }> {
    await this.ensureInitialized();

    await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/archive"],
      payloads: [{ threadId: params.threadId }],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      threadId: params.threadId,
    };
  }

  /** Retire an owned native review through Codex, retaining readable findings.
   * Recheck identity and idleness: a terminal notification must never archive
   * the parent or a child that has acquired new work. No workspace cleanup is
   * requested here; the parent owns that lifecycle. */
  async retireReviewThread(params: { threadId: string; parentThreadId: string }): Promise<boolean> {
    if (params.threadId === params.parentThreadId) return false;
    await this.ensureInitialized();
    const result = await this.connection.request("thread/read", { threadId: params.threadId, includeTurns: false },
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const thread = asRecord(asRecord(result)?.thread);
    if (!thread || thread.parentThreadId !== params.parentThreadId
      || readCodexThreadSourceKind(thread, null) !== "subAgentReview"
      || !["idle", "notLoaded"].includes(readThreadStatus(thread) ?? "")) return false;
    await this.archiveThread({ threadId: params.threadId });
    await this.connection.request("thread/unsubscribe", { threadId: params.threadId },
      this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    return true;
  }

  /**
   * Release an ephemeral thread that failed before its first turn was started.
   * Clears local first-turn tracking so client restart is never blocked, and
   * unsubscribes on a best-effort basis.
   */
  async discardUnusedThread(params: { threadId: string }): Promise<void> {
    this.threadsAwaitingFirstTurn.delete(params.threadId);
    this.freshNativeVoiceThreads.delete(params.threadId);
    this.admittedNativeVoiceThreads.delete(params.threadId);
    this.pendingFirstTurnThreadResults.delete(params.threadId);
    this.pendingFirstTurnShellEnvironments.delete(params.threadId);
    try {
      await this.ensureInitialized();
      await this.connection.request(
        "thread/unsubscribe",
        { threadId: params.threadId },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
    } catch {
      // Ephemeral threads with no started turn may already be closed or absent.
    }
  }

  async deleteThread(params: { threadId: string }): Promise<{ threadId: string }> {
    await this.ensureInitialized();
    await requestWithFallbacks({
      client: this.connection, methods: ["thread/delete"], payloads: [params],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    return { threadId: params.threadId };
  }

  async restoreThread(params: { threadId: string }): Promise<{ threadId: string }> {
    await this.ensureInitialized();

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/unarchive"],
      payloads: [{ threadId: params.threadId }],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      threadId: extractThreadIdFromValue(result) ?? params.threadId,
    };
  }

  async renameThread(params: {
    threadId: string;
    name: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();

    await this.setThreadNameWithCodex(params);
    this.recordedThreadNames.set(params.threadId, params.name);

    return {
      threadId: params.threadId,
    };
  }

  async updateThreadMetadata(params: {
    daybreakEnabled?: boolean;
    threadId: string;
    gitInfo?: {
      branch?: string | null;
      originUrl?: string | null;
      sha?: string | null;
    } | null;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/metadata/update"],
      payloads: [
        {
          threadId: params.threadId,
          gitInfo: params.gitInfo,
          daybreakEnabled: params.daybreakEnabled,
        },
      ],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      threadId: extractThreadIdFromValue(result) ?? params.threadId,
    };
  }

  async updateThreadWorkspace(params: {
    threadId: string;
    cwd: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();

    const payload = buildThreadSettingsUpdatePayload(params);
    if (!payload) {
      throw new Error("A non-empty workspace CWD is required.");
    }

    // Settings updates require a loaded thread. Newly created threads are
    // already loaded but cannot resume on stock Codex until their first turn
    // creates a rollout. Existing threads must resume at the destination:
    // handoff may have already removed the source worktree.
    if (!this.pendingFirstTurnThreadResults.has(params.threadId)) {
      await requestWithFallbacks({
        client: this.connection,
        methods: ["thread/resume"],
        payloads: buildThreadResumePayloads(
          { threadId: params.threadId, cwd: params.cwd.trim() },
          this.getProtocolCompatibility(),
        ),
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      });
    }

    const result = await requestWithFallbacks({
      client: this.connection,
      methods: ["thread/settings/update"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      threadId: extractThreadIdFromValue(result) ?? params.threadId,
    };
  }

  async interruptTurn(params: {
    threadId: string;
    turnId: string;
  }): Promise<{ threadId: string; turnId: string }> {
    await this.ensureInitialized();
    const connection = this.createThreadOperationConnection();

    await requestWithFallbacks({
      client: connection,
      methods: ["thread/resume"],
      payloads: buildThreadResumePayloads(
        {
          threadId: params.threadId,
        },
        this.getProtocolCompatibility(),
      ),
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    }).catch(() => undefined);

    try {
      const payload: CodexTurnInterruptParams = {
        threadId: params.threadId,
        turnId: params.turnId,
      };
      await requestWithFallbacks({
        client: connection,
        methods: ["turn/interrupt"],
        payloads: [payload],
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      });

      return {
        threadId: params.threadId,
        turnId: params.turnId,
      };
    } catch (error) {
      if (!isRequestTimeoutError(error, "turn/interrupt")) {
        throw error;
      }

      this.host.logger.warn(
        "turn/interrupt timed out; waiting for later status updates",
        {
          threadId: params.threadId,
          turnId: params.turnId,
        }
      );

      return {
        threadId: params.threadId,
        turnId: params.turnId,
      };
    }
  }

  /**
   * Replaces the thread's history with the prefix before `beforeTurnId`.
   * Codex leaves local files as they are. Readers hydrate the retained
   * history through `thread/turns/list`.
   */
  async revertThread(params: {
    threadId: string;
    beforeTurnId: string;
  }): Promise<void> {
    await this.ensureInitialized();
    if (!this.getProtocolCompatibility().supportsThreadRevert) {
      throw new Error("Update Codex to rewind threads");
    }
    const connection = this.createThreadOperationConnection();
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    await requestWithFallbacks({
      client: connection,
      methods: ["thread/resume"],
      payloads: buildThreadResumePayloads(
        { threadId: params.threadId },
        this.getProtocolCompatibility(),
      ),
      timeoutMs,
    });
    await requestWithFallbacks({
      client: connection,
      methods: ["thread/revert"],
      payloads: [
        {
          threadId: params.threadId,
          beforeTurnId: params.beforeTurnId,
        } satisfies CodexThreadRevertParams,
      ],
      timeoutMs,
    });
    this.invalidateThreadListings();
  }

  async compactThread(params: {
    threadId: string;
    model?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string; turnId: string; itemId?: string }> {
    await this.ensureInitialized();
    const connection = this.createThreadOperationConnection();

    await requestWithFallbacks({
      client: connection,
      methods: ["thread/resume"],
      payloads: buildThreadResumePayloads(params, this.getProtocolCompatibility()),
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    // Rejoining a loaded thread can preserve its previous model. Compaction
    // has no turn/start override, so apply the selection and await acceptance.
    const settings = buildThreadSettingsUpdatePayload(params);
    if (settings) {
      await requestWithFallbacks({
        client: connection,
        methods: ["thread/settings/update"],
        payloads: [settings],
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      });
    }

    await requestWithFallbacks({
      client: connection,
      methods: ["thread/compact/start"],
      payloads: [
        {
          threadId: params.threadId,
        },
      ],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      threadId: params.threadId,
      turnId: `compact:${params.threadId}`,
    };
  }

  async steerTurn(params: {
    threadId: string;
    input: AppServerTurnInputItem[];
    onInputTextPrepared?: (text: string | undefined) => void;
    expectedTurnId: string;
    /** Owner policy runs after initialization, input preparation and setup replay. */
    admitSteer?: (submit: () => Promise<unknown>) => Promise<unknown>;
  }): Promise<{ threadId: string; turnId: string }> {
    await this.ensureInitialized();
    const admit = params.admitSteer;
    const connection = this.createThreadOperationConnection(admit
      ? (method, submit) => method === "turn/steer" ? admit(submit) : submit()
      : undefined);

    const resumeResult = await requestWithFallbacks({
      client: connection,
      methods: ["thread/resume"],
      payloads: buildThreadResumePayloads(
        {
          threadId: params.threadId,
        },
        this.getProtocolCompatibility(),
      ),
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    }).catch(() => undefined);

    const codexInput = await prepareCodexUserInput({
      supportsAudio: await this.supportsTurnAudio(params.input, extractStringProperty(resumeResult, "model")),
      input: params.input,
      onInputTextPrepared: params.onInputTextPrepared,
    });
    const payload: CodexTurnSteerParams = {
      threadId: params.threadId,
      input: codexInput,
      expectedTurnId: params.expectedTurnId,
    };
    const result = await requestWithFallbacks({
      client: connection,
      methods: ["turn/steer"],
      payloads: [payload],
      timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    return {
      threadId: params.threadId,
      turnId: extractTurnIdFromValue(result) ?? params.expectedTurnId,
    };
  }

  private requestWhenAvailable(
    ...args: Parameters<JsonRpcConnection["request"]>
  ): Promise<unknown> {
    if (args[0] !== "thread/resume") {
      return this.runAdmittedRequest(() => this.rawConnection.request(...args));
    }
    return this.runAdmittedRequest(async () => {
      const closeGeneration = this.closeGeneration;
      const resume = await this.withThreadResumeSettings(args);
      if (this.pendingCloses > 0 || closeGeneration !== this.closeGeneration) {
        throw new Error("codex app server client closed");
      }
      return await this.rawConnection.request(...resume);
    });
  }

  /**
   * Supply the thread's current Agent instructions on every `thread/resume`.
   *
   * Codex reads `developerInstructions` when a resume loads the thread and
   * keeps that text for the loaded session, which is what it re-sends to the
   * model after compaction. Any resume can be the one that loads a thread: a
   * compaction, a rewind or a steer after the app restarts, as well as a turn.
   * One sent without the instructions would leave the session with none.
   * Codex ignores the field on a resume that rejoins a loaded thread.
   */
  private async withThreadDeveloperInstructions(
    args: Parameters<JsonRpcConnection["request"]>,
  ): Promise<Parameters<JsonRpcConnection["request"]>> {
    const resolver = this.threadDeveloperInstructionsResolver;
    const params = asRecord(args[1]);
    if (args[0] !== "thread/resume" || !resolver || !params
      || params.developerInstructions !== undefined) {
      return args;
    }
    const threadId = pickString(params, ["threadId"]);
    const instructions = threadId ? (await resolver(threadId))?.trim() : undefined;
    if (!instructions) return args;
    const [method, , ...rest] = args;
    return [method, { ...params, developerInstructions: instructions }, ...rest];
  }

  private async withThreadResumeSettings(
    args: Parameters<JsonRpcConnection["request"]>,
  ): Promise<Parameters<JsonRpcConnection["request"]>> {
    const resume = await this.withThreadDeveloperInstructions(args);
    const [method, payload, ...rest] = resume;
    const params = asRecord(payload);
    const threadId = params && pickString(params, ["threadId"]);
    if (!params || !threadId) return resume;
    const currentConfig = params.config as CodexThreadResumeParams["config"];
    const resumeConfig = await this.options.resolveThreadResumeConfig?.(threadId, currentConfig) ?? currentConfig;
    const names = await this.threadSkillExclusionsResolver?.(threadId);
    const config = await this.withSkillExclusions(resumeConfig, names);
    return config === currentConfig ? resume : [method, { ...params, config }, ...rest];
  }

  private async withSkillExclusions(
    config: CodexThreadStartParams["config"],
    names: readonly string[] | undefined,
  ): Promise<CodexThreadStartParams["config"]> {
    if (!names?.length) return config;
    if (!this.getProtocolCompatibility().supportsThreadSkillExclusions) {
      throw new Error("Update Codex to 0.164.0 or later to use skill profiles.");
    }
    // Request rules and App Server launch flags occupy the same Codex layer.
    // Preserve the launch rules and use the dotted key to leave its siblings alone.
    if (this.skillLaunchRules?.generation !== this.serverGeneration) {
      const pending = {
        generation: this.serverGeneration,
        rules: requestWithFallbacks({
          client: this.rawConnection,
          diagnostics: { callerReason: CODEX_SKILL_PROFILE_CONFIG_READ_REASON },
          methods: ["config/read"],
          payloads: [{ includeLayers: true }],
          timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        }).then(readCodexSkillLaunchRules).catch((error: unknown) => {
          if (this.skillLaunchRules === pending) this.skillLaunchRules = undefined;
          throw error;
        }),
      };
      this.skillLaunchRules = pending;
    }
    return {
      ...config,
      "skills.config": [
        ...await this.skillLaunchRules.rules,
        ...names.map((name) => ({ name, enabled: false })),
      ],
    };
  }

  provideThreadSkillExclusions(
    resolver: (threadId: string) => Promise<readonly string[] | undefined>,
  ): () => void {
    this.threadSkillExclusionsResolver = resolver;
    return () => {
      if (this.threadSkillExclusionsResolver === resolver) {
        this.threadSkillExclusionsResolver = undefined;
      }
    };
  }

  /**
   * The registry supplies each thread's current Agent instructions. Returns a
   * function that withdraws the resolver, like a subscription, so a client
   * that routes to several runtimes can give it to each one it starts.
   */
  provideThreadDeveloperInstructions(
    resolver: (threadId: string) => Promise<string | undefined>,
  ): () => void {
    this.threadDeveloperInstructionsResolver = resolver;
    return () => {
      if (this.threadDeveloperInstructionsResolver === resolver) {
        this.threadDeveloperInstructionsResolver = undefined;
      }
    };
  }

  private createThreadOperationConnection(
    admit?: (method: string, submit: () => Promise<unknown>) => Promise<unknown>,
  ): Pick<JsonRpcConnection, "request"> {
    let generation = this.serverGeneration;
    const setup: Array<Parameters<JsonRpcConnection["request"]>> = [];
    let setupThreadId: string | undefined;
    let unloadGeneration = 0;
    const threadUnloaded = () => setupThreadId !== undefined
      && (this.threadUnloadGenerations.get(setupThreadId) ?? 0) !== unloadGeneration;
    return {
      request: (...args) => this.runAdmittedRequest(async () => {
        const closeGeneration = this.closeGeneration;
        const request = async (...requestArgs: Parameters<JsonRpcConnection["request"]>) => {
          const sendArgs = requestArgs[0] === "thread/resume"
            ? await this.withThreadResumeSettings(requestArgs)
            : requestArgs;
          const submit = () => {
            if (this.pendingCloses > 0 || closeGeneration !== this.closeGeneration) {
              throw new Error("codex app server client closed");
            }
            return this.rawConnection.request(...sendArgs);
          };
          return await (admit ? admit(requestArgs[0], submit) : submit());
        };
        // Resume and settings belong to a process and to a loaded thread.
        // Reapply successful setup after recovery or after the thread
        // unloaded, with setup plus the next RPC admitted as one unit.
        // Never replay the action itself (turn/start, review/start, etc.).
        if (generation !== this.serverGeneration || threadUnloaded()) {
          for (const previous of setup) await request(...previous);
          generation = this.serverGeneration;
          if (setupThreadId) unloadGeneration = this.threadUnloadGenerations.get(setupThreadId) ?? 0;
        }
        const result = await request(...args);
        if (args[0] === "thread/resume" || args[0] === "thread/settings/update") {
          setup.push(args);
          const threadId = pickString(asRecord(args[1]) ?? {}, ["threadId"]);
          if (args[0] === "thread/resume" && threadId && setupThreadId === undefined) {
            setupThreadId = threadId;
            unloadGeneration = this.threadUnloadGenerations.get(threadId) ?? 0;
          }
        }
        return result;
      }),
    };
  }

  private async runAdmittedRequest<T>(work: () => Promise<T>): Promise<T> {
    if (this.pendingCloses > 0) throw new Error("codex app server client closed");
    const generation = this.closeGeneration;
    while (this.lifecycleBarrier) {
      await this.lifecycleBarrier;
    }
    // No await between the final admission check and registering the RPC.
    // A close must not let a previously admitted continuation revive a writer.
    if (generation !== this.closeGeneration || !this.initialized) {
      throw new Error("codex app server client closed");
    }
    const countsAsActivity = codexRequestCountsAsActivity();
    if (countsAsActivity) this.lastAppServerActivityAt = this.now();
    const request = work();
    this.activeRequests.add(request);
    try {
      return await request;
    } finally {
      this.activeRequests.delete(request);
      if (countsAsActivity) this.lastAppServerActivityAt = this.now();
    }
  }

  private async runLifecycle<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleBarrier;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    // Reserve synchronously, before awaiting initialization or in-flight RPCs.
    this.lifecycleBarrier = barrier;
    try {
      await previous;
      // Drain RPCs, not whole public operations: helper turns can wait for
      // notifications until close rejects their waiters. Their later RPCs
      // must return through admission instead of holding this lifecycle open.
      await Promise.allSettled([
        ...this.activeRequests,
        ...(this.initializationPromise ? [this.initializationPromise] : []),
      ]);
      return await work();
    } finally {
      if (this.lifecycleBarrier === barrier) this.lifecycleBarrier = null;
      release();
    }
  }

  isAuthenticationRequired(): boolean {
    return Boolean(this.rejectedCodexHome && this.host.authState.isBlocked(this.rejectedCodexHome));
  }

  private async ensureInitialized(): Promise<void> {
    if (this.retired) throw new Error("codex app server generation retired");
    if (this.rejectedCodexHome && !this.options.authenticationRecovery) {
      this.host.authState.assertAvailable(this.rejectedCodexHome);
    }
    if (this.pendingCloses > 0) throw new Error("codex app server client closed");
    const generation = this.closeGeneration;
    do {
      while (this.lifecycleBarrier) {
        await this.lifecycleBarrier;
      }
      if (generation !== this.closeGeneration) {
        throw new Error("codex app server client closed");
      }
      await this.initializeConnection();
      // A reservation may have arrived while initialization was in flight.
    } while (this.lifecycleBarrier);
  }

  private async initializeConnection(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // Bootstrap gate: when the deferred predicate is set and active,
    // refuse to spawn the Codex CLI subprocess at all. This is the
    // architectural choke point that lets `describeCodexBackend`
    // return a clean "deferred" placeholder for both (a) a fresh
    // PwrAgent profile mid-wizard and (b) a machine where the
    // operator hasn't yet confirmed they have a Codex CLI installed
    // (e.g. Linux without `codex` on PATH).
    if (this.options.isCodexBootstrapDeferred?.()) {
      throw new CodexBootstrapDeferredError();
    }

    if (this.initializationPromise) {
      await this.initializationPromise;
      return;
    }

    const restartStatus = this.restartStatus;
    if (restartStatus.stopped) {
      throw new CodexAppServerStoppedError(restartStatus.exits, restartStatus.windowMs);
    }

    const closeGeneration = this.closeGeneration;
    const serverGeneration = ++this.serverGeneration;
    const assertNotClosed = () => {
      if (closeGeneration !== this.closeGeneration || this.pendingCloses > 0) {
        throw new Error("codex app server client closed");
      }
      // An exit reset this attempt and a newer one owns the next server.
      if (serverGeneration !== this.serverGeneration) {
        throw new Error("codex app server exited during initialization");
      }
    };
    const initialization = (async () => {
      await this.waitForRestartBackoff();
      assertNotClosed();
      const startedAt = performance.now();
      await this.rawConnection.connect();
      assertNotClosed();
      this.host.logger.info("app-server transport connected", {
        durationMs: Math.round(performance.now() - startedAt),
      });

      const handshakeStartedAt = performance.now();
      try {
        const activationNonce =
          this.options.resolvePwrdrvrTokenMiserActivationNonce?.();
        const optOutNotificationMethods = [
          ...(this.options.optOutNotificationMethods ?? DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS),
        ];
        const initializeParams: CodexInitializeParams & {
          capabilities: CodexInitializeParams["capabilities"] & {
            pwrdrvrTokenMiser?: {
              version: 1;
              activationNonce: string;
            };
          };
        } = {
          clientInfo: {
            ...this.host.clientInfo,
            version: this.options.clientVersion ?? "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            ...(optOutNotificationMethods.length > 0
              ? { optOutNotificationMethods }
              : {}),
            ...(this.options.extensions && Object.keys(this.options.extensions).length > 0
              ? { extensions: this.options.extensions }
              : {}),
            ...(activationNonce
              ? {
                  pwrdrvrTokenMiser: {
                    version: 1,
                    activationNonce,
                  },
                }
              : {}),
          },
        };
        const result = await this.rawConnection.request("initialize", initializeParams);
        assertNotClosed();
        this.initializeResult = parseInitializeResponse(result);
        this.holdProvisionalAgentText = this.getProtocolCompatibility().supportsAnswerModeration
          || !codexVersionFromUserAgent(this.initializeResult?.userAgent);
        this.tokenMiserActivationNegotiated = Boolean(activationNonce);
      } catch (error) {
        if (!isAlreadyInitializedError(error)) {
          throw error;
        }
      }

      assertNotClosed();
      await this.rawConnection.notify("initialized", {});
      assertNotClosed();
      await this.registerSkillExtraRoots();
      assertNotClosed();
      this.initialized = true;
      this.restartPolicy.recordStarted();
      this.host.logger.info("app-server initialized", {
        handshakeDurationMs: Math.round(performance.now() - handshakeStartedAt),
        durationMs: Math.round(performance.now() - startedAt),
      });
    })();

    this.initializationPromise = initialization;
    try {
      await initialization;
    } finally {
      if (!this.initialized && this.initializationPromise === initialization) {
        this.initializationPromise = null;
      }
    }
  }

  /**
   * The skill roots the host wrote for this App Server and whether its last
   * handshake registered them; undefined when none were written.
   */
  readSkillExtraRoots(): { roots: readonly string[]; registered: boolean } | undefined {
    return this.skillExtraRoots;
  }

  private async registerSkillExtraRoots(): Promise<void> {
    this.skillExtraRoots = undefined;
    const resolve = this.options.resolveSkillExtraRoots;
    if (!resolve) return;
    try {
      const extraRoots = [...await resolve()];
      if (extraRoots.length === 0) return;
      this.skillExtraRoots = { roots: extraRoots, registered: false };
      await this.rawConnection.request("skills/extraRoots/set", { extraRoots });
      this.skillExtraRoots = { roots: extraRoots, registered: true };
    } catch (error) {
      this.host.logger.warn("codex skill roots not registered", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
