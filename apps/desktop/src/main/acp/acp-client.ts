import { CompactTurnSteerDeferred } from "@pwragent/owner-core/thread-steer-submission-lifecycle";
import { acpTurnError } from "./acp-turn-error.js";
import { AntigravityExecutorError, AntigravityExecutorWatch } from "./antigravity-executor-watch.js";
import { AntigravitySchedules, type ScheduleView } from "./antigravity-schedules.js";
import { GrokSessionPrompts, GrokTurnTargetChanged, isGrokWakeFailure, isGrokWakePrompt } from "./grok-native-turn.js";
import { ThreadTurnQueueDispatchBusy } from "@pwragent/owner-core/thread-turn-queue";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeAcpMcpServerConfigs, type AcpMcpServerConfig } from "@pwrdrvr/agent-acp/mcp-server-config";
import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpSessionStartMode,
  findAcpMirroredModeConfigOption,
} from "@pwragent/shared/acp-permission-mode";
import { stripAgentMemoryChunk } from "@pwragent/shared/contracts/agent-memory";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { ACP_AGENT_ELICITATION_META_KEY } from "@pwragent/shared/mcp-elicitation-purpose";
import { readPlanReplyDecision } from "@pwragent/shared/plan-review-replies";
import { buildAcpAgentInstructionBlock } from "../../shared/agent-instruction-delivery.js";
import { isAcpCompactPromptBlocks, isAcpSlashCommandPrompt } from "./acp-compact";
import { grokAdvertisedSkill, grokListedSkills } from "./grok-skills.js";
import { extractAcpContentImageParts } from "./acp-tool-images.js";
import { resolveAntigravitySandboxGitDirectories } from "./antigravity-sandbox-git-dirs.js";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args.js";
import type {
  AcpBackendId,
  AppServerAvailableCommandSummary,
  AppServerMcpElicitationRequestNotification,
  AppServerMcpElicitationSchema,
  AppServerPendingRequestNotification,
  AppServerSkillSummary,
  AppServerThreadActivityEntry,
  AppServerThreadMessageEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadReplay,
  AppServerThreadMessagePart,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpThreadRewindPoint } from "@pwragent/shared/contracts/agent";
import type {
  BackendAcpRuntimeCapabilities,
  BackendAcpRuntimeConfigOption,
  BackendAcpRuntimeModeState,
  BackendAcpRuntimeOptionSource,
  BackendAcpSessionRuntimeState,
} from "@pwragent/shared/contracts/backend";
import {
  AcpSessionReplayNormalizer,
  acpReplayPromptTextDigest,
  acpSessionReplayNormalizerOptions,
  enrichAcpToolUpdateWithTerminalSnapshots,
  extractAcpToolCallTerminalIds,
  isAcpUserBoilerplateMessage,
  MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES,
  readAcpContentText,
  readAcpMessageParts,
  readRecordedAcpPrompt,
  readAcpToolCallId,
  readAcpTopicTitle,
  readAcpUpdateTimestamp,
  loadAcpReplayKit,
  type AcpReplayKit,
  type AcpReplayTurnOutcome,
  type AcpSessionReasoningDelta,
  type AcpSessionReplayNormalizerOptions,
  type AcpSessionUpdate,
  type AcpReplayPromptIdentity,
} from "./acp-session-normalizer.js";
import {
  acpRuntimeSupportsAdditionalDirectories,
  acpRuntimeSupportsAudioPrompt,
  acpRuntimeSupportsLogout,
  acpRuntimeSupportsProviders,
  acpRuntimeSupportsSessionDelete,
  acpRuntimeSupportsSessionFork,
  acpRuntimeSupportsSessionLoad,
  acpRuntimeSupportsSessionResume,
  acpSessionRuntimeStateFromResponse,
  acpSessionRuntimeStateFromUpdate,
  normalizeAcpRuntimeCapabilities,
  readGrokModelMenu,
  replyReportsAcpModelMenu,
} from "./acp-runtime-capabilities.js";
import {
  ACP_PROTOCOL_VERSION_V1,
  ACP_PROTOCOL_VERSION_V2,
  AcpCancelRequestParamsSchema,
  AcpElicitationCompleteParamsSchema,
  AcpElicitationUrlParamsSchema,
  AcpFsReadTextFileParamsSchema,
  AcpFsWriteTextFileParamsSchema,
  AcpMcpConnectParamsSchema,
  AcpMcpDisconnectParamsSchema,
  AcpMcpMessageParamsSchema,
  AcpTerminalCreateParamsSchema,
  AcpTerminalIdParamsSchema,
  buildAcpInitializeParams,
  parseAcpCompactionUpdate,
  parseAcpInitializeResponse,
  parseAcpProvidersListResponse,
  parseAcpV2StateUpdate,
  shouldFallbackToV1Initialize,
  validateAcpElicitationUrl,
  type AcpAuthMethod,
  type AcpInitializeClientOptions,
  type AcpProtocolGeneration,
  type AcpProviderInfo,
} from "./acp-protocol-schemas.js";
import {
  GROK_INTERJECT_METHOD,
  GROK_SESSION_DELETE_METHOD,
  GROK_SUBAGENT_CANCEL_METHOD,
  GROK_TASK_KILL_METHOD,
  resolveAcpDialect,
  type AcpDialect,
} from "./acp-dialects.js";
import { AcpClientRequestHandler } from "./acp-client-request-handler.js";
import { AcpClientTerminalHost } from "./acp-client-terminals.js";
import type { AcpMcpBridge } from "./acp-mcp-bridge.js";
import { isAntigravitySteerableVersion } from "./acp-agent-capabilities.js";
import { AcpAssistantReply, AcpAssistantTextError, acpAssistantTextError } from "./acp-assistant-text-error.js";
import type { AcpPromptQuotaObserver } from "./acp-quota-holds.js";
import {
  normalizeGrokBillingStatus,
  type AcpProviderStatus,
} from "./acp-provider-status.js";
import { OPENCODE_PROMPT_ID_META, OPENCODE_SESSION_SIGNAL_METHOD } from "./opencode-session-plugin.js";
import {
  isGenericShellToolTitle,
  readAcpMcpToolName,
  readAcpProviderTool,
  readAcpToolCommand,
  readAcpToolContentCommand,
  readAcpToolText,
  unwrapAutomaticAcpCommand,
  unwrapAutomaticAcpTitle,
} from "./acp-command-extraction.js";
import {
  acpSessionExecutionMode,
  type AcpSessionMetadata,
  type AcpSessionStorage,
} from "@pwragent/owner-core/acp-storage";
import { acpSessionHasConversationHistory } from "@pwragent/owner-core/acp-thread-projection";
import { compareAntigravityVersions } from "../../shared/antigravity-setup.js";
import { isAntigravityVersion } from "./antigravity-runtime-retention.js";
import {
  isAcpClientTerminalSnapshot,
  isPwrAgentSyntheticAcpUpdate,
  retainAntigravityHistoryUpdate,
  usesAntigravityProviderHistory,
  type AcpRolloutRecord,
  type AcpRolloutStoreAppendParams,
} from "./acp-rollout-store.js";
import {
  foldAcpTurnUsage,
  mergeAcpPromptResultUsage,
  readAcpPromptResultUsage,
  readAcpPromptResultUsageEnvelope,
  readAcpSelectedModel,
  readAcpUsageEnvelope,
  type AcpTokenUsage,
  type AcpUsageEnvelope,
} from "./acp-usage.js";
import type { JsonRpcId } from "@pwrdrvr/agent-transport";
import {
  inspectAcpMcpPermission,
  readReportedMcpToolName,
  resolveAntigravityMcpToolTarget,
  type AcpMcpPermissionInspection,
} from "./acp-mcp-permission.js";
import { systemOrientationCovers } from "../agent-tools/pwragent-capability-orientation.js";
import { isManagedReviewLedgerToolName } from "../agent-tools/pwragent-managed-review-ledger-tools.js";
import { getMainLogger } from "../log.js";
import { canonicalOutpostPath } from "../headless/outpost-codex-sandbox.js";
import {
  ACP_WORKSPACE_HANDOFF_RECORD,
  ACP_WORKSPACE_HISTORY_URI,
  acpWorkspaceContinuationText,
  acpWorkspaceHistory,
} from "./acp-workspace-history.js";
import {
  acpElicitationUserInput,
  userInputAnswers,
} from "./acp-user-input.js";

const acpClientLog = getMainLogger("pwragent:acp-client");
/** Reading a session's local history before a load is logged from here. */
const SLOW_LOCAL_HISTORY_MS = 100;

export type AcpJsonRpcTransport = {
  readonly disconnected?: boolean;
  /** Whether the agent process was started with PwrAgent's bundled skills. */
  readonly pwragentSkillsLoaded?: boolean;
  readonly antigravityPlain?: boolean;
  disableReconnect?(): void;
  onDisconnect?(listener: () => void): () => void;
  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
  notify?(method: string, params?: Record<string, unknown>): Promise<void>;
  close?(): Promise<void>;
  onNotification(
    listener: (method: string, params: Record<string, unknown>) => void,
  ): () => void;
  onRequest?(
    listener: (
      method: string,
      params: Record<string, unknown>,
      id?: JsonRpcId,
    ) => Promise<unknown> | unknown,
  ): () => void;
};

// A turn's prompt has no deadline. The agent answers it when the turn ends,
// Stop sends session/cancel, and a dead agent process rejects every pending
// request. A wall-clock limit only abandoned turns that were still working:
// PwrAgent forgot the turn, the agent kept running and asking for approvals,
// and Stop had no turn to cancel. The transport arms a timer for every
// request, so this is the longest delay setTimeout accepts (about 24 days).
const ACP_TURN_PROMPT_REQUEST_TIMEOUT_MS = 2_147_483_647;
const ACP_CONTROL_PROMPT_REQUEST_TIMEOUT_MS = 60 * 60_000;
const ACP_TERMINAL_RESPONSE_GRACE_MS = 5_000;
const ACP_PROVIDER_STATUS_REQUEST_TIMEOUT_MS = 20_000;
const GROK_SKILLS_LIST_TIMEOUT_MS = 20_000;
const ACP_REWIND_REQUEST_TIMEOUT_MS = 20_000;
const ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS = 20_000;
const ACP_MAX_OPEN_URL_ELICITATIONS = 64;
/**
 * What Grok hears when its plan is shown instead of approved. It ends the
 * turn; the operator's reply decides what comes next.
 */
const GROK_PLAN_SHOWN_FEEDBACK =
  "PwrAgent showed your plan to the user. Stop here and wait for their reply: "
  + "they will ask you to implement it or tell you what to change.";
/** Most sessions `closeIdleSessions` releases in one pass. */
const ACP_IDLE_SESSION_CLOSE_LIMIT = 16;

type AcpIdleSessionCloseOptions = {
  idleMs: number;
  isSessionBusy?: (sessionId: string) => boolean;
  limit?: number;
  sessionId?: string;
  isStillSettled?: () => Promise<boolean>;
};

/** A session `closeIdleSessions` released, until a request reloads it. */
type AcpIdleClosedSession = {
  /** Settles when the session/close request does, whatever its outcome. */
  closed: Promise<void>;
  closeConfirmed?: boolean;
  /** The session/load in flight, shared by every request that needs it. */
  reopening?: Promise<void>;
  /** Whether the in-flight reopening suppresses transcript replay updates. */
  reopeningSuppressed?: boolean;
  /** Load succeeded, but confirming its mode and closing the worker both failed. */
  workerOpen?: boolean;
};

type AcpSessionLoadOptions = {
  suppressTranscriptReplay?: boolean;
  preferResume?: boolean;
  additionalDirectories?: string[];
  antigravityModeSelection?: string;
  /** When false, tolerate sessions that do not advertise the mode option (e.g. resetting to default). */
  antigravityModeExplicit?: boolean;
};

type AcpRuntimeOptionWrite = {
  sessionId: string;
  source: BackendAcpRuntimeOptionSource;
  optionId: string;
  value: string;
  reasoningEffort?: string;
  /** Refuse an explicit thought level the session does not offer. */
  rejectUnofferedThoughtLevel?: boolean;
  /** The owner supplied an explicit selection for Antigravity's mode option. */
  antigravityModeSession?: AcpSessionMetadata;
  /**
   * A session start's mode write: ACP session modes, or a mode config option
   * such as Antigravity's `mode` or Grok's `permission_mode`. The value came
   * from the agent's cached menu, so a mode this session's own start reply
   * does not list falls back by `acpSessionStartMode` instead of failing.
   */
  sessionStartMode?: true;
  /** A restricted start must check what the provider actually applied. */
  verifyStartAccess?: true;
};

/** The mode selectors a session's own session/new or session/load reply listed. */
type AcpSessionModeMenu = {
  modes?: BackendAcpRuntimeModeState;
  configOptions: BackendAcpRuntimeConfigOption[];
};

// Host configurations keep record environments for process/Codex callers;
// only ACP session requests use the protocol's array-based wire type.
export type { AcpMcpServerConfig, AcpMcpServerWireConfig } from "@pwrdrvr/agent-acp/mcp-server-config";

export type AcpMcpServerRegistration = {
  servers: AcpMcpServerConfig[];
  managedConnectionsViaGateway?: true;
  managedReviewLedgerAvailable?: true;
  bindThread?: (threadId: string) => Promise<void> | void;
  releaseSessionRegistration?: () => void;
  readListedJobMonitorCreation?: () => boolean | undefined;
  readCapabilityOrientation?: (options?: { skillDelivery?: "native" | "listed" | "none" }) => Promise<string | undefined>;
  /**
   * Whether the agent's permission prompt for `toolName` on the named server
   * can be answered without the operator: PwrAgent approves that call itself
   * or the tool only reads. A registration answers only for its own servers.
   */
  hostApprovesToolCall?: (serverName: string, toolName: string, args?: unknown) => Promise<boolean>;
};

// The session owns release only after rememberSessionMcpServers succeeds.
// Keep the original registration guarded while additional servers resolve.
class PendingMcpRegistration {
  constructor(public registration: AcpMcpServerRegistration | undefined) {}

  [Symbol.dispose](): void {
    this.registration?.releaseSessionRegistration?.();
  }
}

export type AcpMcpRegistrationSource =
  AcpMcpServerRegistration | (() => Promise<AcpMcpServerRegistration | undefined>);

export function mergeMcpServerRegistrations(
  ...registrations: Array<AcpMcpServerRegistration | undefined>
): AcpMcpServerRegistration {
  const present = registrations.filter(
    (registration): registration is AcpMcpServerRegistration =>
      registration !== undefined,
  );
  const approvers = present.flatMap((registration) =>
    registration.hostApprovesToolCall ? [registration.hostApprovesToolCall] : []);
  const releases = present.flatMap((registration) =>
    registration.releaseSessionRegistration ? [registration.releaseSessionRegistration] : []);
  return {
    servers: present.flatMap((registration) => registration.servers),
    ...(present.some((registration) => registration.managedConnectionsViaGateway)
      ? { managedConnectionsViaGateway: true }
      : {}),
    ...(present.some((registration) => registration.managedReviewLedgerAvailable)
      ? { managedReviewLedgerAvailable: true }
      : {}),
    readListedJobMonitorCreation: present.find((entry) => entry.readListedJobMonitorCreation)?.readListedJobMonitorCreation,
    readCapabilityOrientation: present.find((entry) => entry.readCapabilityOrientation)?.readCapabilityOrientation,
    ...(releases.length ? {
      releaseSessionRegistration: () => { for (const release of releases) release(); },
    } : {}),
    ...(approvers.length ? {
      hostApprovesToolCall: async (serverName: string, toolName: string, args?: unknown) => {
        for (const approves of approvers) {
          if (await approves(serverName, toolName, args)) return true;
        }
        return false;
      },
    } : {}),
    bindThread: async (threadId) => {
      for (const registration of present) {
        await registration.bindThread?.(threadId);
      }
    },
  };
}

// Grok accepts an MCP server name only when it starts with a letter or an
// underscore and holds only letters, digits, `_` and `-`. It connects a server
// with any other name and then drops all of its tools. Custom connection IDs
// always pass. The built-in `builtin:boat` does not. A rewritten name
// starts with `_`, so it cannot collide with a custom ID, which must start
// with a letter.
const ACP_MCP_SERVER_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const ANTIGRAVITY_MCP_ALIAS_PREFIX = "pwragent-s-";

// Antigravity 1.6 reports lazy MCP calls as an execute operation. Restore
// the flattened wire name before applying the existing registration checks.
function flattenAntigravityMcpCall(
  call: Record<string, unknown>,
  alias?: string,
): Record<string, unknown> | undefined {
  if (call.name !== "call_mcp_tool") return call;
  const input = asRecord(call.rawInput);
  const server = input?.ServerName;
  if (!input || typeof server !== "string" || !isDeepStrictEqual(input, call.args)) return undefined;
  if (server !== PWRAGENT_TOOL_NAMESPACE && !server.startsWith(ANTIGRAVITY_MCP_ALIAS_PREFIX)) return call;
  if (server !== (alias ?? PWRAGENT_TOOL_NAMESPACE) || typeof input.ToolName !== "string"
    || !/^[a-zA-Z0-9_.-]+$/u.test(input.ToolName) || !asRecord(input.Arguments)) return undefined;
  const name = `mcp_${server}_${input.ToolName}`;
  return { ...call, kind: "other", name, title: `Run ${name}`, rawInput: input.Arguments, args: input.Arguments };
}

// session/load replays completed lazy calls with the alias from the original
// turn. Use it only for display, never to establish a live registration.
function antigravityReplayAlias(call: Record<string, unknown>): string | undefined {
  const server = asRecord(call.rawInput)?.ServerName;
  return typeof server === "string" && /^pwragent-s-[0-9a-f]{16}$/u.test(server) ? server : undefined;
}

function canonicalAntigravityMcpCall(call: Record<string, unknown>, alias?: string): Record<string, unknown> {
  if (!alias) return call;
  const prefix = `mcp_${alias}_`;
  const canonical = `mcp_${PWRAGENT_TOOL_NAMESPACE}_`;
  const replace = (value: unknown, prefixWithVerb: string, canonicalWithVerb: string) =>
    typeof value === "string" && value.startsWith(prefixWithVerb)
      ? canonicalWithVerb + value.slice(prefixWithVerb.length)
      : value;
  const name = replace(call.name, prefix, canonical);
  const toolName = replace(call.toolName, prefix, canonical);
  const title = replace(call.title, `Run ${prefix}`, `Run ${canonical}`);
  if (name === call.name && toolName === call.toolName && title === call.title) return call;
  return {
    ...call,
    ...(name !== undefined ? { name } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

export function acpSafeMcpServerName(name: string): string {
  if (ACP_MCP_SERVER_NAME_PATTERN.test(name)) return name;
  return `_${name.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
}

function toAcpMcpServerWireConfigs(
  servers: readonly AcpMcpServerConfig[],
): ReturnType<typeof normalizeAcpMcpServerConfigs> {
  // Two names can rewrite to the same string (`a:b` and `a.b`). An agent
  // keeps one server per name, so give a rewritten name a numeric suffix
  // rather than let it hide another server's tools.
  const taken = new Set(servers.map((server) => server.name));
  return normalizeAcpMcpServerConfigs(servers.map((server) => {
    const safe = acpSafeMcpServerName(server.name);
    if (safe === server.name) return server;
    let name = safe;
    for (let suffix = 2; taken.has(name); suffix += 1) name = `${safe}_${suffix}`;
    taken.add(name);
    return { ...server, name };
  }));
}

/**
 * Antigravity names an MCP call `mcp_<server>_<tool>`. Returns the session
 * server and tool that name refers to, or undefined when no server, or more
 * than one, could have produced it. Antigravity may fold `-` to `_` or change
 * case, so a server matching only after folding still counts as a possible
 * source.
 */
export { resolveAntigravityMcpToolTarget };

/**
 * The choice PwrAgent adds to an Antigravity MCP tool approval when the agent
 * offers no `allow_always`. Antigravity accepts only the options it sent, so
 * PwrAgent keeps the grant itself and answers each later call to the same
 * tool in that thread with the agent's `allow_once`.
 */
export const ACP_THREAD_TOOL_GRANT_OPTION_ID = "pwragent_allow_tool_for_thread";
// System append survives compaction and same-process idle reloads.
// A persisted receipt alone cannot attest to it after a restart.
const ACP_SYSTEM_CAPABILITY_RECEIPT = "//system";

type AcpSessionMcpServers = {
  systemOrientation?: string;
  /** Names as the agent received them in `session/new` or `session/load`. */
  agentNames: string[];
  /** Names a live registration can vouch for. Absent while awaiting reload. */
  registeredNames?: ReadonlySet<string>;
  hostApprovesToolCall?: AcpMcpServerRegistration["hostApprovesToolCall"];
  managedConnectionsViaGateway?: true;
  readCapabilityOrientation?: AcpMcpServerRegistration["readCapabilityOrientation"];
  alias?: string;
  release?: () => void;
};

export type AcpPromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "audio"; mimeType: string; data: string }
  | {
      type: "resource_link";
      uri: string;
      name?: string;
      title?: string;
      description?: string;
      mimeType?: string;
      size?: number;
    }
  | { type: "resource"; resource: { uri: string; mimeType: "text/plain"; text: string } };

type AcpSessionStoreLike = Pick<
  AcpSessionStorage,
  "getSession" | "listSessions" | "upsertSession"
>;

type AcpRolloutStoreLike = {
  appendUpdate(params: AcpRolloutStoreAppendParams): void;
  flushAll?(): void;
  readUpdates(params: {
    backendId: AcpBackendId;
    sessionId: string;
  }): AcpRolloutRecord[];
  /** Reads without blocking the event loop; `readUpdates` stands in when absent. */
  readUpdatesAsync?(params: {
    backendId: AcpBackendId;
    sessionId: string;
  }): Promise<AcpRolloutRecord[]>;
};

type AcpPromptSteerHandoff = {
  nextGeneration: number;
  compactUsage?: AcpCompactPromptUsage;
  replacementReady: Promise<boolean>;
  confirm?: () => void;
  accept: () => void;
  reject: (error: unknown) => void;
};

type AcpCompactPromptUsage = {
  followsOrdinaryPrompt: boolean;
  baselineUsed?: number;
  pending?: AcpSessionUpdateEvent;
  pendingFromActiveCompact?: boolean;
};

type OpenCodeSteerPromptOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: unknown; handledDirectly?: boolean };

type AcpActiveTurn = {
  conversationHistoryConfirmed?: boolean;
  grokPromptId?: string;
  grokWakeEvents?: Set<string>;
  pendingGrokSteers?: number;
  grokTerminalDeferred?: { reason: unknown };
  deferredGrokUpdates?: Array<Record<string, unknown>>;
  reply: AcpAssistantReply;
  hasAssistantImage?: boolean;
  /** The agent compacted its history while this prompt ran. */
  compacted?: boolean;
  pendingAgentInstructionsReceipt?: string | null;
  /** The prompt itself is a leading `/compact` slash command. */
  isCompactCommand?: boolean;
  compactUsage?: AcpCompactPromptUsage;
  sentAgentMemory?: boolean;
  sentWorkspaceContext?: boolean;
  cancelBeforePrompt?: () => void;
  cancelDelivery?: Promise<void>;
  cancelDelivered?: true;
  executor?: AntigravityExecutorWatch;
  onTerminalUpdate?: (error?: Error) => void;
  openCodeProviderError?: Error;
  openCodePromptId?: string;
  openCodeRetrySignals?: Set<string>;
  terminalResponseGraceStarted?: boolean;
  terminalResponseGraceTimer?: ReturnType<typeof setTimeout>;
  turnId: string;
  promptDispatched?: boolean;
  promptGeneration: number;
  pendingSteerHandoff?: AcpPromptSteerHandoff;
  /** Concurrent `session/prompt` calls injected into an active OpenCode turn. */
  pendingOpenCodeSteerPrompts?: Set<Promise<OpenCodeSteerPromptOutcome>>;
  /** First asynchronous rejection from an injected OpenCode steer prompt. */
  openCodeSteerFailure?: unknown;
  accumulatedPromptUsage?: Record<string, unknown>;
};

type AcpSessionLoadState = {
  conversationHistoryConfirmed?: boolean;
  grokReplayEvents?: Set<string>;
  lastTimestampedTranscriptAt?: number;
  /** Updates the agent sent while the load was in flight, for its timing log. */
  replayedUpdates: number;
  replayedTranscript: boolean;
  suppressTranscriptReplay: boolean;
  restoringAntigravityMode?: boolean;
};

type AcpSessionLoadReplay = {
  lastTimestampedTranscriptAt?: number;
};

type AcpSessionMetadataUpdateOptions = {
  touchActivity?: boolean;
};

type AcpSuppressedControlPrompt = {
  executor?: AntigravityExecutorWatch;
  fallbackOutputText?: string;
  reply: AcpAssistantReply;
  model?: string;
  tokenUsage?: AcpTokenUsage;
};

type AcpHydratedSessionHistory = {
  isComplete: boolean;
  hasReplay?: boolean;
  hasProviderOnlyTurns?: boolean;
  antigravityReplayPrompts?: AcpReplayPromptIdentity[];
  antigravityLocalReplay?: AppServerThreadReplay;
  antigravityTurnOutcomes?: Map<string, AcpReplayTurnOutcome>;
  terminalSnapshots?: Map<string, Record<string, unknown>>;
};

type AcpEmbeddedTerminalBinding = {
  toolCallId: string;
  terminalIds: Set<string>;
  title?: string;
  kind?: string;
  lastPersistedFingerprint?: string;
};

type GrokMcpServerHealth = {
  name: string;
  status: "starting" | "ready" | "failed" | "cancelled";
  error?: string;
};

type AcpSessionUpdateEvent = {
  vendorTaskActivity?: AppServerThreadActivityEntry;
  assistantMessageItemId?: string;
  completedAssistantMessage?: AppServerThreadMessageEntry;
  completedReasoning?: AppServerThreadReasoningEntry;
  reasoningDelta?: AcpSessionReasoningDelta;
  fromSessionLoad?: boolean;
  contextUsageSource?: "compaction" | "session";
  completedAcpCompactionRequest?: true;
  sessionId: string;
  replay: AppServerThreadReplay;
  title?: string;
  turnId?: string;
  update: Record<string, unknown>;
};

export class AcpSessionTransferBusyError extends Error {
  constructor(readonly ready: Promise<void>, label = "Antigravity") {
    super(`Wait for ${label}'s active work to finish before moving the session.`);
  }
}

export type AcpAgentClientOptions = {
  backendId: AcpBackendId;
  agentDisplayName?: string;
  antigravityFullAccess?: boolean;
  antigravityWorkspaceCwd?: string;
  /** Process-level execution mode enforced by launch flags or staged config (e.g. Grok / Outpost OpenCode multi-slot). */
  processExecutionMode?: ThreadExecutionMode;
  /** Cancel all permission and elicitation prompts without waiting for an operator (Outpost `approvals = "never"`). */
  denyPermissions?: boolean;
  /** Canonical filesystem roots refused as a session `cwd` or additional directory (Outpost protected roots). */
  refusedWorkspaceRoots?: readonly string[];
  assertSessionOwner?: (sessionId: string) => void;
  initialRuntimeCapabilities?: BackendAcpRuntimeCapabilities;
  supportsTurnSteering?: boolean;
  rolloutStore?: AcpRolloutStoreLike;
  store: AcpSessionStoreLike;
  transport: AcpJsonRpcTransport;
  now?: () => number;
  scheduleExecutorExpiry?: (expire: () => void) => () => void;
  onUnknownModel?: () => void;
  onSessionStartError?: (error: unknown) => Promise<void>;
  onAntigravitySchedules?: (sessionId: string, view: ScheduleView, navigationChanged: boolean) => void;
  onGrokWakePending?: (sessionId: string, pending: boolean) => void;
  onNativeTurnStarted?: (event: { sessionId: string; turnId: string; startedAt: number }) => Promise<void> | void;
  onTurnStarted?: (event: { sessionId: string; turnId: string; native?: boolean }) => void;
  assertQuotaAvailable?: (sessionId: string) => void;
  observePromptQuota?: (sessionId: string) => AcpPromptQuotaObserver;
  onMcpServerHealth?: (sessionId: string, health: GrokMcpServerHealth) => void;
  onSessionUpdate?: (event: AcpSessionUpdateEvent) => Promise<void> | void;
  onPromptError?: (event: {
    completedAssistantMessage?: AppServerThreadMessageEntry;
    completedReasoning?: AppServerThreadReasoningEntry;
    sessionId: string;
    turnId: string;
    error: unknown;
    quotaHeldUntil?: number;
    usage?: AcpUsageEnvelope;
  }) => Promise<void> | void;
  onRuntimeCapabilities?: (event: {
    reportedModelMenu?: boolean;
    fromSessionLoad?: boolean;
    sessionId?: string;
    runtimeCapabilities: BackendAcpRuntimeCapabilities;
    runtimeState?: BackendAcpSessionRuntimeState;
  }) => Promise<void> | void;
  onSessionRuntimeStateChange?: (event: {
    fromSessionLoad?: boolean;
    sessionId: string;
    runtimeState: BackendAcpSessionRuntimeState;
  }) => Promise<void> | void;
  onRequest?: (
    request: AppServerPendingRequestNotification,
    signal?: AbortSignal,
  ) => Promise<unknown> | unknown;
  mcpServers?: (context: {
    backendId: AcpBackendId;
    cwd: string;
    runtimeCapabilities?: BackendAcpRuntimeCapabilities;
    sessionId?: string;
    managedReview?: boolean;
    taskMonitor?: true;
  }) =>
    | AcpMcpServerConfig[]
    | AcpMcpServerRegistration
    | Promise<AcpMcpServerConfig[] | AcpMcpServerRegistration>;
  /**
   * Names the agent tool catalog the MCP servers advertise now. An agent
   * lists a session's tools once, when session/new or session/load starts
   * its servers, so a session set up under another key is reloaded before
   * its next prompt.
   */
  agentToolCatalogKey?: () => string;
  readJobMonitorCreationPreference?: (sessionId?: string) => Promise<boolean>;
  onJobMonitorControlReady?: (sessionId: string) => Promise<void>;
  /** Override client capabilities advertised during `initialize`. */
  clientCapabilities?: AcpInitializeClientOptions;
  /** Optional injected terminal host (defaults to an isolated per-client host). */
  clientTerminalHost?: AcpClientTerminalHost;
  /** Base environment for default client-hosted `terminal/create` processes. */
  terminalBaseEnv?: NodeJS.ProcessEnv;
  /** Resolve the base environment for client-hosted `terminal/create` processes asynchronously. */
  resolveTerminalBaseEnv?: () => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined;
  /** Optional MCP-over-ACP bridge for `mcp/{connect,message,disconnect}`. */
  mcpBridge?: AcpMcpBridge;
  /** Invoked when an agent sends `elicitation/complete` (or a dialect equivalent). */
  onElicitationComplete?: (event: {
    elicitationId: string;
    sessionId?: string;
    requestId?: string;
  }) => void;
  /** Invoked when an agent sends `$/cancel_request`. */
  onRequestCancelled?: (event: { requestId: JsonRpcId }) => void;
};

type AcpJobMonitorCatalog = {
  enabled: boolean;
  readListed: () => boolean | undefined;
  fromLoad: boolean;
};

export type AcpClientReplayRevision = {
  /** Monotonic per-client instance ID distinguishing different processes/slots. */
  readonly clientInstanceId: number;
  /** Incremented whenever a session's normalizer is created, replaced, or deleted. */
  readonly sessionGeneration: number;
  /** Monotonic revision of the session's `AcpSessionReplayNormalizer`. */
  readonly normalizerRevision: number;
  /** Reflects the `cancelDelivered` idle-status override on `readReplay`. */
  readonly cancelDelivered: boolean;
  /** True while `session/load` or resume is in flight for this session. */
  readonly loading: boolean;
};

let nextAcpClientInstanceId = 0;

export class AcpAgentClient {
  private readonly clientInstanceId = ++nextAcpClientInstanceId;
  private readonly normalizers = new Map<string, AcpSessionReplayNormalizer>();
  private readonly sessionNormalizerGenerations = new Map<string, number>();
  private readonly jobMonitorCatalogs = new Map<string, AcpJobMonitorCatalog>();
  private readonly grokPrompts = new Map<string, GrokSessionPrompts>();
  private readonly grokBackgroundSessions = new Set<string>();
  private readonly schedules = new Map<string, AntigravitySchedules>();
  private readonly antigravityBackgroundCommands = new Map<string, Set<string>>();
  private readonly activeTurns = new Map<string, AcpActiveTurn>();
  // Grok advertises commands before session/new tells us their protocol session ID.
  private grokSessionStarts = 0;
  private readonly grokStartupHealth = new Map<string, Map<string, GrokMcpServerHealth>>();
  private readonly grokStartupAdvertisements = new Map<string, Record<string, unknown>>();
  private readonly grokTrustRequests = new Map<JsonRpcId, {
    ready: PromiseWithResolvers<void>;
    controller: AbortController;
  }>();
  private readonly grokTrustIdsBySession = new Map<string, Set<JsonRpcId>>();
  private readonly unboundGrokTrust = new Set<PromiseWithResolvers<void>>();
  private readonly grokProjectTrust = new Map<string, boolean>();
  private readonly grokTrustReloads = new Set<string>();
  private readonly grokSkillScans = new Map<string, { issued: number; applied: number; pending: number }>();
  private readonly loadedSessionCwds = new Map<string, string | undefined>();
  private readonly antigravityPrimaryCwds = new Map<string, string>();
  // The option menus each session's own latest reply reported, by protocol
  // session id. On Kimi the model decides which thought levels exist and the
  // agent refuses any other, so a level is checked against its session's menu,
  // never the client-wide snapshot, which is whichever session wrote last.
  private readonly sessionConfigOptions = new Map<
    string,
    BackendAcpRuntimeConfigOption[]
  >();
  // The mode selectors each session's own session/new or session/load reply
  // listed, by protocol session id. Unlike `sessionConfigOptions`, a later
  // reply without a menu leaves this alone: a start writes its model before
  // its mode, and the model write's reply need not repeat the mode menu.
  private readonly sessionModeMenus = new Map<string, AcpSessionModeMenu>();
  private readonly suppressedControlPromptSessions = new Map<
    string,
    AcpSuppressedControlPrompt
  >();
  private readonly loadingSessions = new Map<string, AcpSessionLoadState>();
  private readonly sessionLoadReplays = new Map<string, AcpSessionLoadReplay>();
  private readonly agentSessionIdsByAppSessionId = new Map<string, string>();
  private readonly appSessionIdsByAgentSessionId = new Map<string, string>();
  private readonly retainableSessionIds = new Set<string>();
  /**
   * When each session last saw a request, an update or a permission request,
   * by app session id. An ACP agent keeps a session's MCP servers running
   * until session/close, so `closeIdleSessions` releases quiet ones.
   */
  private readonly sessionLastActivityAt = new Map<string, number>();
  /**
   * The context fill each session last reported live in `usage_update`, with
   * the agent session that reported it: a thread bound to a new agent session
   * starts a new baseline.
   */
  private readonly sessionContextFill = new Map<
    string,
    { protocolSessionId: string; used: number }
  >();
  /** Permission requests the agent is waiting on, by app session id. */
  private readonly pendingPermissionRequests = new Map<string, number>();
  private readonly promptPermissionScopes = new Map<string, AbortController>();
  /**
   * Sessions that must load before the next request. An Antigravity worker
   * can still be open here if mode confirmation and cleanup both failed.
   */
  private readonly idleClosedSessions = new Map<string, AcpIdleClosedSession>();
  /** Continue capped sweeps past sessions already inspected in this round. */
  private idleSessionScan?: MapIterator<string>;
  /**
   * The session/load or resume each session is waiting on, including an
   * idle-closed session's reopen with transcript replay. Overlapping callers
   * wait for it instead of replaying the transcript a second time.
   */
  private readonly sessionLoadsInFlight = new Map<string, Promise<unknown>>();
  /** Counts closes and deletes per session, so a waiter can tell one happened. */
  private readonly sessionCloseGenerations = new Map<string, number>();
  /**
   * Helper sessions that session/load cannot rebuild as they were created:
   * session/new carried an agent profile in `_meta`, or no MCP servers, and
   * session/load would bring back neither. They are never idle-closed.
   */
  private readonly sessionsWithoutFaithfulReload = new Set<string>();
  private antigravityReplayStorageSupported = false;
  /** Throwaway command probes whose explicit close needs another attempt. */
  private readonly pendingCommandDiscoveryCloses = new Set<string>();
  private readonly pendingManagedReviewSessions = new Set<string>();
  /** The `agentToolCatalogKey` each session's MCP servers started under, by app session id. */
  private readonly sessionAgentToolCatalogKeys = new Map<string, string>();
  /** The MCP servers each session's agent last received. */
  private readonly sessionMcpServers = new Map<string, AcpSessionMcpServers>();
  /** Managed review child sessions that received the in-memory candidate ledger MCP server. */
  private readonly managedReviewLedgerSessions = new Set<string>();
  private readonly managedReviewLedgerToolCalls = new Map<string, Map<string, string>>();
  /** MCP tools the operator allowed for the rest of a thread. */
  private readonly sessionMcpToolGrants = new Map<string, Set<string>>();
  /** Per-session FIFO queue so async emit work (e.g. image materialization) cannot reorder events. */
  private readonly sessionNotificationQueues = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly approvalRequesterName: string;
  private readonly dialect: AcpDialect;
  private readonly clientTerminals: AcpClientTerminalHost;
  /** Maps `${sessionId}\0${terminalId}` to the bound tool call referencing it via ToolCallContent::Terminal. */
  private readonly embeddedTerminalToolCalls = new Map<string, AcpEmbeddedTerminalBinding>();
  /** Maps `${sessionId}\0${toolCallId}` to the shared embedded-terminal binding for incremental updates. */
  private readonly embeddedToolCallBindings = new Map<string, AcpEmbeddedTerminalBinding>();
  private readonly mcpBridge?: AcpMcpBridge;
  private readonly sessionFsHandlers = new Map<string, AcpClientRequestHandler>();
  private readonly sessionAdditionalDirectories = new Map<string, string[]>();
  private readonly openUrlElicitations = new Map<
    string,
    { sessionId?: string; requestId?: string; completedAt?: number }
  >();
  private readonly v2PromptWaiters = new Map<
    string,
    PromiseWithResolvers<Record<string, unknown>>
  >();
  private readonly sessionFsWriteGrants = new Set<string>();
  private readonly sessionTerminalGrants = new Set<string>();
  private protocolGeneration: AcpProtocolGeneration = ACP_PROTOCOL_VERSION_V1;
  private authMethods: AcpAuthMethod[] = [];
  private unsubscribe?: () => void;
  private unsubscribeRequest?: () => void;
  private unsubscribeDisconnect?: () => void;
  private runtimeCapabilities?: BackendAcpRuntimeCapabilities;
  private archiveRestoreSupported = false;
  private antigravitySessionListSupported = false;
  private jobMonitorCatalogRefreshSupported = false;
  private supportsAntigravitySystemPromptAppend = false;
  private readonly normalizerOptions: AcpSessionReplayNormalizerOptions;
  private replayKit?: AcpReplayKit;
  private activeOperations = 0;
  private readonly activeSessionOperations = new Map<string, number>();
  private disposed = false;
  private idleOperationWaiter?: PromiseWithResolvers<void>;
  private targetedCloseTail = Promise.resolve();
  private readonly transferWaiters = new Map<string, PromiseWithResolvers<void>>();

  constructor(private readonly options: AcpAgentClientOptions) {
    // Initialization and loaded sessions belong to one child. The client
    // owner must create a fresh client if that child disconnects.
    options.transport.disableReconnect?.();
    this.now = options.now ?? Date.now;
    this.runtimeCapabilities = options.initialRuntimeCapabilities;
    this.approvalRequesterName = approvalRequesterNameForOptions(options);
    this.dialect = resolveAcpDialect(options.backendId);
    this.clientTerminals = options.clientTerminalHost ?? new AcpClientTerminalHost({
      now: this.now,
      backendId: options.backendId,
      ...(options.terminalBaseEnv ? { baseEnv: options.terminalBaseEnv } : {}),
      ...(options.resolveTerminalBaseEnv ? { resolveBaseEnv: options.resolveTerminalBaseEnv } : {}),
    });
    this.clientTerminals.setOnTerminalChange((event) => {
      if (event.kind === "evict") {
        this.forgetEmbeddedTerminal(event.sessionId, event.terminalId);
      } else {
        this.publishEmbeddedTerminalUpdate(event.sessionId, event.terminalId, event.kind);
      }
    });
    this.mcpBridge = options.mcpBridge;
    this.normalizerOptions = acpSessionReplayNormalizerOptions(options.backendId);
  }

  getProtocolGeneration(): AcpProtocolGeneration {
    return this.protocolGeneration;
  }

  getAuthMethods(): AcpAuthMethod[] {
    return [...this.authMethods];
  }

  get disconnected(): boolean {
    return this.options.transport.disconnected === true;
  }

  async initialize(): Promise<void> {
    this.replayKit = await loadAcpReplayKit();
    this.unsubscribeDisconnect = this.options.transport.onDisconnect?.(() => {
      this.antigravityBackgroundCommands.clear();
      this.clearSchedules();
      this.failGrokWakes("Grok disconnected during a native turn");
      this.cancelGrokTrustRequests();
      this.wakeIdleOperationWaiter();
      this.releaseAllTransferWaiters();
      this.rejectPendingV2PromptWaiters(new Error("ACP agent disconnected before prompt settled"));
      void this.clientTerminals.disposeAll().catch(() => undefined);
      void this.mcpBridge?.disposeAll().catch(() => undefined);
    });
    this.unsubscribe = this.options.transport.onNotification((method, params) => {
      if (this.dialect.id === "grok" && (this.disposed || this.disconnected)) return;
      if (method === OPENCODE_SESSION_SIGNAL_METHOD && this.options.backendId === "acp:opencode") {
        this.applyOpenCodeSessionSignal(params);
        return;
      }
      if (method === "session/update") {
        this.applySessionUpdate(params);
        return;
      }
      if (method === "elicitation/complete" || method === "session/elicitation/complete") {
        this.handleElicitationCompleteNotification(params);
        return;
      }
      const dialectElicitationComplete = this.dialect.parseElicitationCompleteNotification?.(
        method,
        params,
      );
      if (dialectElicitationComplete) {
        this.recordUrlElicitationCompleted(dialectElicitationComplete.elicitationId);
        return;
      }
      if (method === "$/cancel_request") {
        const parsedCancel = AcpCancelRequestParamsSchema.safeParse(params);
        if (parsedCancel.success) {
          const trust = this.grokTrustRequests.get(parsedCancel.data.requestId);
          trust?.controller.abort();
          trust?.ready.resolve();
          this.options.onRequestCancelled?.({ requestId: parsedCancel.data.requestId });
        }
        return;
      }
      if (this.dialect.id === "grok") {
        const name = method.startsWith("_") ? method.slice(1) : method;
        if (name === "x.ai/queue/changed") {
          if (typeof params.runningPromptId === "string") {
            this.applySessionUpdate({ ...params, update: { kind: "grok_running_prompt", prompt_id: params.runningPromptId } });
          }
          return;
        }
        if (name === "x.ai/scheduled_task_created" || name === "x.ai/scheduled_task_deleted") {
          const update = asRecord(params.update);
          if (asRecord(params._meta)?.isReplay !== true && typeof params.sessionId === "string" && typeof update?.task_id === "string") {
            const sessionId = this.appSessionIdFor(params.sessionId);
            const state = this.grokSessionPrompts(sessionId);
            if (name === "x.ai/scheduled_task_created") state?.schedules.add(update.task_id);
            else state?.schedules.delete(update.task_id);
            this.resolveReadyTransfer(sessionId);
          }
          return;
        }
        if (name === "x.ai/mcp/server_status") {
          this.receiveGrokMcpServerHealth(params);
          return;
        }
        if (name === "x.ai/models/update") {
          const models = readGrokModelMenu(params);
          if (models && !isDeepStrictEqual(models, this.runtimeCapabilities?.models)) {
            const now = this.now();
            this.runtimeCapabilities = {
              ...this.runtimeCapabilities, schemaVersion: 1, status: "discovered",
              source: "models-update", checkedAt: now, discoveredAt: now, models,
            };
            this.notifyRuntimeCapabilities(params, { runtimeCapabilities: this.runtimeCapabilities });
          }
          return;
        }
        if (name === "x.ai/session/update" || name === "x.ai/task_backgrounded" || name === "x.ai/task_completed") {
          const update = asRecord(params.update);
          const kind = update?.sessionUpdate;
          if (!update || (name !== "x.ai/session/update" && name !== `x.ai/${kind}`)) return;
          // Grok replays the same task payload under session/update. Preserve
          // envelope metadata so replay cannot finish a live turn or re-emit a task.
          if (kind === "task_backgrounded" || kind === "task_completed") {
            this.applySessionUpdate({ ...params, update: { ...update, sessionUpdate: `x.ai/${kind}` } });
          } else {
            this.applySessionUpdate(params);
          }
          return;
        }
      }
      // Grok's vendor notification carries the auto-generated session
      // summary at the end of the first turn. Its envelope shape matches
      // session/update (`{ sessionId, update: { sessionUpdate, ... } }`), so
      // the same dispatch path handles it — readAcpTopicTitle picks the
      // title out of the "session_summary_generated" kind, and the
      // normalizer treats the inner update as thread metadata rather than
      // a transcript entry (see acp-session-normalizer.ts:118).
      if (method === "_x.ai/session_notification" || method === "x.ai/session_notification") {
        const update = asRecord(params.update);
        acpClientLog.debug("grok vendor notification", {
          backendId: this.options.backendId,
          sessionUpdate: update?.sessionUpdate,
          hasSummary: Boolean(
            (update as { session_summary?: string } | undefined)
              ?.session_summary?.trim()
              || (update as { sessionSummary?: string } | undefined)
                ?.sessionSummary?.trim(),
          ),
        });
        this.applySessionUpdate(params);
        // Grok reloads plugins after persisting the operator's grant. A skills
        // list now asks Grok to rebuild and advertise its native session skills.
        if (typeof params.sessionId === "string" && this.grokCatalogNeedsReload(params.sessionId, update)) {
          const session = this.options.store.getSession(this.options.backendId, this.appSessionIdFor(params.sessionId));
          if (session?.cwd) void this.reloadGrokTrustCatalog(session.sessionId, session.cwd).catch((error: unknown) => {
            acpClientLog.warn("Could not reload Grok skills after folder trust", { error: String(error) });
          });
        }
      }
    });
    this.unsubscribeRequest = this.options.transport.onRequest?.(
      async (method, params, id) => await this.handleAcpRequest(method, params, id),
    );
    const clientCapOptions: AcpInitializeClientOptions = {
      protocolVersion: ACP_PROTOCOL_VERSION_V2,
      authTerminal: false,
      elicitationForm: true,
      elicitationUrl: true,
      fs: {
        readTextFile: true,
        writeTextFile: true,
      },
      // Grok delegates its shell tool when terminal support is advertised, but
      // sends a shell command line in terminal/create's executable field.
      terminal: this.options.backendId !== "acp:grok",
      sessionCompaction: true,
      sessionNotices: true,
      ...this.options.clientCapabilities,
      ...(this.options.backendId === "acp:grok" && this.options.onRequest ? {
        meta: { ...this.options.clientCapabilities?.meta, "x.ai/folderTrust": { interactive: true } },
      } : {}),
      // Grok's generic client silently denies Auto classifier refusals;
      // "extension" prompts the user without writing persistent command grants.
      ...(this.options.backendId === "acp:grok" || this.options.clientCapabilities?.requestMeta
        ? {
            requestMeta: {
              ...(this.options.backendId === "acp:grok" ? { clientType: "extension" } : {}),
              ...this.options.clientCapabilities?.requestMeta,
            },
          }
        : {}),
    };
    const result = await this.requestInitializeWithFallback(clientCapOptions);
    const parsedInit = parseAcpInitializeResponse(result);
    this.protocolGeneration = parsedInit?.protocolGeneration ?? ACP_PROTOCOL_VERSION_V1;
    this.authMethods = parsedInit?.authMethods ?? [];
    // Destructive archive eligibility must use this process's advertisement,
    // rather than inheriting a cached capability from an older executable.
    const advertised = normalizeAcpRuntimeCapabilities({
      value: result, now: this.now(), source: "initialize",
    })?.agentCapabilities;
    const rawCapabilities = asRecord(advertised?.raw);
    this.supportsAntigravitySystemPromptAppend =
      this.dialect.supportsSystemPromptAppend?.(rawCapabilities) === true;
    const sessionCapabilities = asRecord(rawCapabilities?.sessionCapabilities ?? rawCapabilities?.session_capabilities);
    this.antigravitySessionListSupported =
      Boolean(asRecord(sessionCapabilities?.list)) || advertised?.session?.list === true;
    this.archiveRestoreSupported = advertised?.loadSession === true;
    this.jobMonitorCatalogRefreshSupported = advertised?.loadSession === true
      && advertised.session?.close === true && advertised.mcp?.http === true;
    const runtimeCapabilities = this.captureRuntimeCapabilities({
      source: "initialize",
      result,
    });
    this.notifyRuntimeCapabilities(result, {
      runtimeCapabilities,
    });
  }

  private async requestInitializeWithFallback(
    options: AcpInitializeClientOptions,
  ): Promise<unknown> {
    const requestedVersion = options.protocolVersion ?? ACP_PROTOCOL_VERSION_V2;
    try {
      return await this.options.transport.request(
        "initialize",
        buildAcpInitializeParams({ ...options, protocolVersion: requestedVersion }),
      );
    } catch (error) {
      if (requestedVersion !== ACP_PROTOCOL_VERSION_V2 || !shouldFallbackToV1Initialize(error)) {
        throw error;
      }
      acpClientLog.info("ACP agent rejected v2 initialize; retrying with protocolVersion 1", {
        backendId: this.options.backendId,
        error: error instanceof Error ? error.message : String(error),
      });
      return await this.options.transport.request(
        "initialize",
        buildAcpInitializeParams({ ...options, protocolVersion: ACP_PROTOCOL_VERSION_V1 }),
      );
    }
  }

  hasActiveTurns(): boolean {
    return this.activeTurns.size > 0;
  }

  hasActiveOperations(): boolean {
    return this.activeOperations > 0;
  }

  ownsSession(sessionId: string): boolean {
    return this.agentSessionIdsByAppSessionId.has(sessionId);
  }

  /**
   * Whether the agent holds a session open or a request is in flight. Idle
   * closed sessions keep their routing here but hold nothing in the agent.
   */
  hasOpenSessions(): boolean {
    return this.loadedSessionCwds.size > 0
      || this.loadingSessions.size > 0
      || this.activeTurns.size > 0
      || this.activeOperations > 0
      || this.pendingPermissionRequests.size > 0;
  }

  hasRetainableSessions(): boolean {
    return this.retainableSessionIds.size > 0;
  }

  supportsSessionLoad(): boolean {
    // Antigravity 1.5.19+ owns its history. Try the wire method even if
    // its capability advertisement disagrees with the known replay contract.
    return this.antigravityReplayStorageSupported || acpRuntimeSupportsSessionLoad(this.runtimeCapabilities);
  }

  supportsSessionResume(): boolean {
    return acpRuntimeSupportsSessionResume(this.runtimeCapabilities);
  }

  supportsSessionFork(): boolean {
    return acpRuntimeSupportsSessionFork(this.runtimeCapabilities);
  }

  supportsSessionDelete(): boolean {
    return acpRuntimeSupportsSessionDelete(this.runtimeCapabilities);
  }

  supportsAdditionalDirectories(): boolean {
    return acpRuntimeSupportsAdditionalDirectories(this.runtimeCapabilities);
  }

  supportsLogout(): boolean {
    return acpRuntimeSupportsLogout(this.runtimeCapabilities);
  }

  supportsProviders(): boolean {
    return this.protocolGeneration === ACP_PROTOCOL_VERSION_V2
      && acpRuntimeSupportsProviders(this.runtimeCapabilities);
  }

  supportsArchivedSessionRestore(options?: { attemptingRestore: true }): boolean {
    return this.archiveRestoreSupported
      || (options?.attemptingRestore === true && this.antigravityReplayStorageSupported);
  }

  /** Authenticate with the agent using an advertised auth method id. */
  async authenticate(
    methodId: string,
    meta?: Record<string, unknown>,
  ): Promise<unknown> {
    const trimmed = methodId.trim();
    if (!trimmed) {
      throw new Error("ACP authentication requires a non-empty methodId");
    }
    const method = this.protocolGeneration === ACP_PROTOCOL_VERSION_V2
      ? "auth/login"
      : "authenticate";
    return await this.options.transport.request(method, {
      methodId: trimmed,
      ...(meta ? { _meta: meta } : {}),
    });
  }

  /** Sign out of the agent when `auth.logout` is advertised. */
  async logout(): Promise<unknown> {
    if (!this.supportsLogout()) {
      throw new Error("ACP agent does not advertise auth.logout");
    }
    const method = this.protocolGeneration === ACP_PROTOCOL_VERSION_V2
      ? "auth/logout"
      : "logout";
    return await this.options.transport.request(method, {});
  }

  /**
   * Resume an existing ACP session without full transcript replay when the
   * agent advertises `sessionCapabilities.resume`, falling back to
   * `session/load` when resume is unsupported. A session with conversation
   * history that neither memory nor local history holds loads with replay
   * instead, since a resume would leave its transcript empty.
   */
  async resumeSession(
    metadata: AcpSessionMetadata,
    options: Omit<AcpSessionLoadOptions, "preferResume"> = {},
  ): Promise<unknown> {
    return await this.withOperation(async () => {
      return await this.ensureSessionOperation(
        metadata,
        {
          ...options,
          preferResume: true,
        },
        { forceLoad: true },
      );
    }, metadata.sessionId);
  }

  /**
   * Fork an existing ACP session at its tip (`session/fork`), enforcing that
   * the agent returns a fresh, non-colliding session ID.
   */
  async forkSession(params: {
    sessionId: string;
    cwd?: string;
    additionalDirectories?: string[];
    title?: string;
    executionMode?: ThreadExecutionMode;
  }): Promise<AcpSessionMetadata> {
    return await this.withOperation(async () => {
      if (!this.supportsSessionFork()) {
        throw new Error("ACP agent does not advertise session/fork");
      }
      const sourceMetadata = this.options.store.getSession(
        this.options.backendId,
        params.sessionId,
      );
      const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
      const cwd = params.cwd ?? sourceMetadata?.cwd ?? process.cwd();
      const additionalDirectories =
        params.additionalDirectories
        ?? this.sessionAdditionalDirectories.get(params.sessionId)
        ?? sourceMetadata?.additionalDirectories;
      this.assertWorkspaceAllowed([cwd, ...(additionalDirectories ?? [])]);
      const mcpRegistration = await this.buildMcpServers({
        cwd,
      });
      using pending = new PendingMcpRegistration(mcpRegistration);
      const mcpServerWireConfigs = toAcpMcpServerWireConfigs(mcpRegistration.servers);
      const wireAdditionalDirectories = await this.wireAdditionalDirectories(
        cwd,
        additionalDirectories,
      );
      const result = await this.options.transport.request("session/fork", {
        sessionId: protocolSessionId,
        cwd,
        mcpServers: mcpServerWireConfigs,
        ...(wireAdditionalDirectories
          ? { additionalDirectories: wireAdditionalDirectories }
          : {}),
      });
      const record = asRecord(result);
      const forkedProtocolId =
        typeof record?.sessionId === "string"
          ? record.sessionId
          : typeof record?.session_id === "string"
            ? record.session_id
            : undefined;
      if (!forkedProtocolId) {
        throw new Error("ACP session/fork did not return a session id");
      }
      if (
        forkedProtocolId === protocolSessionId
        || this.appSessionIdsByAgentSessionId.has(forkedProtocolId)
      ) {
        throw new Error("ACP session/fork returned an already-active session id");
      }
      const now = this.now();
      const runtimeState = this.runtimeStateFromResponse(result, now);
      const metadata: AcpSessionMetadata = {
        backendId: this.options.backendId,
        sessionId: forkedProtocolId,
        title: params.title ?? sourceMetadata?.title ?? "Untitled thread",
        titleSource: params.title ? "explicit" : sourceMetadata?.titleSource ?? "fallback",
        cwd,
        ...(additionalDirectories?.length
          ? { additionalDirectories: [...additionalDirectories] }
          : {}),
        createdAt: now,
        updatedAt: now,
        executionMode: params.executionMode ?? sourceMetadata?.executionMode ?? "default",
        ...(runtimeState ? { acpRuntime: runtimeState } : {}),
        status: "idle",
      };
      this.options.store.upsertSession(metadata);
      this.rememberSessionIds(metadata);
      if (additionalDirectories?.length) {
        this.sessionAdditionalDirectories.set(metadata.sessionId, [...additionalDirectories]);
      }
      this.loadedSessionCwds.set(forkedProtocolId, cwd);
      this.touchSession(metadata.sessionId);
      this.rememberSessionMcpServers(metadata.sessionId, mcpRegistration, mcpServerWireConfigs);
      pending.registration = undefined;
      this.rememberSessionConfigOptions(forkedProtocolId, result);
      this.rememberSessionModeMenu(forkedProtocolId, result);
      await Promise.resolve(mcpRegistration.bindThread?.(metadata.sessionId));
      return metadata;
    }, params.sessionId);
  }

  /**
   * Delete a session on the ACP agent using standard `session/delete` (or
   * Grok's `_x.ai/session/delete` when standard delete is not advertised).
   */
  async deleteSession(sessionId: string): Promise<boolean> {
    return await this.withOperation(async () => {
      const protocolSessionId = this.protocolSessionIdFor(sessionId);
      const metadata = this.options.store.getSession(this.options.backendId, sessionId);
      let deleted = false;
      if (this.supportsSessionDelete()) {
        await this.options.transport.request(
          "session/delete",
          { sessionId: protocolSessionId },
          ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS,
        );
        deleted = true;
      } else if (this.options.backendId === "acp:grok") {
        await this.options.transport.request(
          GROK_SESSION_DELETE_METHOD,
          {
            sessionId: protocolSessionId,
            ...(metadata?.cwd ? { cwd: metadata.cwd } : {}),
          },
          ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS,
        );
        deleted = true;
      }
      if (!deleted) {
        return false;
      }
      await this.cleanupSessionClientHosts(sessionId);
      this.loadedSessionCwds.delete(protocolSessionId);
      this.sessionLoadReplays.delete(protocolSessionId);
      this.sessionConfigOptions.delete(protocolSessionId);
      this.sessionModeMenus.delete(protocolSessionId);
      this.agentSessionIdsByAppSessionId.delete(sessionId);
      this.appSessionIdsByAgentSessionId.delete(protocolSessionId);
      this.retainableSessionIds.delete(sessionId);
      this.sessionAdditionalDirectories.delete(sessionId);
      this.deleteNormalizer(sessionId);
      this.forgetSessionActivity(sessionId, protocolSessionId, false);
      return true;
    }, sessionId);
  }

  /** Grok vendor RPC: inject a mid-turn interjection (`_x.ai/interject`). */
  async interjectSession(params: {
    sessionId: string;
    text: string;
    interjectionId?: string;
  }): Promise<unknown> {
    if (this.options.backendId !== "acp:grok") {
      throw new Error(`${GROK_INTERJECT_METHOD} is only supported for acp:grok`);
    }
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    return await this.options.transport.request(GROK_INTERJECT_METHOD, {
      sessionId: protocolSessionId,
      text: params.text,
      ...(params.interjectionId ? { interjectionId: params.interjectionId } : {}),
    });
  }

  /** Grok vendor RPC: cancel a running sub-agent (`_x.ai/subagent/cancel`). */
  async cancelSubAgent(params: {
    sessionId: string;
    subagentId: string;
  }): Promise<unknown> {
    if (this.options.backendId !== "acp:grok") {
      throw new Error(`${GROK_SUBAGENT_CANCEL_METHOD} is only supported for acp:grok`);
    }
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    return await this.options.transport.request(GROK_SUBAGENT_CANCEL_METHOD, {
      sessionId: protocolSessionId,
      subagentId: params.subagentId,
    });
  }

  /** Grok vendor RPC: kill a running background task (`_x.ai/task/kill`). */
  async killBackgroundTask(params: {
    sessionId: string;
    taskId: string;
  }): Promise<unknown> {
    if (this.options.backendId !== "acp:grok") {
      throw new Error(`${GROK_TASK_KILL_METHOD} is only supported for acp:grok`);
    }
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    return await this.options.transport.request(GROK_TASK_KILL_METHOD, {
      sessionId: protocolSessionId,
      taskId: params.taskId,
    });
  }

  private receiveGrokMcpServerHealth(params: Record<string, unknown>): void {
    const { sessionId, name, status, reason } = params;
    if (!this.options.onMcpServerHealth || typeof sessionId !== "string" || !sessionId
      || typeof name !== "string" || !name) return;
    let startupStatus: GrokMcpServerHealth["status"];
    switch (status) {
      case "initializing": startupStatus = "starting"; break;
      case "ready": startupStatus = "ready"; break;
      case "needsauth": startupStatus = "failed"; break;
      case "unavailable":
        startupStatus = reason === "disabled" || reason === "config_removed" ? "cancelled" : "failed";
        break;
      default: return;
    }
    // Handshake details can include command lines and provider credentials.
    // Publish the provider's reason code to the existing thread health surface.
    const health: GrokMcpServerHealth = { name, status: startupStatus };
    if (startupStatus === "failed" && typeof reason === "string") health.error = reason;
    const threadId = this.appSessionIdsByAgentSessionId.get(sessionId);
    if (threadId) {
      this.options.onMcpServerHealth(threadId, health);
    } else if (this.grokSessionStarts > 0) {
      const servers = this.grokStartupHealth.get(sessionId) ?? new Map<string, GrokMcpServerHealth>();
      servers.set(name, health);
      this.grokStartupHealth.set(sessionId, servers);
    }
  }

  async listGrokSkills(cwd: string, protocolSessionId?: string): Promise<AppServerSkillSummary[]> {
    const appSessionId = protocolSessionId ? this.appSessionIdFor(protocolSessionId) : undefined;
    return await this.withOperation(async () => {
      const result = await this.options.transport.request("_x.ai/skills/list", {
        cwd,
        ...(protocolSessionId ? { sessionId: protocolSessionId } : {}),
        refresh: true,
      }, GROK_SKILLS_LIST_TIMEOUT_MS);
      return grokListedSkills(result);
    }, appSessionId);
  }

  async refreshGrokSkills(cwd: string, sessionId: string): Promise<boolean> {
    const protocolSessionId = this.protocolSessionIdFor(sessionId);
    const scans = this.grokSkillScans.get(sessionId) ?? { issued: 0, applied: 0, pending: 0 };
    this.grokSkillScans.set(sessionId, scans);
    const sequence = ++scans.issued;
    scans.pending++;
    try {
      const listed = await this.listGrokSkills(cwd, protocolSessionId);
      const session = this.options.store.getSession(this.options.backendId, sessionId);
      if (!session || protocolSessionIdForMetadata(session) !== protocolSessionId || session.cwd !== cwd) return false;
      const skills = session.grokProjectTrustRevoked ? listed.filter((skill) => skill.scope !== "repo") : listed;
      // A newer successful scan or any command advertisement supersedes this reply.
      if (this.grokSkillScans.get(sessionId) !== scans || sequence < scans.applied) return false;
      scans.applied = sequence;
      if (isDeepStrictEqual(session.availableSkills, skills)) return false;
      this.options.store.upsertSession({ ...session, availableSkills: skills });
      return true;
    } catch (error) {
      // Older builds may advertise commands without implementing the list extension.
      if (error instanceof Error && error.message.startsWith("json-rpc error (-32601)")) return false;
      throw error;
    } finally {
      if (--scans.pending === 0 && this.grokSkillScans.get(sessionId) === scans) {
        this.grokSkillScans.delete(sessionId);
      }
    }
  }

  /** ACP v2 RPC: list configurable LLM providers (`providers/list`). */
  async listProviders(): Promise<AcpProviderInfo[]> {
    if (!this.supportsProviders()) {
      throw new Error("ACP agent does not support v2 providers/list");
    }
    const result = await this.options.transport.request("providers/list", {});
    return parseAcpProvidersListResponse(result) ?? [];
  }

  /** ACP v2 RPC: configure an LLM provider (`providers/set`). */
  async setProvider(params: {
    providerId: string;
    apiType: string;
    baseUrl: string;
    headers?: Record<string, string>;
  }): Promise<unknown> {
    if (!this.supportsProviders()) {
      throw new Error("ACP agent does not support v2 providers/set");
    }
    return await this.options.transport.request("providers/set", {
      providerId: params.providerId,
      apiType: params.apiType,
      baseUrl: params.baseUrl,
      ...(params.headers ? { headers: params.headers } : {}),
    });
  }

  /** ACP v2 RPC: disable a configured LLM provider (`providers/disable`). */
  async disableProvider(providerId: string): Promise<unknown> {
    if (!this.supportsProviders()) {
      throw new Error("ACP agent does not support v2 providers/disable");
    }
    return await this.options.transport.request("providers/disable", {
      providerId,
    });
  }

  /** Release just this session; never cancel another session on the process. */
  async closeSessionForArchive(sessionId: string): Promise<boolean> {
    this.options.assertSessionOwner?.(sessionId);
    if (this.hasActiveSessionWork(sessionId)) {
      throw new Error("An ACP operation is still active; the checkout was kept.");
    }
    return await this.closeOwnedSession(sessionId);
  }

  async closeSessionForTransfer(sessionId: string): Promise<void> {
    const label = this.options.backendId === "acp:grok"
      ? "Grok"
      : this.options.backendId === "acp:opencode"
        ? "OpenCode"
        : "Antigravity";
    if (this.sessionTransferBusy(sessionId)) {
      const waiter = this.transferWaiters.get(sessionId) ?? Promise.withResolvers<void>();
      this.transferWaiters.set(sessionId, waiter);
      throw new AcpSessionTransferBusyError(waiter.promise, label);
    }
    const allowLocalDetachWithoutClose = this.options.backendId === "acp:opencode";
    if (!await this.closeOwnedSession(sessionId, true, undefined, allowLocalDetachWithoutClose)) {
      throw new Error(`This ${label} runtime cannot close the session for transfer.`);
    }
    this.deleteNormalizer(sessionId);
  }

  hasActiveSessionWork(sessionId: string): boolean {
    return (
      this.activeTurns.has(sessionId)
      || this.hasActiveSessionOperations(sessionId)
      || this.hasNativeBackgroundWork(sessionId)
      || Boolean(this.idleClosedSessions.get(sessionId)?.reopening)
      || this.sessionLoadsInFlight.has(sessionId)
      || this.pendingPermissionRequests.has(sessionId)
    );
  }

  private hasActiveSessionOperations(sessionId: string): boolean {
    return (this.activeSessionOperations.get(sessionId) ?? 0) > 0;
  }

  private sessionTransferBusy(sessionId: string): boolean {
    return this.hasActiveSessionWork(sessionId);
  }

  private resolveReadyTransfer(sessionId: string): void {
    const waiter = this.transferWaiters.get(sessionId);
    if (!waiter || this.sessionTransferBusy(sessionId)) return;
    this.transferWaiters.delete(sessionId);
    waiter.resolve();
  }

  private releaseAllTransferWaiters(): void {
    for (const waiter of this.transferWaiters.values()) waiter.resolve();
    this.transferWaiters.clear();
  }

  async closeCommandDiscoverySession(sessionId: string): Promise<void> {
    this.options.assertSessionOwner?.(sessionId);
    this.pendingCommandDiscoveryCloses.delete(sessionId);
    try {
      if (await this.closeOwnedSession(sessionId, false, ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS)) {
        this.deleteNormalizer(sessionId);
        this.sessionCloseGenerations.delete(sessionId);
      }
    } catch (error) {
      if (this.options.antigravityWorkspaceCwd && !this.disposed && this.ownsSession(sessionId)) {
        this.pendingCommandDiscoveryCloses.add(sessionId);
      }
      throw error;
    }
  }

  private async closeOwnedSession(
    sessionId: string,
    retainMcpGrants = false,
    timeoutMs?: number,
    allowLocalDetachWithoutClose = false,
  ): Promise<boolean> {
    const protocolSessionId = this.agentSessionIdsByAppSessionId.get(sessionId);
    if (!protocolSessionId) return true;
    const canCloseRemotely = this.supportsSessionClose();
    if (!canCloseRemotely && !allowLocalDetachWithoutClose) return false;
    return await this.withOperation(async () => {
      const idleClosed = this.idleClosedSessions.get(sessionId);
      await idleClosed?.closed;
      await idleClosed?.reopening?.catch(() => undefined);
      // An idle close already released it, unless a request reloaded it.
      if (canCloseRemotely && (!idleClosed || idleClosed.workerOpen || this.idleClosedSessions.get(sessionId) !== idleClosed)) {
        await this.options.transport.request("session/close", { sessionId: protocolSessionId }, timeoutMs);
      }
      await this.cleanupSessionClientHosts(sessionId);
      this.loadedSessionCwds.delete(protocolSessionId);
      this.sessionLoadReplays.delete(protocolSessionId);
      this.sessionConfigOptions.delete(protocolSessionId);
      this.sessionModeMenus.delete(protocolSessionId);
      this.agentSessionIdsByAppSessionId.delete(sessionId);
      this.appSessionIdsByAgentSessionId.delete(protocolSessionId);
      this.retainableSessionIds.delete(sessionId);
      this.sessionAdditionalDirectories.delete(sessionId);
      this.sessionNotificationQueues.delete(sessionId);
      this.forgetSessionActivity(sessionId, protocolSessionId, retainMcpGrants);
      return true;
    }, sessionId);
  }

  supportsSessionClose(): boolean {
    return this.runtimeCapabilities?.agentCapabilities?.session?.close === true;
  }

  supportsJobMonitorControl(sessionId: string): boolean {
    return this.jobMonitorCatalogRefreshSupported && this.jobMonitorCatalogs.has(sessionId);
  }

  /**
   * Close sessions nothing has used for `idleMs`, so the agent stops their
   * MCP servers. An ACP agent keeps every session it created or loaded open
   * until session/close; before this, one Grok process held 39 PwrAgent MCP
   * bridges after a day.
   *
   * Only an agent that advertises both session/close and session/load
   * qualifies, since the next request must reload the session. A session
   * stays open while it runs a turn or a control prompt, loads, waits on a
   * permission request, or `isSessionBusy` (the owner's view: queued input,
   * reserved turns) says so. Sweeps skip workers with an in-flight operation.
   * Targeted closes wait for those operations and run one at a time per
   * worker, with a fresh admission check before each close. The session
   * keeps its routing and transcript; its next request runs session/load first.
   */
  async closeIdleSessions(params: AcpIdleSessionCloseOptions): Promise<string[]> {
    if (!this.supportsSessionClose() || !this.supportsSessionLoad()) return [];
    if (params.sessionId === undefined) return await this.closeIdleSessionsPass(params);

    const close = this.targetedCloseTail.then(async () => {
      while (!this.disposed && !this.disconnected) {
        if (this.hasActiveOperations()) {
          this.idleOperationWaiter ??= Promise.withResolvers<void>();
          await this.idleOperationWaiter.promise;
          continue;
        }
        if (params.isStillSettled && !await params.isStillSettled()) return [];
        // A provider operation may have started while the owner checked
        // the overlay. Wait for it to finish before checking again.
        if (!this.hasActiveOperations()) return await this.closeIdleSessionsPass(params);
      }
      return [];
    });
    this.targetedCloseTail = close.then(() => {}, () => {});
    return await close;
  }

  private async closeIdleSessionsPass(params: AcpIdleSessionCloseOptions): Promise<string[]> {
    if (this.disposed || this.disconnected || this.hasActiveOperations()) return [];
    // Only the targeted path above has rechecked Settle. Releasing that
    // worker stops its native timers, but must still respect other work.
    const releaseTimers = params.sessionId !== undefined && params.isStillSettled !== undefined;
    const isIdle = (sessionId: string): boolean =>
      this.sessionIsIdle(sessionId, params.idleMs, releaseTimers)
      && params.isSessionBusy?.(sessionId) !== true;
    const limit = params.limit ?? ACP_IDLE_SESSION_CLOSE_LIMIT;
    const candidates: string[] = [];
    let commandProbe: string | undefined;
    if (params.sessionId !== undefined) {
      if (limit > 0 && isIdle(params.sessionId)) candidates.push(params.sessionId);
    } else if (limit > 0) {
      const scan = this.idleSessionScan ??= this.loadedSessionCwds.keys();
      while (candidates.length < limit) {
        const next = scan.next();
        if (next.done) {
          this.idleSessionScan = undefined;
          break;
        }
        const sessionId = this.appSessionIdFor(next.value);
        if (isIdle(sessionId)) candidates.push(sessionId);
      }
      // Retry one failed probe per sweep. It never needs to be reloaded and
      // does not consume a slot in the ordinary idle-session close budget.
      commandProbe = this.pendingCommandDiscoveryCloses.values().next().value;
    }
    if (candidates.length === 0 && commandProbe === undefined) return [];
    const closed = await this.withOperation(async () => {
      const released: string[] = [];
      for (const sessionId of candidates) {
        // A request may have touched it while an earlier close ran.
        if (!isIdle(sessionId)) continue;
        if (await this.closeIdleSession(sessionId)) released.push(sessionId);
      }
      if (commandProbe !== undefined) {
        await this.closeCommandDiscoverySession(commandProbe).catch((error: unknown) => {
          acpClientLog.warn("ACP command discovery session close failed during idle sweep", {
            backendId: this.options.backendId,
            sessionId: commandProbe,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      return released;
    });
    if (closed.length > 0) {
      acpClientLog.info("closed idle ACP sessions", {
        backendId: this.options.backendId,
        count: closed.length,
        stillOpen: this.loadedSessionCwds.size,
      });
    }
    return closed;
  }

  private sessionIsIdle(sessionId: string, idleMs: number, releaseTimers: boolean): boolean {
    const protocolSessionId = this.agentSessionIdsByAppSessionId.get(sessionId) ?? sessionId;
    const idleClosed = this.idleClosedSessions.get(sessionId);
    if (
      !this.loadedSessionCwds.has(protocolSessionId)
      || (idleClosed && !idleClosed.workerOpen)
      || this.sessionsWithoutFaithfulReload.has(sessionId)
      || this.pendingManagedReviewSessions.has(sessionId)
      || this.activeTurns.has(sessionId)
      || this.hasActiveSessionOperations(sessionId)
      || this.pendingPermissionRequests.has(sessionId)
      || this.loadingSessions.has(protocolSessionId)
      || this.suppressedControlPromptSessions.has(protocolSessionId)
      || this.hasNativeBackgroundWork(sessionId, releaseTimers)
    ) {
      return false;
    }
    const lastActiveAt = this.sessionLastActivityAt.get(sessionId);
    const now = this.now();
    if (lastActiveAt === undefined) {
      // Loaded before tracking saw it; start its clock now.
      this.sessionLastActivityAt.set(sessionId, now);
      return false;
    }
    if (now < lastActiveAt) {
      // Re-anchor across backward wall-clock jumps so idle reclamation never stalls.
      this.sessionLastActivityAt.set(sessionId, now);
      return false;
    }
    return now - lastActiveAt >= idleMs;
  }

  private async closeIdleSession(sessionId: string): Promise<boolean> {
    const protocolSessionId = this.protocolSessionIdFor(sessionId);
    const cwd = this.loadedSessionCwds.get(protocolSessionId);
    const previouslyUnconfirmed = this.idleClosedSessions.get(sessionId);
    // Mark it closed before the request, so a request that starts meanwhile
    // waits for the close and then reloads the session.
    let settle!: () => void;
    const idleClosed: AcpIdleClosedSession = {
      closed: new Promise<void>((resolve) => {
        settle = resolve;
      }),
    };
    this.loadedSessionCwds.delete(protocolSessionId);
    this.idleClosedSessions.set(sessionId, idleClosed);
    try {
      await this.options.transport.request(
        "session/close",
        { sessionId: protocolSessionId },
        ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS,
      );
      const servers = this.sessionMcpServers.get(sessionId);
      if (servers?.release) {
        const release = servers.release;
        servers.release = undefined;
        release();
      }
      this.sessionLastActivityAt.delete(sessionId);
      idleClosed.closeConfirmed = true;
      // A final frame can race the close request. Only a successful close
      // releases timers and commands, since the worker survives a refused close.
      this.clearAntigravityWork(sessionId);
      return true;
    } catch (error) {
      // The agent may still hold the session; keep treating it as loaded.
      if (this.idleClosedSessions.get(sessionId) === idleClosed) {
        if (previouslyUnconfirmed) this.idleClosedSessions.set(sessionId, previouslyUnconfirmed);
        else this.idleClosedSessions.delete(sessionId);
        this.loadedSessionCwds.set(protocolSessionId, cwd);
        this.touchSession(sessionId);
      }
      acpClientLog.warn("idle ACP session close failed", {
        backendId: this.options.backendId,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      settle();
    }
  }

  /**
   * Reload a session `closeIdleSessions` released, before a request uses it.
   * The in-memory transcript is still current, so the replay session/load
   * sends is dropped unless the caller asks for it.
   */
  private async reopenIdleClosedSession(
    sessionId: string,
    options: AcpSessionLoadOptions & { metadata?: AcpSessionMetadata } = {},
  ): Promise<void> {
    const idleClosed = this.idleClosedSessions.get(sessionId);
    if (!idleClosed) return;
    if (
      idleClosed.reopening
      && (
        options.antigravityModeSelection !== undefined
        || (options.suppressTranscriptReplay === false && idleClosed.reopeningSuppressed)
      )
    ) {
      // Wait for an ordinary or suppressed reload to settle before applying a
      // mode override or an unsuppressed transcript replay.
      await idleClosed.reopening.catch(() => undefined);
      if (this.idleClosedSessions.has(sessionId)) {
        await this.reopenIdleClosedSession(sessionId, options);
        return;
      }
      if (options.suppressTranscriptReplay === false) {
        const metadata =
          options.metadata
          ?? this.options.store.getSession(this.options.backendId, sessionId);
        if (!metadata) {
          throw new Error(`ACP session not found: ${sessionId}`);
        }
        await this.loadSessionFromAgent(metadata, options);
      }
      return;
    }
    if (!idleClosed.reopening) {
      const suppressTranscriptReplay = options.suppressTranscriptReplay ?? true;
      const reopening = (async () => {
        await idleClosed.closed;
        if (this.disposed) return;
        // The close failed, or the session was archived meanwhile.
        if (this.idleClosedSessions.get(sessionId) !== idleClosed) {
          if (options.antigravityModeSelection !== undefined) {
            await this.reopenIdleClosedSession(sessionId, options);
          }
          return;
        }
        const metadata =
          options.metadata
          ?? this.options.store.getSession(this.options.backendId, sessionId);
        if (!metadata) {
          throw new Error(`ACP session not found: ${sessionId}`);
        }
        await this.loadSessionFromAgent(metadata, {
          antigravityModeSelection: options.antigravityModeSelection,
          antigravityModeExplicit: options.antigravityModeExplicit,
          suppressTranscriptReplay,
          ...(options.preferResume ? { preferResume: true } : {}),
          ...(options.additionalDirectories
            ? { additionalDirectories: options.additionalDirectories }
            : {}),
        });
        if (this.disposed) return;
        if (this.idleClosedSessions.get(sessionId) === idleClosed) {
          this.idleClosedSessions.delete(sessionId);
          this.touchSession(sessionId);
        }
      })();
      idleClosed.reopening = reopening;
      idleClosed.reopeningSuppressed = suppressTranscriptReplay;
      // Clear the in-flight marker on completion or failure so retries and
      // transfer waiters never observe a settled reopen as active work.
      void reopening.then(
        () => {
          if (idleClosed.reopening === reopening) {
            idleClosed.reopening = undefined;
            idleClosed.reopeningSuppressed = undefined;
          }
          this.resolveReadyTransfer(sessionId);
        },
        () => {
          if (idleClosed.reopening === reopening) {
            idleClosed.reopening = undefined;
            idleClosed.reopeningSuppressed = undefined;
          }
          this.resolveReadyTransfer(sessionId);
        },
      );
    }
    await idleClosed.reopening;
  }

  /**
   * Record a request about to use this session. Returns the reload to await
   * first when the session was idle-closed, and nothing otherwise, so a
   * request for an open session still goes out synchronously.
   */
  private reloadBeforeRequest(sessionId: string): Promise<void> | undefined {
    this.options.assertSessionOwner?.(sessionId);
    this.touchSession(sessionId);
    return this.idleClosedSessions.has(sessionId)
      ? this.reopenIdleClosedSession(sessionId)
      : undefined;
  }

  private touchSession(sessionId: string): void {
    this.sessionLastActivityAt.set(sessionId, this.now());
  }

  private forgetSessionActivity(sessionId: string, protocolId: string, retainMcpGrants: boolean): void {
    this.grokProjectTrust.delete(protocolId);
    this.grokSkillScans.delete(sessionId);
    this.cancelGrokTrustRequests(protocolId);
    this.grokTrustReloads.delete(protocolId);
    this.sessionCloseGenerations.set(sessionId, (this.sessionCloseGenerations.get(sessionId) ?? 0) + 1);
    this.sessionLastActivityAt.delete(sessionId);
    this.sessionContextFill.delete(sessionId);
    this.idleClosedSessions.delete(sessionId);
    this.pendingPermissionRequests.delete(sessionId);
    this.promptPermissionScopes.delete(sessionId);
    this.sessionsWithoutFaithfulReload.delete(sessionId);
    this.pendingCommandDiscoveryCloses.delete(sessionId);
    this.retireManagedReviewSession(sessionId);
    this.managedReviewLedgerSessions.delete(sessionId);
    this.managedReviewLedgerToolCalls.delete(sessionId);
    this.sessionAgentToolCatalogKeys.delete(sessionId);
    const previousMcpServers = this.sessionMcpServers.get(sessionId);
    previousMcpServers?.release?.();
    if (retainMcpGrants && previousMcpServers && this.sessionMcpToolGrants.has(sessionId)) {
      // Keep the names for reload validation, without the closed worker's
      // live tool registration.
      this.sessionMcpServers.set(sessionId, { agentNames: previousMcpServers.agentNames });
    } else {
      this.sessionMcpServers.delete(sessionId);
      this.sessionMcpToolGrants.delete(sessionId);
    }
    this.jobMonitorCatalogs.delete(sessionId);
    if (this.grokPrompts.get(sessionId)?.awaited.size) this.options.onGrokWakePending?.(sessionId, false);
    this.grokPrompts.delete(sessionId);
    this.grokBackgroundSessions.delete(sessionId);
    this.clearAntigravityWork(sessionId);
  }

  private clearAntigravityWork(sessionId: string): void {
    this.antigravityBackgroundCommands.delete(sessionId);
    this.schedules.get(sessionId)?.cancel();
    this.schedules.delete(sessionId);
  }

  sessionSupportsManagedReviewLedger(sessionId: string): boolean {
    return this.managedReviewLedgerSessions.has(sessionId);
  }

  /** Managed review children need their original catalog only for one turn. */
  retireManagedReviewSession(sessionId: string): void {
    this.pendingManagedReviewSessions.delete(sessionId);
  }

  supportsTurnSteering(): boolean {
    if (this.options.backendId === "acp:antigravity") {
      const runtimeVersion = this.runtimeCapabilities?.agentInfo?.version;
      if (runtimeVersion !== undefined) {
        return isAntigravitySteerableVersion(runtimeVersion);
      }
      return this.options.supportsTurnSteering === true;
    }
    return (this.options.backendId === "acp:grok" || this.options.backendId === "acp:opencode")
      && this.options.supportsTurnSteering === true;
  }

  // Count the whole public operation, including setup before the transport
  // request and state updates after it, so launch replacement cannot dispose
  // this client at either edge of an in-flight RPC. Session-scoped operations
  // also track their own session id so unrelated peer work never blocks a
  // transfer or archive close.
  private async withOperation<T>(operation: () => Promise<T>, sessionId?: string): Promise<T> {
    this.activeOperations += 1;
    if (sessionId) {
      this.activeSessionOperations.set(
        sessionId,
        (this.activeSessionOperations.get(sessionId) ?? 0) + 1,
      );
    }
    try {
      return await operation();
    } finally {
      if (sessionId) {
        const remaining = (this.activeSessionOperations.get(sessionId) ?? 1) - 1;
        if (remaining <= 0) {
          this.activeSessionOperations.delete(sessionId);
        } else {
          this.activeSessionOperations.set(sessionId, remaining);
        }
      }
      this.activeOperations -= 1;
      if (this.activeOperations === 0) this.wakeIdleOperationWaiter();
      if (sessionId) this.resolveReadyTransfer(sessionId);
    }
  }

  private wakeIdleOperationWaiter(): void {
    const waiter = this.idleOperationWaiter;
    this.idleOperationWaiter = undefined;
    waiter?.resolve();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.failGrokWakes("Grok closed during a native turn");
    this.cancelGrokTrustRequests();
    this.grokTrustReloads.clear();
    this.grokProjectTrust.clear();
    for (const servers of this.sessionMcpServers.values()) servers.release?.();
    this.wakeIdleOperationWaiter();
    this.options.rolloutStore?.flushAll?.();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeRequest?.();
    this.unsubscribeRequest = undefined;
    this.unsubscribeDisconnect?.();
    this.unsubscribeDisconnect = undefined;
    this.grokStartupAdvertisements.clear();
    this.grokSkillScans.clear();
    this.agentSessionIdsByAppSessionId.clear();
    this.appSessionIdsByAgentSessionId.clear();
    this.retainableSessionIds.clear();
    this.loadedSessionCwds.clear();
    this.loadingSessions.clear();
    this.antigravityPrimaryCwds.clear();
    this.sessionConfigOptions.clear();
    this.sessionModeMenus.clear();
    this.sessionLastActivityAt.clear();
    this.sessionContextFill.clear();
    this.pendingPermissionRequests.clear();
    this.idleClosedSessions.clear();
    this.idleSessionScan = undefined;
    this.sessionsWithoutFaithfulReload.clear();
    this.pendingCommandDiscoveryCloses.clear();
    this.pendingManagedReviewSessions.clear();
    this.managedReviewLedgerSessions.clear();
    this.managedReviewLedgerToolCalls.clear();
    this.jobMonitorCatalogs.clear();
    this.sessionFsHandlers.clear();
    this.sessionFsWriteGrants.clear();
    this.sessionTerminalGrants.clear();
    this.sessionAdditionalDirectories.clear();
    this.openUrlElicitations.clear();
    for (const activeTurn of this.activeTurns.values()) {
      activeTurn.executor?.pause();
      if (activeTurn.terminalResponseGraceTimer) {
        clearTimeout(activeTurn.terminalResponseGraceTimer);
        activeTurn.terminalResponseGraceTimer = undefined;
      }
      if (activeTurn.pendingSteerHandoff) {
        const handoff = activeTurn.pendingSteerHandoff;
        activeTurn.pendingSteerHandoff = undefined;
        handoff.reject(new Error("ACP client disposed before steering was accepted"));
      }
      activeTurn.cancelBeforePrompt?.();
    }
    for (const scope of this.promptPermissionScopes.values()) scope.abort();
    this.promptPermissionScopes.clear();
    this.activeTurns.clear();
    this.rejectPendingV2PromptWaiters(new Error("ACP client disposed before prompt settled"));
    this.embeddedTerminalToolCalls.clear();
    this.embeddedToolCallBindings.clear();
    await this.clientTerminals.disposeAll().catch(() => undefined);
    await this.mcpBridge?.disposeAll().catch(() => undefined);
    this.grokPrompts.clear();
    this.grokBackgroundSessions.clear();
    this.clearSchedules();
    this.antigravityBackgroundCommands.clear();
    this.sessionAgentToolCatalogKeys.clear();
    this.sessionMcpServers.clear();
    this.sessionMcpToolGrants.clear();
    this.sessionNotificationQueues.clear();
    this.releaseAllTransferWaiters();
    await this.options.transport.close?.();
  }

  async readProviderStatus(): Promise<AcpProviderStatus | undefined> {
    return await this.withOperation(
      async () => await this.readProviderStatusOperation(),
    );
  }

  private async readProviderStatusOperation(): Promise<
    AcpProviderStatus | undefined
  > {
    if (this.options.backendId !== "acp:grok") {
      return undefined;
    }
    // ACP serializes extension methods with a leading underscore on the wire.
    // Grok's internal ExtRequest names this `x.ai/billing`, but stdio clients
    // must send `_x.ai/billing`.
    const result = await this.options.transport.request(
      "_x.ai/billing",
      {},
      ACP_PROVIDER_STATUS_REQUEST_TIMEOUT_MS,
    );
    return normalizeGrokBillingStatus(result);
  }

  async listRewindPoints(sessionId: string): Promise<AcpThreadRewindPoint[]> {
    return await this.withOperation(async () => {
      const reload = this.reloadBeforeRequest(sessionId);
      if (reload) await reload;
      const protocolSessionId = this.protocolSessionIdFor(sessionId);
      const result = asRecord(await this.options.transport.request(
        "_x.ai/rewind/points",
        { sessionId: protocolSessionId },
        ACP_REWIND_REQUEST_TIMEOUT_MS,
      ));
      const points = Array.isArray(result?.rewind_points)
        ? result.rewind_points
        : Array.isArray(result?.rewindPoints)
          ? result.rewindPoints
          : [];
      return points.flatMap((value) => {
        const point = asRecord(value);
        const promptIndex = readFiniteNumber(point, "prompt_index")
          ?? readFiniteNumber(point, "promptIndex");
        if (promptIndex === undefined || !Number.isInteger(promptIndex)) {
          return [];
        }
        const createdAtValue = point?.created_at ?? point?.createdAt;
        const createdAt = normalizeRewindTimestamp(createdAtValue);
        return [{
          promptIndex,
          ...(createdAt !== undefined ? { createdAt } : {}),
          fileSnapshotCount:
            readFiniteNumber(point, "num_file_snapshots")
            ?? readFiniteNumber(point, "fileSnapshotCount")
            ?? 0,
          hasFileChanges:
            readBooleanValue(point, "has_file_changes")
            ?? readBooleanValue(point, "hasFileChanges")
            ?? false,
          promptPreview:
            readStringValue(point, "prompt_preview")
            ?? readStringValue(point, "promptPreview")
            ?? `Prompt ${promptIndex + 1}`,
        }];
      });
    }, sessionId);
  }

  async rewindSession(params: {
    sessionId: string;
    targetPromptIndex: number;
  }): Promise<{ promptText?: string; updatedAt: number }> {
    return await this.withOperation(async () => {
      const reload = this.reloadBeforeRequest(params.sessionId);
      if (reload) await reload;
      const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
      const result = asRecord(await this.options.transport.request(
        "_x.ai/rewind/execute",
        {
          sessionId: protocolSessionId,
          targetPromptIndex: params.targetPromptIndex,
          force: true,
          mode: "conversation_only",
        },
        ACP_REWIND_REQUEST_TIMEOUT_MS,
      ));
      if (readBooleanValue(result, "success") !== true) {
        throw new Error(
          readStringValue(result, "error") ?? "Grok could not rewind this conversation",
        );
      }
      this.normalizerFor(params.sessionId).rewindToPromptIndex(
        params.targetPromptIndex,
        { missingTarget: "clear" },
      );
      const receivedAt = this.now();
      this.appendHistoryUpdate(params.sessionId, receivedAt, {
        kind: "pwragent_rewind_marker",
        targetPromptIndex: params.targetPromptIndex,
      });
      this.updateSessionStatus(params.sessionId, "idle", receivedAt);
      return {
        updatedAt: receivedAt,
        promptText:
          readStringValue(result, "prompt_text")
          ?? readStringValue(result, "promptText"),
      };
    }, params.sessionId);
  }

  async steerSession(params: {
    sessionId: string;
    expectedTurnId?: string;
    rejectIfCompacting?: boolean;
    text: string;
    prompt?: string;
    parts?: AppServerThreadMessagePart[];
    content: AcpPromptContentBlock[];
    interjectionId: string;
  }): Promise<{ delivery: "currentTurn" | "nextTurn" }> {
    if (!this.supportsTurnSteering()) {
      throw new Error(
        this.options.backendId === "acp:antigravity"
          ? "Installed Antigravity CLI does not support turn steering over ACP"
          : this.options.backendId === "acp:opencode"
            ? "Installed OpenCode CLI does not support turn steering over ACP"
            : "Installed Grok Build does not support turn steering over ACP",
      );
    }
    if (this.options.backendId === "acp:antigravity") {
      return await this.withOperation(
        async () => await this.steerAntigravitySession(params),
        params.sessionId,
      );
    }
    if (this.options.backendId === "acp:opencode") {
      return await this.withOperation(
        async () => await this.steerOpenCodeSession(params),
        params.sessionId,
      );
    }
    let wakeTarget: AcpActiveTurn | undefined;
    return await this.withOperation(async () => {
      const reload = this.reloadBeforeRequest(params.sessionId);
      if (reload) await reload;
      const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
      const imageBlocks = params.content.filter(
        (block): block is Extract<AcpPromptContentBlock, { type: "image" }> =>
          block.type === "image",
      );
      const target = this.activeTurns.get(params.sessionId);
      if (target?.grokTerminalDeferred || (params.expectedTurnId && params.expectedTurnId !== target?.turnId)) {
        throw new GrokTurnTargetChanged("steering was accepted", target?.grokTerminalDeferred ? undefined : target?.turnId);
      }
      if (params.rejectIfCompacting && target?.isCompactCommand) {
        const session = this.options.store.getSession(this.options.backendId, params.sessionId);
        if (!isAcpCompactPromptBlocks(params.content, session?.availableCommands)) {
          throw new Error("The Grok turn is compacting and cannot accept steering");
        }
      }
      if (target?.grokWakeEvents) {
        wakeTarget = target;
        target.pendingGrokSteers = (target.pendingGrokSteers ?? 0) + 1;
      }
      const response = asRecord(await this.options.transport.request(
        "_x.ai/interject",
        {
          sessionId: protocolSessionId,
          text: params.text,
          ...(imageBlocks.length > 0 ? { content: imageBlocks } : {}),
        },
        ACP_REWIND_REQUEST_TIMEOUT_MS,
      ));
      const result = asRecord(response?.result) ?? response;
      const status = readStringValue(result, "status");
      if (status !== "queued") {
        throw new Error("Grok did not queue the interjection");
      }
      const receivedAt = this.now();
      const activeTurn = this.activeTurns.get(params.sessionId);
      const displayPrompt = params.prompt ?? params.text;
      if (activeTurn && activeTurn === target) {
        const messageId = `user:${activeTurn.turnId}:steer:${params.interjectionId}`;
        const normalizer = this.normalizerFor(params.sessionId);
        const previousActiveAssistantId = normalizer.readActiveAssistantMessageId();
        const previousActiveReasoningId = normalizer.readActiveReasoningId();
        const replay = normalizer.recordSteeredUserPrompt({
          sessionId: params.sessionId,
          messageId,
          prompt: displayPrompt,
          ...(params.parts?.length ? { parts: params.parts } : {}),
          turnId: activeTurn.turnId,
          receivedAt,
        });
        const completedAssistantMessage = previousActiveAssistantId
          ? normalizer.readMessageEntry(previousActiveAssistantId)
          : undefined;
        const completedReasoning = previousActiveReasoningId
          ? normalizer.readReasoningEntry(previousActiveReasoningId)
          : undefined;
        const update: Record<string, unknown> = {
          kind: "pwragent_steered_user_prompt",
          messageId,
          prompt: displayPrompt,
          ...(params.parts?.length ? { parts: params.parts } : {}),
          turnId: activeTurn.turnId,
          createdAt: receivedAt,
        };
        try {
          this.appendHistoryUpdate(params.sessionId, receivedAt, update);
        } catch (error) {
          acpClientLog.warn("Could not persist accepted Grok steering message", {
            sessionId: params.sessionId,
            turnId: activeTurn.turnId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        this.notifySessionUpdate({
          sessionId: params.sessionId,
          update,
          replay,
          turnId: activeTurn.turnId,
          ...(completedAssistantMessage ? { completedAssistantMessage } : {}),
          ...(completedReasoning ? { completedReasoning } : {}),
        });
      } else {
        const lightweightAttachments = persistableAttachmentParts(params.parts);
        if (lightweightAttachments?.length) {
          const turnId = `steer:${params.interjectionId}`;
          try {
            this.options.rolloutStore?.appendUpdate({
              backendId: this.options.backendId,
              sessionId: params.sessionId,
              receivedAt,
              update: {
                kind: "pwragent_prompt_attachments",
                turnId,
                textDigest: acpReplayPromptTextDigest(displayPrompt),
                attachmentParts: lightweightAttachments,
              },
            });
          } catch (error) {
            acpClientLog.warn("Could not persist accepted Grok steering attachments", {
              sessionId: params.sessionId,
              turnId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      return { delivery: "currentTurn" as const };
    }, params.sessionId).finally(() => {
      if (!wakeTarget?.pendingGrokSteers) return;
      wakeTarget.pendingGrokSteers--;
      if (!wakeTarget.pendingGrokSteers && wakeTarget.grokTerminalDeferred) {
        if (this.activeTurns.get(params.sessionId) !== wakeTarget) return;
        this.finishGrokWake(params.sessionId, wakeTarget, wakeTarget.grokTerminalDeferred.reason);
        this.drainDeferredGrokUpdates(wakeTarget);
      }
    });
  }

  isSessionCompacting(sessionId: string): boolean {
    const activeTurn = this.activeTurns.get(sessionId);
    return activeTurn?.isCompactCommand === true
      || activeTurn?.pendingSteerHandoff?.compactUsage !== undefined;
  }

  /**
   * Antigravity (`agy acp`) steers a running turn by accepting a concurrent
   * `session/prompt`: it immediately detaches the in-flight prompt with
   * `{ stopReason: "end_turn" }` (including pre-steer `usage` once any model
   * call has finished) and transfers the active turn stream to the new prompt
   * request. When steering is rejected (for example while waiting on a
   * permission or question answer), the new prompt rejects and the original
   * prompt keeps running undisturbed.
   */
  private async steerAntigravitySession(params: {
    sessionId: string;
    expectedTurnId?: string;
    rejectIfCompacting?: boolean;
    text: string;
    prompt?: string;
    parts?: AppServerThreadMessagePart[];
    content: AcpPromptContentBlock[];
    interjectionId: string;
  }): Promise<{ delivery: "currentTurn" }> {
    const activeTurn = this.activeTurns.get(params.sessionId);
    if (!activeTurn || !activeTurn.promptDispatched || activeTurn.executor?.error) {
      throw new Error("The Antigravity turn finished before steering was accepted");
    }
    if (params.expectedTurnId && activeTurn.turnId !== params.expectedTurnId) {
      throw new Error(
        `expected active turn id \`${params.expectedTurnId}\` but found \`${activeTurn.turnId}\``,
      );
    }
    const session = this.options.store.getSession(this.options.backendId, params.sessionId);
    const isCompactCommand = isAcpCompactPromptBlocks(
      params.content,
      session?.availableCommands,
    );
    if (params.rejectIfCompacting && this.isSessionCompacting(params.sessionId) && !isCompactCommand) {
      throw new CompactTurnSteerDeferred("The Antigravity turn is compacting and cannot accept steering");
    }
    if (activeTurn.pendingSteerHandoff) {
      throw new Error("Another Antigravity steering request is already in flight");
    }
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    const previousFill = this.sessionContextFill.get(params.sessionId);
    const baselineUsed = previousFill?.protocolSessionId === protocolSessionId ? previousFill.used : undefined;
    const compactUsage: AcpCompactPromptUsage | undefined = isCompactCommand
      ? {
          followsOrdinaryPrompt: !activeTurn.isCompactCommand,
          ...(baselineUsed !== undefined ? { baselineUsed } : {}),
        }
      : undefined;
    const nextGeneration = activeTurn.promptGeneration + 1;
    const messageId = `user:${activeTurn.turnId}:steer:${params.interjectionId}`;
    const displayPrompt = params.prompt ?? params.text;
    const handoff = Promise.withResolvers<void>();
    const replacementReady = Promise.withResolvers<boolean>();
    let nextPromptSettled = false;

    const adoptSteer = (): void => {
      const outgoingSummary = activeTurn.compactUsage?.pending;
      if (outgoingSummary) {
        void this.notifySessionUpdate({ ...outgoingSummary, contextUsageSource: "compaction" });
      }
      activeTurn.isCompactCommand = isCompactCommand;
      activeTurn.compactUsage = compactUsage;
      // This receipt describes provider acceptance. The history write can
      // fail after ownership has already moved to the replacement prompt.
      handoff.resolve();
      const receivedAt = this.now();
      const normalizer = this.normalizerFor(params.sessionId);
      const previousActiveAssistantId = normalizer.readActiveAssistantMessageId();
      const previousActiveReasoningId = normalizer.readActiveReasoningId();
      const replay = normalizer.recordSteeredUserPrompt({
        sessionId: params.sessionId,
        messageId,
        prompt: displayPrompt,
        parts: params.parts,
        turnId: activeTurn.turnId,
        receivedAt,
      });
      const completedAssistantMessage = previousActiveAssistantId
        ? normalizer.readMessageEntry(previousActiveAssistantId)
        : undefined;
      const completedReasoning = previousActiveReasoningId
        ? normalizer.readReasoningEntry(previousActiveReasoningId)
        : undefined;
      const update: Record<string, unknown> = {
        kind: "pwragent_steered_user_prompt",
        messageId,
        prompt: displayPrompt,
        ...(params.parts?.length ? { parts: params.parts } : {}),
        turnId: activeTurn.turnId,
        createdAt: receivedAt,
      };
      try {
        this.appendHistoryUpdate(params.sessionId, receivedAt, update);
        this.markSessionHasConversationHistory(params.sessionId, receivedAt);
      } catch (error) {
        acpClientLog.warn("Could not persist accepted Antigravity steering message", {
          sessionId: params.sessionId,
          turnId: activeTurn.turnId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      void this.notifySessionUpdate({
        ...(completedAssistantMessage ? { completedAssistantMessage } : {}),
        ...(completedReasoning ? { completedReasoning } : {}),
        sessionId: params.sessionId,
        replay,
        turnId: activeTurn.turnId,
        update,
      });
    };

    activeTurn.pendingSteerHandoff = {
      nextGeneration,
      compactUsage,
      replacementReady: replacementReady.promise,
      accept: () => {
        replacementReady.resolve(true);
        activeTurn.executor?.pause();
        activeTurn.executor = new AntigravityExecutorWatch(this.options.scheduleExecutorExpiry);
        nextPrompt = Promise.race([nextPrompt, activeTurn.executor.expired]);
        adoptSteer();
      },
      reject: (error) => {
        // The original ordinary prompt kept ownership.
        if (!this.disposed && !activeTurn.isCompactCommand && compactUsage?.pending) {
          void this.notifySessionUpdate(compactUsage.pending);
        }
        if (!nextPromptSettled && !this.disposed && !this.disconnected) {
          void this.cancelSessionOperation(params.sessionId).catch(() => undefined);
        }
        handoff.reject(error);
      },
    };

    let nextPrompt: Promise<unknown>;
    let observeQuota: AcpPromptQuotaObserver | undefined;
    try {
      this.assertPromptAccess(params.sessionId);
      observeQuota = this.options.observePromptQuota?.(params.sessionId);
      nextPrompt = this.options.transport.request(
        "session/prompt",
        {
          sessionId: protocolSessionId,
          prompt: params.content,
        },
        ACP_TURN_PROMPT_REQUEST_TIMEOUT_MS,
      );
    } catch (error) {
      if (activeTurn.pendingSteerHandoff?.nextGeneration === nextGeneration) {
        activeTurn.pendingSteerHandoff = undefined;
      }
      throw error;
    }

    void nextPrompt.then(
      () => {
        nextPromptSettled = true;
        replacementReady.resolve(true);
      },
      (error) => {
        nextPromptSettled = true;
        replacementReady.resolve(false);
        if (activeTurn.pendingSteerHandoff?.nextGeneration === nextGeneration) {
          observeQuota?.({ error });
          activeTurn.pendingSteerHandoff = undefined;
          handoff.reject(error);
        }
      },
    );
    // Observe the replacement's lifecycle only after the previous prompt
    // ends and the replacement provides evidence that it took ownership.
    void handoff.promise.then(() => {
      this.observeActiveTurnPrompt({
        sessionId: params.sessionId,
        activeTurn,
        generation: nextGeneration,
        promptPromise: nextPrompt,
        observeQuota,
      });
    }, () => undefined);

    await handoff.promise;
    return { delivery: "currentTurn" };
  }

  /**
   * OpenCode (`opencode acp`) steers a running turn by accepting a concurrent
   * `session/prompt`: it appends the new user message to the active
   * `SessionPrompt.loop`, processes it on the next step inside the same turn,
   * and resolves both `session/prompt` calls once the loop exits.
   */
  private async steerOpenCodeSession(params: {
    sessionId: string;
    expectedTurnId?: string;
    rejectIfCompacting?: boolean;
    text: string;
    prompt?: string;
    parts?: AppServerThreadMessagePart[];
    content: AcpPromptContentBlock[];
    interjectionId: string;
  }): Promise<{ delivery: "currentTurn" }> {
    const activeTurn = this.activeTurns.get(params.sessionId);
    if (!activeTurn || !activeTurn.promptDispatched) {
      throw new Error("The OpenCode turn finished before steering was accepted");
    }
    if (params.expectedTurnId && activeTurn.turnId !== params.expectedTurnId) {
      throw new Error(
        `expected active turn id \`${params.expectedTurnId}\` but found \`${activeTurn.turnId}\``,
      );
    }
    const session = this.options.store.getSession(this.options.backendId, params.sessionId);
    const isCompactCommand = isAcpCompactPromptBlocks(
      params.content,
      session?.availableCommands,
    );
    if (params.rejectIfCompacting && activeTurn.isCompactCommand && !isCompactCommand) {
      throw new Error("The OpenCode turn is compacting and cannot accept steering");
    }
    this.assertPromptAccess(params.sessionId);
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    const steerPromise = this.options.transport.request(
      "session/prompt",
      {
        sessionId: protocolSessionId,
        prompt: params.content,
        ...(activeTurn.openCodePromptId ? { _meta: { [OPENCODE_PROMPT_ID_META]: activeTurn.openCodePromptId } } : {}),
      },
      ACP_TURN_PROMPT_REQUEST_TIMEOUT_MS,
    );
    let handedOffToTurn = false;
    const tracked: Promise<OpenCodeSteerPromptOutcome> = steerPromise.then(
      (result) => {
        activeTurn.accumulatedPromptUsage = mergeAcpPromptResultUsage(
          activeTurn.accumulatedPromptUsage,
          readAcpPromptResultUsage(result, this.options.backendId),
        );
        return { ok: true as const, result };
      },
      (error: unknown) => {
        if (handedOffToTurn) {
          if (activeTurn.openCodeSteerFailure === undefined) {
            activeTurn.openCodeSteerFailure = error;
          }
          return { ok: false as const, error };
        }
        return { ok: false as const, error, handledDirectly: true as const };
      },
    );
    const steerSet = activeTurn.pendingOpenCodeSteerPrompts
      ?? new Set<Promise<OpenCodeSteerPromptOutcome>>();
    activeTurn.pendingOpenCodeSteerPrompts = steerSet;
    steerSet.add(tracked);
    void tracked.finally(() => {
      steerSet.delete(tracked);
    });

    const immediate = await Promise.race([
      tracked,
      new Promise<"accepted">((resolve) => setImmediate(() => resolve("accepted"))),
    ]);
    if (immediate !== "accepted" && !immediate.ok) {
      steerSet.delete(tracked);
      throw immediate.error;
    }
    if (
      immediate === "accepted"
      && (this.disposed || this.activeTurns.get(params.sessionId) !== activeTurn)
    ) {
      steerSet.delete(tracked);
      throw new Error("The OpenCode turn finished before steering was accepted");
    }
    handedOffToTurn = true;

    const receivedAt = this.now();
    const displayPrompt = params.prompt ?? params.text;
    const messageId = `user:${activeTurn.turnId}:steer:${params.interjectionId}`;
    const normalizer = this.normalizerFor(params.sessionId);
    const previousActiveAssistantId = normalizer.readActiveAssistantMessageId();
    const previousActiveReasoningId = normalizer.readActiveReasoningId();
    const replay = normalizer.recordSteeredUserPrompt({
      sessionId: params.sessionId,
      messageId,
      prompt: displayPrompt,
      parts: params.parts,
      turnId: activeTurn.turnId,
      receivedAt,
    });
    const completedAssistantMessage = previousActiveAssistantId
      ? normalizer.readMessageEntry(previousActiveAssistantId)
      : undefined;
    const completedReasoning = previousActiveReasoningId
      ? normalizer.readReasoningEntry(previousActiveReasoningId)
      : undefined;
    const update: Record<string, unknown> = {
      kind: "pwragent_steered_user_prompt",
      messageId,
      prompt: displayPrompt,
      ...(params.parts?.length ? { parts: params.parts } : {}),
      turnId: activeTurn.turnId,
      createdAt: receivedAt,
    };
    try {
      this.appendHistoryUpdate(params.sessionId, receivedAt, update);
      this.markSessionHasConversationHistory(params.sessionId, receivedAt);
    } catch (error) {
      acpClientLog.warn("Could not persist accepted OpenCode steering message", {
        sessionId: params.sessionId,
        turnId: activeTurn.turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    void this.notifySessionUpdate({
      ...(completedAssistantMessage ? { completedAssistantMessage } : {}),
      ...(completedReasoning ? { completedReasoning } : {}),
      sessionId: params.sessionId,
      replay,
      turnId: activeTurn.turnId,
      update,
    });
    return { delivery: "currentTurn" };
  }

  async startSession(params: {
    sessionId?: string;
    cwd?: string;
    executionMode: ThreadExecutionMode;
    approvalPolicy?: "deny-all";
    title?: string;
    titleSource?: AcpSessionMetadata["titleSource"];
    promptPlaceholderTitle?: true;
    createdAt?: number;
    acpRuntime?: BackendAcpSessionRuntimeState;
    hidden?: boolean;
    managedReview?: boolean;
    taskMonitor?: true;
    mcpServers?: "default" | "none";
    additionalMcpRegistration?: AcpMcpRegistrationSource;
    additionalDirectories?: string[];
    sessionMeta?: Record<string, unknown>;
    workspaceHandoff?: {
      replay: AppServerThreadReplay;
      previousAgentSessionId?: string;
      mode?: string;
      titleSource?: AcpSessionMetadata["titleSource"];
      promptPlaceholderTitle?: true;
    };
  }): Promise<AcpSessionMetadata> {
    return await this.withOperation(async () => {
      if (this.options.backendId !== "acp:grok") return await this.startSessionOperation(params);
      this.grokSessionStarts++;
      try {
        return await this.startSessionOperation(params);
      } finally {
        if (--this.grokSessionStarts === 0) {
          this.grokStartupAdvertisements.clear();
          this.grokStartupHealth.clear();
          for (const waiting of this.unboundGrokTrust) waiting.resolve();
          this.unboundGrokTrust.clear();
        }
      }
    }, params.sessionId);
  }

  private async startSessionOperation(
    params: Parameters<AcpAgentClient["startSession"]>[0],
  ): Promise<AcpSessionMetadata> {
    if (params.sessionId) this.options.assertSessionOwner?.(params.sessionId);
    if (this.options.antigravityFullAccess !== undefined
      && this.options.antigravityFullAccess !== (params.executionMode === "full-access")) {
      throw new Error("The Antigravity process does not match the new thread's access.");
    }
    if (this.options.processExecutionMode !== undefined
      && this.options.processExecutionMode !== (params.executionMode ?? "default")) {
      const label = this.processExecutionModeLabel();
      throw new Error(`The ${label} process does not match the new thread's access.`);
    }
    this.assertWorkspaceAllowed([params.cwd, ...(params.additionalDirectories ?? [])]);
    const handoff = params.workspaceHandoff;
    const rolloutStore = this.options.rolloutStore;
    if (handoff && !rolloutStore) throw new Error("The ACP rollout store is unavailable for workspace handoff.");
    const cwd = params.cwd ?? process.cwd();
    this.assertAntigravityWorkspace(cwd, params.additionalDirectories);
    // Read before the servers are built, so a change meanwhile reads as stale.
    const agentToolCatalogKey = this.options.agentToolCatalogKey?.();
    const jobMonitorCreationEnabled = this.jobMonitorCatalogRefreshSupported
      ? await this.options.readJobMonitorCreationPreference?.(params.sessionId) : undefined;
    const defaultMcpRegistration: AcpMcpServerRegistration =
      params.mcpServers === "none"
        ? { servers: [] }
        : await this.buildMcpServers({
            cwd,
            sessionId: params.sessionId,
            ...(params.managedReview ? { managedReview: true } : {}),
            ...(params.taskMonitor ? { taskMonitor: true } : {}),
          });
    using pending = new PendingMcpRegistration(defaultMcpRegistration);
    const additional = params.additionalMcpRegistration;
    const mcpRegistration = defaultMcpRegistration.managedConnectionsViaGateway
      ? defaultMcpRegistration
      : mergeMcpServerRegistrations(
          defaultMcpRegistration,
          typeof additional === "function" ? await additional() : additional,
        );
    pending.registration = mcpRegistration;
    const mcpServerWireConfigs = this.sessionMcpWireConfigs(mcpRegistration);
    const orientation = this.supportsAntigravitySystemPromptAppend
      ? await mcpRegistration.readCapabilityOrientation?.(this.skillDeliveryOptions())
      : undefined;
    const sessionMeta = orientation ? withAntigravitySystemPrompt(params.sessionMeta, orientation) : params.sessionMeta;
    const wireAdditionalDirectories = await this.wireAdditionalDirectories(
      cwd,
      params.additionalDirectories,
    );
    let result = await this.options.transport.request("session/new", {
      cwd,
      mcpServers: mcpServerWireConfigs,
      ...(wireAdditionalDirectories
        ? { additionalDirectories: wireAdditionalDirectories }
        : {}),
      ...(sessionMeta ? { _meta: sessionMeta } : {}),
    }).catch(async (error: unknown) => {
      // A failed publication must never replace the provider's error.
      await this.options.onSessionStartError?.(error).catch(() => undefined);
      throw error;
    });
    const now = this.now();
    const record = asRecord(result);
    const sessionId =
      typeof record?.sessionId === "string"
        ? record.sessionId
        : typeof record?.session_id === "string"
          ? record.session_id
          : undefined;
    if (!sessionId) {
      throw new Error("ACP session/new did not return a session id");
    }
    const appSessionId = params.sessionId ?? sessionId;
    if (handoff) {
      try {
        const fullAccessWorker = this.options.antigravityFullAccess === true;
        const mode = fullAccessWorker ? "default" : handoff.mode;
        if (mode) {
          result = await this.confirmAntigravityMode(
            sessionId,
            result,
            mode,
            !fullAccessWorker || (handoff.mode !== undefined && handoff.mode !== "default"),
          );
        }
        if (rolloutStore) rolloutStore.appendUpdate({
          backendId: this.options.backendId,
          sessionId: appSessionId,
          receivedAt: now,
          update: {
            kind: ACP_WORKSPACE_HANDOFF_RECORD, agentSessionId: sessionId,
            previousAgentSessionId: handoff.previousAgentSessionId,
            replay: handoff.replay,
          },
        });
      } catch (error) {
        await this.options.transport.request("session/close", { sessionId }, ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS)
          .catch((closeError: unknown) => acpClientLog.warn("Could not close an unbound Antigravity session", {
            sessionId, error: closeError instanceof Error ? closeError.message : String(closeError),
          }));
        throw error;
      }
    }
    const runtimeCapabilities = this.captureRuntimeCapabilities({
      source: "session-new", result, privateMode: params.hidden && this.options.backendId === "acp:antigravity",
    });
    const runtimeState = this.runtimeStateFromResponse(result, now);
    const combinedRuntimeState =
      params.acpRuntime || runtimeState
        ? mergeAcpRuntimeState(params.acpRuntime, runtimeState ?? {})
        : undefined;
    const advertisement = this.grokStartupAdvertisements.get(sessionId);
    this.grokStartupAdvertisements.delete(sessionId);
    const metadata: AcpSessionMetadata = {
      ...(advertisement ? normalizeAvailableCommandsUpdate(advertisement, this.options.backendId) : {}),
      backendId: this.options.backendId,
      sessionId: appSessionId,
      ...(sessionId === appSessionId ? {} : { agentSessionId: sessionId }),
      title: params.title ?? "Untitled thread",
      titleSource: handoff?.titleSource ?? params.titleSource ?? (params.title ? "explicit" : "fallback"),
      ...(handoff?.promptPlaceholderTitle ?? params.promptPlaceholderTitle
        ? { promptPlaceholderTitle: true as const }
        : {}),
      cwd,
      ...(params.additionalDirectories?.length
        ? { additionalDirectories: [...params.additionalDirectories] }
        : {}),
      createdAt: params.createdAt ?? now,
      updatedAt: now,
      executionMode: params.executionMode,
      ...(this.options.antigravityFullAccess === true ? { antigravityFullAccessConfirmed: true } : {}),
      ...(params.approvalPolicy ? { approvalPolicy: params.approvalPolicy } : {}),
      acpRuntime: combinedRuntimeState,
      ...(params.hidden ? { hidden: true } : {}),
      ...(orientation ? { agentInstructionsDigest: ACP_SYSTEM_CAPABILITY_RECEIPT } : {}),
      ...(this.options.backendId === "acp:antigravity" ? { antigravityPrimaryCwd: cwd } : {}),
      ...(handoff ? { antigravityWorkspaceRebound: true } : {}),
      status: "idle",
    };
    this.options.store.upsertSession(metadata);
    this.rememberSessionIds(metadata);
    for (const health of this.grokStartupHealth.get(sessionId)?.values() ?? []) {
      this.options.onMcpServerHealth?.(appSessionId, health);
    }
    this.grokStartupHealth.delete(sessionId);
    for (const id of this.grokTrustIdsBySession.get(sessionId) ?? []) {
      this.grokTrustRequests.get(id)?.ready.resolve();
    }
    if (advertisement) {
      void this.notifySessionUpdate({ sessionId: appSessionId, update: advertisement, replay: this.readReplay(appSessionId) });
    }
    if (params.additionalDirectories?.length) {
      this.sessionAdditionalDirectories.set(appSessionId, [...params.additionalDirectories]);
    }
    // An update that arrived before session/new answered made the session's
    // normalizer without a workspace.
    this.normalizers.get(appSessionId)?.setWorkspace(cwd);
    this.loadedSessionCwds.set(sessionId, cwd);
    this.touchSession(appSessionId);
    if (params.sessionMeta || params.mcpServers === "none") {
      this.sessionsWithoutFaithfulReload.add(appSessionId);
    }
    if (params.managedReview) this.pendingManagedReviewSessions.add(appSessionId);
    if (mcpRegistration.managedReviewLedgerAvailable) {
      this.managedReviewLedgerSessions.add(appSessionId);
    } else {
      this.managedReviewLedgerSessions.delete(appSessionId);
    }
    if (!params.hidden && !this.sessionsWithoutFaithfulReload.has(appSessionId)) {
      this.rememberJobMonitorCatalog(appSessionId, mcpRegistration, jobMonitorCreationEnabled, false);
    }
    this.rememberAgentToolCatalogKey(appSessionId, agentToolCatalogKey);
    this.rememberSessionMcpServers(appSessionId, mcpRegistration, mcpServerWireConfigs, orientation);
    pending.registration = undefined;
    this.rememberSessionConfigOptions(sessionId, result);
    this.rememberSessionModeMenu(sessionId, result);
    await Promise.resolve(mcpRegistration.bindThread?.(appSessionId));
    this.notifyRuntimeCapabilities(result, {
      sessionId: appSessionId,
      runtimeCapabilities,
      runtimeState,
    });
    return metadata;
  }

  async prompt(params: {
    sessionId: string;
    prompt: string;
    promptContent?: AcpPromptContentBlock[];
    parts?: AppServerThreadMessagePart[];
  }): Promise<{ sessionId: string; turnId: string }> {
    this.options.assertQuotaAvailable?.(params.sessionId);
    const turnId = `pending:${params.sessionId}:${this.now()}`;
    const receivedAt = this.now();
    const activeTurn = this.startTrackedTurn(params.sessionId, turnId);
    this.normalizerFor(params.sessionId).recordUserPrompt({
      sessionId: params.sessionId,
      prompt: params.prompt,
      parts: params.parts,
      turnId,
      receivedAt,
      waitingForAgent: true,
    });
    this.appendHistoryUpdate(params.sessionId, receivedAt, {
      kind: "pwragent_user_prompt",
      reviewContextInjected: false,
      prompt: params.prompt,
      ...(params.parts?.length ? { parts: params.parts } : {}),
      turnId,
      waitingForAgent: true,
    });
    this.markSessionHasConversationHistory(params.sessionId, receivedAt);
    let result: unknown;
    let observeQuota: AcpPromptQuotaObserver | undefined;
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    try {
      const promptRequest = this.requestPromptWithTerminalGuard({
        protocolSessionId,
        prompt: params.promptContent ?? textPrompt(params.prompt),
        sessionId: params.sessionId,
        turnId,
        onDispatch: () => { observeQuota = this.options.observePromptQuota?.(params.sessionId); },
      });
      result = await promptRequest;
      if (activeTurn.cancelDelivery && activeTurn.executor?.error) result = { stopReason: "cancelled" };
      const responseError = this.promptResponseError(params.sessionId, result);
      if (responseError) {
        if (promptMayStillBeRunning(responseError)) {
          await this.cancelSessionOperation(params.sessionId).catch(() => undefined);
        }
        throw responseError;
      }
    } catch (error) {
      observeQuota?.({ error });
      this.finishTrackedTurn(params.sessionId, this.now());
      this.recordPromptFailure(params.sessionId, turnId, error);
      this.drainDeferredGrokUpdates(activeTurn);
      throw error;
    }
    const finishedAt = this.now();
    const cancelled = promptWasCancelled(result);
    const finished = this.finishTrackedTurn(params.sessionId, finishedAt, { acceptAgentInstructions: !cancelled });
    if (!cancelled) observeQuota?.({ text: finished.assistantText });
    this.appendHistoryUpdate(params.sessionId, finishedAt, {
      kind: "turn_finished",
      turnId,
      ...(finished.assistantText ? { pwragentHadAssistantOutput: true } : {}),
    });
    this.drainDeferredGrokUpdates(activeTurn);
    const record = asRecord(result);
    return {
      sessionId: params.sessionId,
      turnId:
        typeof record?.turnId === "string"
          ? record.turnId
          : turnId,
    };
  }

  async loadSession(
    metadata: AcpSessionMetadata,
    options?: Pick<AcpSessionLoadOptions, "antigravityModeSelection" | "antigravityModeExplicit">,
  ): Promise<AppServerThreadReplay> {
    return await this.withOperation(
      async () => await this.loadSessionOperation(metadata, options),
      metadata.sessionId,
    );
  }

  private async loadSessionOperation(
    metadata: AcpSessionMetadata,
    options?: Pick<AcpSessionLoadOptions, "antigravityModeSelection" | "antigravityModeExplicit">,
  ): Promise<AppServerThreadReplay> {
    // A forced reload keeps the session marked loaded while its replay fills
    // a fresh normalizer, so the fast path below must not read it mid-load.
    const closeGeneration = this.sessionCloseGenerations.get(metadata.sessionId);
    await this.waitForSessionLoad(metadata.sessionId);
    // A concurrent refresh or advertisement may have replaced the catalog while we waited.
    const storedMetadata =
      this.options.store.getSession(this.options.backendId, metadata.sessionId) ??
      metadata;
    // Closed or deleted while this waited: show what is held, without
    // loading the session again.
    if (this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration) {
      return this.replayForSessionMetadata(storedMetadata);
    }
    this.rememberSessionIds(storedMetadata);
    // Showing an idle-closed session needs no reload; the next request
    // reloads it.
    if (
      this.supportsSessionLoad()
      && (
        this.isSessionLoaded(storedMetadata)
        || this.idleClosedSessions.has(metadata.sessionId)
      )
    ) {
      const replay = this.normalizers.get(metadata.sessionId)?.replay();
      if (replay && (replay.entries.length > 0 || replay.messages.length > 0)) {
        return this.replayForSessionMetadata(storedMetadata);
      }
    }
    // The caller may have captured metadata before awaiting client startup.
    // A replay read must preserve archive and other updates made meanwhile.
    this.options.store.upsertSession(storedMetadata);
    if (this.supportsSessionLoad()) {
      await this.ensureSessionOperation(storedMetadata, {
        suppressTranscriptReplay: false,
        ...(options?.antigravityModeSelection !== undefined
          ? { antigravityModeSelection: options.antigravityModeSelection }
          : {}),
        ...(options?.antigravityModeExplicit !== undefined
          ? { antigravityModeExplicit: options.antigravityModeExplicit }
          : {}),
      });
    } else {
      await this.hydrateSessionFromHistory(storedMetadata);
    }
    return this.replayForSessionMetadata(
      this.options.store.getSession(this.options.backendId, metadata.sessionId) ??
        metadata,
    );
  }

  async refreshSession(metadata: AcpSessionMetadata): Promise<void> {
    await this.withOperation(
      async () => await this.ensureSession(metadata),
      metadata.sessionId,
    );
  }

  async antigravityWorkspaceMatches(metadata: AcpSessionMetadata): Promise<boolean> {
    this.options.assertSessionOwner?.(metadata.sessionId);
    const cwd = metadata.cwd;
    const protocolSessionId = protocolSessionIdForMetadata(metadata);
    const primaryCwd = metadata.antigravityPrimaryCwd ?? this.antigravityPrimaryCwds.get(protocolSessionId)
      ?? (cwd && await this.withOperation(
        async () => await this.readAntigravityPrimaryCwd(protocolSessionId, cwd),
        metadata.sessionId,
      ));
    if (!cwd || !primaryCwd) {
      throw new Error("Couldn't verify Antigravity's primary workspace. Try sending the prompt again.");
    }
    this.antigravityPrimaryCwds.set(protocolSessionId, primaryCwd);
    if (primaryCwd === cwd) return true;
    const [actual, expected] = await Promise.all([
      realpath(primaryCwd).catch(() => path.resolve(primaryCwd)),
      realpath(cwd).catch(() => path.resolve(cwd)),
    ]);
    return actual === expected;
  }

  async rebindAntigravityWorkspace(metadata: AcpSessionMetadata): Promise<AcpSessionMetadata> {
    if (!this.options.rolloutStore || !metadata.cwd || !this.supportsSessionClose()) {
      throw new Error("Antigravity can't resume this thread in the destination workspace.");
    }
    const current = await this.loadSession(metadata);
    const { previous } = this.workspaceHistory(metadata);
    if (!previous && current.entries.length === 0 && current.messages.length === 0) {
      throw new Error("Couldn't recover Antigravity's conversation before switching workspaces.");
    }
    const saved = this.options.store.getSession(this.options.backendId, metadata.sessionId) ?? metadata;
    await this.closeSessionForTransfer(metadata.sessionId);
    return await this.startSession({
      sessionId: metadata.sessionId,
      cwd: metadata.cwd,
      title: saved.title,
      createdAt: saved.createdAt,
      executionMode: saved.executionMode,
      approvalPolicy: saved.approvalPolicy,
      hidden: saved.hidden,
      workspaceHandoff: {
        replay: current,
        previousAgentSessionId: protocolSessionIdForMetadata(metadata),
        mode: saved.acpRuntime?.configValues?.mode ?? saved.acpRuntime?.currentModeId,
        titleSource: saved.titleSource,
        ...(saved.promptPlaceholderTitle ? { promptPlaceholderTitle: true } : {}),
      },
    });
  }

  private async readAntigravityPrimaryCwd(protocolSessionId: string, cwd: string): Promise<string | undefined> {
    if (!this.antigravitySessionListSupported) return undefined;
    // Antigravity 1.5.16 returns the source session even with the destination
    // filter. Compare its reported primary cwd, ignoring additional roots.
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const result = asRecord(await this.options.transport.request("session/list", {
        cwd, ...(cursor ? { cursor } : {}),
      }));
      const sessions = Array.isArray(result?.sessions) ? result.sessions : [];
      const session = sessions.map(asRecord).find((item) => item?.sessionId === protocolSessionId);
      if (typeof session?.cwd === "string" && path.isAbsolute(session.cwd)) return session.cwd;
      cursor = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;
      if (!cursor || seenCursors.has(cursor)) return undefined;
      seenCursors.add(cursor);
    }
  }

  async ensureSession(
    metadata: AcpSessionMetadata,
    options: AcpSessionLoadOptions = {},
  ): Promise<void> {
    await this.withOperation(
      async () => await this.ensureSessionOperation(metadata, options),
      metadata.sessionId,
    );
  }

  private canReloadOrResumeSession(): boolean {
    return (
      this.supportsSessionLoad()
      || this.supportsSessionResume()
      || this.protocolGeneration === ACP_PROTOCOL_VERSION_V2
    );
  }

  private async ensureSessionOperation(
    metadata: AcpSessionMetadata,
    options: AcpSessionLoadOptions,
    control: { forceLoad?: boolean } = {},
  ): Promise<unknown> {
    this.rememberSessionIds(metadata);
    // A turn usually follows; keep an idle close from racing it.
    this.touchSession(metadata.sessionId);
    // The caller may hold metadata from before a prompt recorded what the
    // session was sent. That record is this client's, so keep the stored one.
    const { agentInstructionsDigest: _captured, ...captured } = metadata;
    const stored = this.options.store.getSession(
      this.options.backendId,
      metadata.sessionId,
    );
    this.assertWorkspaceAllowed([
      metadata.cwd,
      ...(options.additionalDirectories ?? []),
      ...(metadata.additionalDirectories ?? []),
      ...(stored?.additionalDirectories ?? []),
    ]);
    const storedDigest = stored?.agentInstructionsDigest;
    metadata = {
      ...captured,
      ...((this.options.antigravityFullAccess !== undefined || this.options.processExecutionMode !== undefined) && stored
        ? {
            executionMode: acpSessionExecutionMode(stored),
            ...(this.options.antigravityFullAccess !== undefined
              ? { antigravityFullAccessConfirmed: stored.antigravityFullAccessConfirmed }
              : {}),
          }
        : {}),
      ...(stored?.antigravityWorkspaceContextDelivered && protocolSessionIdForMetadata(stored) === protocolSessionIdForMetadata(metadata)
        ? { antigravityWorkspaceContextDelivered: true }
        : {}),
      ...(metadata.additionalDirectories === undefined && stored?.additionalDirectories?.length
        ? { additionalDirectories: [...stored.additionalDirectories] }
        : {}),
      ...(stored?.availableSkills && protocolSessionIdForMetadata(stored) === protocolSessionIdForMetadata(metadata)
        ? {
            availableSkills: stored.availableSkills, availableCommands: stored.availableCommands,
            grokCommandFiles: stored.grokCommandFiles, grokProjectTrustRevoked: stored.grokProjectTrustRevoked,
          }
        : {}),
      ...(storedDigest ? { agentInstructionsDigest: storedDigest } : {}),
    };
    const inFlight = this.sessionLoadsInFlight.get(metadata.sessionId);
    // A suppressed reload of an idle-closed session joins its reopen below,
    // which also notices a delete made meanwhile.
    if (
      inFlight
      && (options.suppressTranscriptReplay === false || !this.idleClosedSessions.has(metadata.sessionId))
    ) {
      // A second session/load would replay the transcript into the same
      // normalizer again. Wait for the first, then decide against its result.
      const closeGeneration = this.sessionCloseGenerations.get(metadata.sessionId);
      await inFlight.catch(() => undefined);
      // Closed or deleted while this waited: loading it again would revive it.
      if (this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration) return undefined;
      return await this.ensureSessionOperation(metadata, options, control);
    }
    if (this.idleClosedSessions.has(metadata.sessionId)) {
      this.options.store.upsertSession(metadata);
      if (options.suppressTranscriptReplay === false) {
        // This reopen replays into a fresh normalizer, so readers wait for it
        // like any other load.
        await this.trackSessionLoad(
          metadata.sessionId,
          this.loadWithReplayOverlay(metadata, async (hydratedMetadata) => {
            if (!this.idleClosedSessions.has(metadata.sessionId)) {
              // Another reopen finished while local history was read, and the
              // overlay has set its normalizer aside. Replay into this one, as
              // a reopen does after waiting on a suppressed one. (A close or
              // delete meanwhile already ended the overlay.)
              await this.loadSessionFromAgent(hydratedMetadata, options);
              return;
            }
            await this.reopenIdleClosedSession(metadata.sessionId, {
              ...options,
              metadata: hydratedMetadata,
            });
          }),
        );
      } else {
        await this.reopenIdleClosedSession(metadata.sessionId, {
          ...options,
          metadata,
        });
      }
      return;
    }
    const canReloadOrResume = this.canReloadOrResumeSession();
    if (!control.forceLoad && canReloadOrResume && this.isSessionLoaded(metadata)) {
      return undefined;
    }
    this.options.store.upsertSession(metadata);
    if (!canReloadOrResume) {
      return undefined;
    }
    return await this.trackSessionLoad(
      metadata.sessionId,
      options.suppressTranscriptReplay === true
        ? this.loadSessionFromAgent(metadata, options)
        : this.loadWithReplayOverlay(metadata, async (hydratedMetadata, { transcriptReplayRequired }) => {
            // session/resume replays nothing. When nothing local holds the
            // transcript, a resume would leave the session open but empty,
            // and a later read finds it loaded and skips the replay.
            return await this.loadSessionFromAgent(
              hydratedMetadata,
              transcriptReplayRequired && options.preferResume
                ? { ...options, preferResume: false }
                : options,
            );
          }),
    );
  }

  private async trackSessionLoad<T>(sessionId: string, load: Promise<T>): Promise<T> {
    this.sessionLoadsInFlight.set(sessionId, load);
    try {
      return await load;
    } finally {
      if (this.sessionLoadsInFlight.get(sessionId) === load) {
        this.sessionLoadsInFlight.delete(sessionId);
      }
    }
  }

  private async loadWithReplayOverlay<T>(
    metadata: AcpSessionMetadata,
    runLoad: (
      hydratedMetadata: AcpSessionMetadata,
      replay: { transcriptReplayRequired: boolean },
    ) => Promise<T>,
  ): Promise<T | undefined> {
    const historyStartedAt = performance.now();
    const closeGeneration = this.sessionCloseGenerations.get(metadata.sessionId);
    const localHistory = await this.hydrateSessionFromHistory(metadata);
    const historyMs = Math.round(performance.now() - historyStartedAt);
    if (historyMs >= SLOW_LOCAL_HISTORY_MS) {
      // The rollout read and replay, before the load is sent. The read yields
      // to the event loop, so this is elapsed time, not time the process was
      // blocked.
      acpClientLog.info("acp_session_local_history_slow", {
        backendId: this.options.backendId,
        sessionId: metadata.sessionId,
        elapsedMs: historyMs,
      });
    }
    // Closed or deleted while local history was read: discard the hydrated
    // normalizer and do not load the session into the agent again.
    if (this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration) {
      this.deleteNormalizer(metadata.sessionId);
      return undefined;
    }
    const fallbackNormalizer = this.normalizers.get(metadata.sessionId);
    const hydratedMetadata =
      this.options.store.getSession(this.options.backendId, metadata.sessionId) ??
      metadata;
    const fallbackReplay = fallbackNormalizer?.replay();
    // A rollout with an older local prefix can still depend on the provider
    // for its newer turns. Do not let resume make that prefix look complete.
    const transcriptReplayRequired =
      acpSessionHasConversationHistory(hydratedMetadata)
      && (localHistory.hasProviderOnlyTurns
        || (!fallbackReplay?.entries.length && !fallbackReplay?.messages.length));
    const protocolSessionId = this.protocolSessionIdFor(metadata.sessionId);
    this.sessionLoadReplays.delete(protocolSessionId);
    const replayPrompts = localHistory.antigravityReplayPrompts;
    // Start a fresh normalizer whenever local history is complete, empty, or
    // carries prompt replay overlays (images, steers, or workspace rebind).
    // Incomplete text-only fallbacks (such as Kimi, which omits timestamps)
    // stay on their hydrated fallback normalizer so local timestamps survive.
    const useFreshProviderNormalizer =
      localHistory.isComplete
      || !localHistory.hasReplay
      || Boolean(replayPrompts);
    if (useFreshProviderNormalizer) {
      this.deleteNormalizer(metadata.sessionId);
    }
    const providerNormalizer = useFreshProviderNormalizer && replayPrompts
      ? this.normalizerFor(metadata.sessionId)
      : undefined;
    if (replayPrompts && providerNormalizer) {
      providerNormalizer.beginProviderPromptReplay(
        replayPrompts,
        localHistory.hasProviderOnlyTurns,
        localHistory.antigravityTurnOutcomes,
      );
    }
    let loadSucceeded = false;
    let loadResult!: T;
    const sessionClosedDuringLoad = () =>
      this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration;
    try {
      loadResult = await runLoad(hydratedMetadata, { transcriptReplayRequired });
      loadSucceeded = !sessionClosedDuringLoad();
    } catch (error) {
      if (useFreshProviderNormalizer && fallbackNormalizer && !sessionClosedDuringLoad()) {
        this.setNormalizer(metadata.sessionId, fallbackNormalizer);
      } else if (sessionClosedDuringLoad()) {
        this.deleteNormalizer(metadata.sessionId);
      }
      throw error;
    } finally {
      if (loadSucceeded) {
        const loadedNormalizer =
          providerNormalizer
          ?? (useFreshProviderNormalizer ? this.normalizers.get(metadata.sessionId) : undefined);
        loadedNormalizer?.endProviderPromptReplay(
          this.sessionLoadReplays.get(protocolSessionId)?.lastTimestampedTranscriptAt,
        );
      } else {
        // Clear any replay overlay state on the discarded fresh provider
        // normalizer without touching a restored fallbackNormalizer.
        providerNormalizer?.endProviderPromptReplay(undefined);
      }
    }
    if (sessionClosedDuringLoad()) {
      this.deleteNormalizer(metadata.sessionId);
      return undefined;
    }
    const sessionLoadReplay = this.sessionLoadReplays.get(protocolSessionId);
    const providerReplayedUsableHistory =
      sessionLoadReplay?.lastTimestampedTranscriptAt !== undefined
      || (!localHistory.isComplete && sessionLoadReplay !== undefined);
    if (!providerReplayedUsableHistory && fallbackNormalizer) {
      this.setNormalizer(metadata.sessionId, fallbackNormalizer);
    } else if (providerReplayedUsableHistory && localHistory.antigravityLocalReplay && localHistory.antigravityTurnOutcomes) {
      this.normalizerFor(metadata.sessionId).mergeLocalAntigravityHistory(
        localHistory.antigravityLocalReplay,
        localHistory.antigravityTurnOutcomes,
      );
    }
    if (providerReplayedUsableHistory && localHistory.terminalSnapshots) {
      const normalizer = this.normalizerFor(metadata.sessionId);
      for (const [toolCallId, snapshot] of localHistory.terminalSnapshots) {
        normalizer.overlayClientTerminalSnapshot(toolCallId, snapshot);
      }
    }
    return loadResult;
  }

  /** Acknowledge dispatch after preflight. Completion still arrives through turn events. */
  startPrompt(params: {
    sessionId: string;
    prompt: string;
    publishStarted?: () => Promise<void>;
    promptContent?: AcpPromptContentBlock[];
    parts?: AppServerThreadMessagePart[];
    turnId?: string;
    /**
     * The thread's current Agent instructions, or an empty string for none.
     * Sent ahead of the prompt when this agent session has not been sent this
     * text. Undefined leaves the prompt alone.
     */
    agentInstructions?: string;
    readAgentMemory?: () => Promise<string | undefined>;
    /** Explicit marker when the caller already resolved this turn as a compact command. */
    isCompactCommand?: boolean;
  }): Promise<{ sessionId: string; turnId: string }> {
    this.assertPromptAccess(params.sessionId);
    const session = this.options.store.getSession(this.options.backendId, params.sessionId);
    const prompt = params.promptContent ? [...params.promptContent] : textPrompt(params.prompt);
    const isCompactCommand =
      params.isCompactCommand === true
      || isAcpCompactPromptBlocks(prompt, session?.availableCommands);
    const needsWorkspaceContext = Boolean(
      !isCompactCommand
      && !isAcpSlashCommandPrompt(prompt, session?.availableCommands)
      && session?.antigravityWorkspaceRebound
      && !session.antigravityWorkspaceContextDelivered,
    );
    if (needsWorkspaceContext && session) {
      const priorWorkspace = this.workspaceHistory(session).previous;
      if (!priorWorkspace) throw new Error("Couldn't recover this thread's previous workspace history.");
      prompt.push({
        type: "resource",
        resource: { uri: ACP_WORKSPACE_HISTORY_URI, mimeType: "text/plain", text: acpWorkspaceContinuationText(priorWorkspace) },
      });
    }
    const turnId = params.turnId ?? `pending:${params.sessionId}:${this.now()}`;
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    const previousFill = this.sessionContextFill.get(params.sessionId);
    const baselineUsed = previousFill?.protocolSessionId === protocolSessionId ? previousFill.used : undefined;
    const activeTurn = this.startTrackedTurn(params.sessionId, turnId);
    activeTurn.isCompactCommand = isCompactCommand;
    if (isCompactCommand) {
      activeTurn.compactUsage = {
        followsOrdinaryPrompt: false,
        ...(baselineUsed !== undefined ? { baselineUsed } : {}),
      };
    }
    activeTurn.sentWorkspaceContext = needsWorkspaceContext;
    const acceptance = Promise.withResolvers<{ sessionId: string; turnId: string }>();
    let dispatched = false;
    let observeQuota: AcpPromptQuotaObserver | undefined;
    const promptRequest = this.requestPromptWithTerminalGuard({
      protocolSessionId,
      prompt,
      sessionId: params.sessionId,
      turnId,
      agentInstructions: params.agentInstructions?.trim(),
      readAgentMemory: params.readAgentMemory,
      isCompactCommand,
      onDispatch: () => {
        if (activeTurn.deferredGrokUpdates?.length || this.grokPrompts.get(params.sessionId)?.awaited.size) {
          throw new ThreadTurnQueueDispatchBusy("A native Grok turn won admission during prompt preparation.");
        }
        observeQuota = this.options.observePromptQuota?.(params.sessionId);
        const receivedAt = this.now();
        this.normalizerFor(params.sessionId).recordUserPrompt({
          sessionId: params.sessionId,
          prompt: params.prompt,
          parts: params.parts,
          turnId,
          receivedAt,
          waitingForAgent: true,
        });
        this.schedules.get(params.sessionId)?.beginPrompt();
        this.options.onTurnStarted?.({ sessionId: params.sessionId, turnId });
        this.appendHistoryUpdate(params.sessionId, receivedAt, {
          kind: "pwragent_user_prompt",
          reviewContextInjected: false,
          prompt: params.prompt,
          ...(params.parts?.length ? { parts: params.parts } : {}),
          turnId,
          waitingForAgent: true,
        });
        if (!needsWorkspaceContext) this.markSessionHasConversationHistory(params.sessionId, receivedAt);
        dispatched = true;
        activeTurn.promptDispatched = true;
        const accepted = { sessionId: params.sessionId, turnId };
        if (params.publishStarted) {
          // An older usage or metadata listener can be waiting for this start.
          // Publish independently, and order subsequent frames behind it.
          const started = Promise.resolve().then(params.publishStarted).catch((error: unknown) => {
            acpClientLog.warn("Could not publish dispatched ACP turn start", { turnId, error: String(error) });
          });
          void this.enqueueSessionNotification(params.sessionId, () => started);
          acceptance.resolve(started.then(() => accepted));
        } else {
          acceptance.resolve(accepted);
        }
      },
    });
    this.observeActiveTurnPrompt({
      sessionId: params.sessionId,
      activeTurn,
      generation: activeTurn.promptGeneration,
      promptPromise: promptRequest,
      observeQuota: (signal) => observeQuota?.(signal),
      isDispatched: () => dispatched,
      rejectPreDispatch: (error) => {
        acceptance.reject(error);
      },
    });
    return acceptance.promise;
  }

  private observeActiveTurnPrompt(params: {
    sessionId: string;
    activeTurn: AcpActiveTurn;
    generation: number;
    promptPromise: Promise<unknown>;
    observeQuota?: AcpPromptQuotaObserver;
    isDispatched?: () => boolean;
    rejectPreDispatch?: (error: unknown) => void;
  }): void {
    const { sessionId, activeTurn, generation, promptPromise, observeQuota } = params;
    let failedPromptUsage: AcpUsageEnvelope | undefined;
    void promptPromise
      .then(async (result) => {
        if (params.isDispatched && !params.isDispatched()) {
          throw new Error("The ACP prompt was cancelled before it was sent.");
        }
        if (
          this.activeTurns.get(sessionId) !== activeTurn
          || activeTurn.promptGeneration !== generation
        ) {
          return;
        }
        let cancelled = promptWasCancelled(result) || Boolean(activeTurn.cancelDelivery && activeTurn.executor?.error);
        if (cancelled) this.schedules.get(params.sessionId)?.cancelPrompt();
        if (activeTurn.pendingSteerHandoff) {
          const handoff = activeTurn.pendingSteerHandoff;
          if (!cancelled && !activeTurn.terminalResponseGraceStarted && isAntigravityPromptEndTurn(result)) {
            // Natural completion and a handoff can have the same response.
            // Adopt synchronously before applying the replacement's first update.
            handoff.confirm = () => {
              activeTurn.pendingSteerHandoff = undefined;
              activeTurn.accumulatedPromptUsage = mergeAcpPromptResultUsage(
                activeTurn.accumulatedPromptUsage,
                readAcpPromptResultUsage(result, this.options.backendId),
              );
              activeTurn.promptGeneration = handoff.nextGeneration;
              handoff.accept();
            };
            // The old RPC has already resolved. Keep the warning deadline
            // live until the replacement actually takes ownership.
            const outgoingError = activeTurn.executor?.error;
            const ready = activeTurn.executor
              ? await Promise.race([handoff.replacementReady, activeTurn.executor.expired])
              : await handoff.replacementReady;
            const warning = activeTurn.executor?.error;
            // Read Stop first. Rejecting the handoff can send its own cancel.
            cancelled = Boolean(warning && activeTurn.cancelDelivery);
            if (warning && activeTurn.pendingSteerHandoff === handoff
              && (ready === "expired" || warning !== outgoingError)) {
              activeTurn.pendingSteerHandoff = undefined;
              // The replacement was dispatched. A diagnostic cannot prove it
              // was refused, so hold the message for review instead of resending.
              handoff.reject(warning);
            } else if (ready === true) {
              if (
                !this.disposed
                && this.activeTurns.get(sessionId) === activeTurn
                && activeTurn.promptGeneration === generation
                && activeTurn.pendingSteerHandoff === handoff
              ) {
                handoff.confirm();
                // The replacement settled without an update, so the warning
                // is still the last thing this turn reported.
                if (activeTurn.executor) activeTurn.executor.error = warning;
              }
              return;
            }
            if (
              this.disposed
              || this.activeTurns.get(sessionId) !== activeTurn
              || activeTurn.promptGeneration !== generation
            ) {
              return;
            }
            if (cancelled) this.schedules.get(sessionId)?.cancelPrompt();
          } else {
            activeTurn.pendingSteerHandoff = undefined;
            handoff.reject(
              activeTurn.executor?.error ?? new Error(cancelled
                ? "The active Antigravity turn was cancelled before steering was accepted"
                : "The active Antigravity turn finished before steering was accepted"),
            );
          }
        }
        const openCodeSteerResults: unknown[] = [];
        while (activeTurn.pendingOpenCodeSteerPrompts?.size) {
          const batch = [...activeTurn.pendingOpenCodeSteerPrompts];
          const settled = await Promise.all(batch);
          if (
            this.disposed
            || this.activeTurns.get(sessionId) !== activeTurn
            || activeTurn.promptGeneration !== generation
          ) {
            return;
          }
          for (const outcome of settled) {
            if (!outcome.ok) {
              if (!outcome.handledDirectly && activeTurn.openCodeSteerFailure === undefined) {
                activeTurn.openCodeSteerFailure = outcome.error;
              }
            } else {
              openCodeSteerResults.push(outcome.result);
            }
          }
        }
        const promptUsage = mergeAcpPromptResultUsage(
          activeTurn.accumulatedPromptUsage,
          readAcpPromptResultUsage(result, this.options.backendId),
        );
        if (activeTurn.openCodeSteerFailure !== undefined) {
          failedPromptUsage = promptUsage
            ? readAcpPromptResultUsageEnvelope({ usage: promptUsage }, this.options.backendId)
            : undefined;
          throw activeTurn.openCodeSteerFailure;
        }
        const responseError = activeTurn.openCodeProviderError
          ?? (cancelled ? undefined : this.promptResponseError(sessionId, result))
          ?? openCodeSteerResults.reduce<Error | undefined>(
            (first, steerResult) => first ?? this.promptResponseError(sessionId, steerResult),
            undefined,
          );
        if (responseError) {
          failedPromptUsage = promptUsage
            ? readAcpPromptResultUsageEnvelope({ usage: promptUsage }, this.options.backendId)
            : undefined;
          throw responseError;
        }
        const receivedAt = this.now();
        // A completed `/compact` command summarizes earlier turns (including
        // any prior instruction block) even when the token drop is under 50%.
        // Cancelled compactions leave history intact. Fold clearing the digest
        // into finishTrackedTurn's idle write so no extra SQLite commit occurs.
        const clearAgentInstructionsDigest = !cancelled && Boolean(activeTurn.isCompactCommand);
        const compactUsage = activeTurn.compactUsage?.pending;
        if (compactUsage) {
          void this.notifySessionUpdate({ ...compactUsage, contextUsageSource: "compaction" });
        }
        if (clearAgentInstructionsDigest) {
          activeTurn.compacted = true;
        }
        // A prompt that session/cancel stopped settles normally, with
        // stopReason cancelled. Carry that through, so the transcript and
        // the terminal event say the turn was interrupted, not completed.
        const finished = this.finishTrackedTurn(
          sessionId,
          receivedAt,
          {
            status: cancelled ? "interrupted" : "completed",
            workspaceContextDelivered: !cancelled && activeTurn.sentWorkspaceContext,
            clearAgentInstructionsDigest,
            acceptAgentInstructions: !cancelled,
          },
        );
        if (!cancelled) {
          observeQuota?.({ text: finished.assistantText });
        }
        this.appendHistoryUpdate(sessionId, receivedAt, {
          kind: "turn_finished",
          ...(finished.turnId ? { turnId: finished.turnId } : {}),
          outputText: finished.assistantText,
          ...(cancelled ? { stopReason: "cancelled" } : {}),
          ...(promptUsage ? { usage: promptUsage } : {}),
        });
        void this.notifySessionUpdate({
          ...(finished.completedAssistantMessage
            ? { completedAssistantMessage: finished.completedAssistantMessage }
            : {}),
          ...(finished.completedReasoning
            ? { completedReasoning: finished.completedReasoning }
            : {}),
          sessionId,
          ...(clearAgentInstructionsDigest && compactUsage ? { completedAcpCompactionRequest: true } : {}),
          replay: finished.replay,
          turnId: finished.turnId,
          update: {
            kind: "turn_finished",
            outputText: finished.assistantText,
            ...(cancelled ? { stopReason: "cancelled" } : {}),
            ...(promptUsage ? { usage: promptUsage } : {}),
          },
        });
        this.drainDeferredGrokUpdates(activeTurn);
      })
      .catch(async (error) => {
        if (params.isDispatched && !params.isDispatched()) {
          if (this.activeTurns.get(sessionId) === activeTurn) {
            if (activeTurn.terminalResponseGraceTimer) {
              clearTimeout(activeTurn.terminalResponseGraceTimer);
              activeTurn.terminalResponseGraceTimer = undefined;
            }
            activeTurn.executor?.pause();
            this.activeTurns.delete(sessionId);
            this.resolveReadyTransfer(sessionId);
            if (!this.disposed) {
              this.touchSession(sessionId);
              this.updateSessionStatus(sessionId, "idle");
            }
          }
          this.drainDeferredGrokUpdates(activeTurn);
          params.rejectPreDispatch?.(error);
          return;
        }
        if (
          this.activeTurns.get(sessionId) !== activeTurn
          || activeTurn.promptGeneration !== generation
        ) {
          return;
        }
        if (activeTurn.pendingSteerHandoff) {
          const handoff = activeTurn.pendingSteerHandoff;
          activeTurn.pendingSteerHandoff = undefined;
          handoff.reject(error);
        }
        const hasPendingOpenCodeSteers = (activeTurn.pendingOpenCodeSteerPrompts?.size ?? 0) > 0;
        if (promptMayStillBeRunning(error) || hasPendingOpenCodeSteers) {
          // The agent never answered this prompt (or a concurrent OpenCode steer
          // prompt is still in flight), so it may still be working and asking for
          // approvals. Cancel it while the turn is still tracked: no new prompt
          // can start until then, so the cancel cannot reach the next turn.
          await this.cancelSessionOperation(sessionId).catch(
            () => undefined,
          );
          if (
            this.activeTurns.get(sessionId) !== activeTurn
            || activeTurn.promptGeneration !== generation
          ) {
            return;
          }
          if (error instanceof AntigravityExecutorError) this.schedules.get(sessionId)?.cancelPrompt();
        }
        while (activeTurn.pendingOpenCodeSteerPrompts?.size) {
          const batch = [...activeTurn.pendingOpenCodeSteerPrompts];
          await Promise.race([
            Promise.allSettled(batch),
            new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
          ]);
          if (
            this.activeTurns.get(sessionId) !== activeTurn
            || activeTurn.promptGeneration !== generation
          ) {
            return;
          }
          if (batch.some((pending) => activeTurn.pendingOpenCodeSteerPrompts?.has(pending))) {
            break;
          }
        }
        const quotaHeldUntil = observeQuota?.({ error });
        const finished = this.finishTrackedTurn(sessionId, this.now());
        this.recordPromptFailure(sessionId, activeTurn.turnId, error);
        const errorUsage = failedPromptUsage ?? (
          activeTurn.accumulatedPromptUsage
            ? readAcpPromptResultUsageEnvelope(
                { usage: activeTurn.accumulatedPromptUsage },
                this.options.backendId,
              )
            : undefined
        );
        const delivery = this.enqueueSessionNotification(sessionId, () =>
          this.options.onPromptError?.({
            ...(finished.completedAssistantMessage
              ? { completedAssistantMessage: finished.completedAssistantMessage }
              : {}),
            ...(finished.completedReasoning
              ? { completedReasoning: finished.completedReasoning }
              : {}),
            sessionId,
            turnId: activeTurn.turnId,
            error,
            quotaHeldUntil,
            ...(errorUsage ? { usage: errorUsage } : {}),
          }),
        );
        this.drainDeferredGrokUpdates(activeTurn);
        await delivery;
      });
  }

  private drainDeferredGrokUpdates(turn: AcpActiveTurn, duringTeardown = false): void {
    const updates = turn.deferredGrokUpdates;
    if (!updates) return;
    turn.deferredGrokUpdates = undefined;
    if (!duringTeardown && (this.disposed || this.disconnected)) return;
    for (const params of updates) this.applySessionUpdate(params);
  }

  async cancelSession(sessionId: string, expectedTurnId?: string): Promise<void> {
    const target = this.activeTurns.get(sessionId);
    if (target?.grokTerminalDeferred || (expectedTurnId && target?.turnId !== expectedTurnId)) {
      throw new GrokTurnTargetChanged("cancellation", target?.grokTerminalDeferred ? undefined : target?.turnId);
    }
    await this.withOperation(
      async () => await this.cancelSessionOperation(sessionId),
      sessionId,
    );
  }

  private async cancelSessionOperation(sessionId: string): Promise<void> {
    const turn = this.activeTurns.get(sessionId);
    const cancelBeforePrompt = turn?.cancelBeforePrompt;
    if (cancelBeforePrompt) {
      this.promptPermissionScope(sessionId).abort();
      cancelBeforePrompt();
      return;
    }
    if (!this.options.transport.notify) {
      throw new Error("ACP transport does not support notifications");
    }
    if (turn?.cancelDelivery) return await turn.cancelDelivery;
    const permissions = turn ? this.promptPermissionScope(sessionId) : undefined;
    // Close permission admission before the transport can dispatch another
    // request. The old prompt stays tracked until its response arrives.
    permissions?.abort();
    try {
      const delivery = this.options.transport.notify("session/cancel", {
        sessionId: this.protocolSessionIdFor(sessionId),
      });
      if (turn) turn.cancelDelivery = delivery;
      await delivery;
      // This write ends visible work. Only the prompt response can confirm
      // cancellation, since an ordinary end_turn can race the write.
      if (turn) turn.cancelDelivered = true;
    } catch (error) {
      if (turn && this.activeTurns.get(sessionId) === turn) {
        turn.cancelDelivery = undefined;
        this.promptPermissionScopes.delete(sessionId);
      }
      throw error;
    }
  }

  private promptPermissionScope(sessionId: string): AbortController {
    let scope = this.promptPermissionScopes.get(sessionId);
    if (!scope) {
      scope = new AbortController();
      this.promptPermissionScopes.set(sessionId, scope);
    }
    return scope;
  }

  async sendControlPrompt(params: {
    sessionId: string;
    prompt: string;
  }): Promise<{
    text: string;
    model?: string;
    tokenUsage?: AcpSuppressedControlPrompt["tokenUsage"];
  }> {
    return await this.withOperation(
      async () => await this.sendControlPromptOperation(params),
      params.sessionId,
    );
  }

  private async sendControlPromptOperation(params: {
    sessionId: string;
    prompt: string;
  }): Promise<{
    text: string;
    model?: string;
    tokenUsage?: AcpSuppressedControlPrompt["tokenUsage"];
  }> {
    const reload = this.reloadBeforeRequest(params.sessionId);
    if (reload) await reload;
    this.assertPromptAccess(params.sessionId);
    const observeQuota = this.options.observePromptQuota?.(params.sessionId);
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    const selectedModel = readAcpSelectedModel(
      this.options.store.getSession(this.options.backendId, params.sessionId)
        ?.acpRuntime,
    );
    const executor = this.options.backendId === "acp:antigravity"
      ? new AntigravityExecutorWatch(this.options.scheduleExecutorExpiry) : undefined;
    const suppression: AcpSuppressedControlPrompt = {
      executor,
      reply: new AcpAssistantReply(),
      ...(selectedModel ? { model: selectedModel } : {}),
    };
    this.suppressedControlPromptSessions.set(protocolSessionId, suppression);
    let prompt: Promise<unknown> | undefined;
    try {
      prompt = this.options.transport.request(
        "session/prompt",
        {
          sessionId: protocolSessionId,
          prompt: textPrompt(params.prompt),
        },
        ACP_CONTROL_PROMPT_REQUEST_TIMEOUT_MS,
      );
      const result = await (executor ? executor.guard(prompt) : prompt);
      const promptUsage = readAcpPromptResultUsageEnvelope(
        result,
        this.options.backendId,
      );
      if (promptUsage) {
        suppression.tokenUsage = foldAcpTurnUsage(
          suppression.tokenUsage,
          promptUsage,
        );
        suppression.model = promptUsage.model ?? suppression.model;
      }
      const text = suppression.reply.text.trim() || suppression.fallbackOutputText?.trim() || "";
      if (!promptWasCancelled(result)) {
        const error = executor?.error ?? acpAssistantTextError(this.options.backendId, suppression.reply.finalMessage || text);
        if (error) throw error;
        observeQuota?.({ text });
      }
      return {
        text,
        ...(suppression.model ? { model: suppression.model } : {}),
        ...(suppression.tokenUsage
          ? { tokenUsage: suppression.tokenUsage }
          : {}),
      };
    } catch (error) {
      if (executor && prompt && promptMayStillBeRunning(error)) {
        // Keep late updates private and the operation busy while cancellation
        // drains. Neither a blocked write nor a lost reply may strand the owner.
        executor.pause();
        suppression.executor = undefined;
        const cancel = this.options.transport.notify?.("session/cancel", { sessionId: protocolSessionId });
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.allSettled([cancel, prompt]),
            new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      observeQuota?.({ error });
      throw error;
    } finally {
      executor?.pause();
      if (this.suppressedControlPromptSessions.get(protocolSessionId) === suppression) {
        this.suppressedControlPromptSessions.delete(protocolSessionId);
      }
    }
  }

  async setRuntimeOption(params: AcpRuntimeOptionWrite): Promise<BackendAcpSessionRuntimeState | undefined> {
    return await this.withOperation(
      async () => await this.setRuntimeOptionOperation(params),
      params.sessionId,
    );
  }

  private async setRuntimeOptionOperation(params: AcpRuntimeOptionWrite): Promise<BackendAcpSessionRuntimeState | undefined> {
    if (params.antigravityModeSession) {
      await this.ensureSessionOperation(params.antigravityModeSession, { antigravityModeSelection: params.value });
      const current = this.options.store.getSession(this.options.backendId, params.sessionId)?.acpRuntime;
      if (current?.configValues?.[params.optionId] === params.value) return current;
    }
    const reload = this.reloadBeforeRequest(params.sessionId);
    if (reload) await reload;
    const protocolSessionId = this.protocolSessionIdFor(params.sessionId);
    const value = params.sessionStartMode
      ? this.sessionStartModeValue(protocolSessionId, params)
      : params.value;
    if (value === undefined) {
      return this.recordUnwrittenSessionStartMode(protocolSessionId, params);
    }
    const write = await this.setRuntimeOptionOnTransport({
      protocolSessionId,
      source: params.source,
      optionId: params.optionId,
      value,
      reasoningEffort: params.reasoningEffort,
    });
    if (write.unofferedThoughtLevel) {
      const refused =
        params.source === "configOption"
        && params.rejectUnofferedThoughtLevel === true;
      // Debug, not info: a composer effort the model does not offer is
      // retried by every turn start, so this can repeat once per turn.
      acpClientLog.debug(
        refused
          ? "refused a thought level the session's model does not offer"
          : "skipped a thought level the session's model does not offer",
        {
          backendId: this.options.backendId,
          source: params.source,
          value:
            params.source === "configOption"
              ? value
              : params.reasoningEffort,
        },
      );
      if (refused) {
        // The refusal the agent would have sent, without the round trip.
        throw new Error(
          `The session's model does not offer "${value}" for ${params.optionId}`,
        );
      }
      if (params.source === "configOption") {
        return this.options.store.getSession(
          this.options.backendId,
          params.sessionId,
        )?.acpRuntime;
      }
    }
    const result = write.result;
    if (params.antigravityModeSession) this.assertAntigravityModeConfirmed(result, value, "apply");
    const reasoningEffort = write.unofferedThoughtLevel
      ? undefined
      : params.reasoningEffort;
    const now = this.now();
    const runtimeCapabilities = this.captureRuntimeCapabilities({
      source: "session-load",
      result,
      privateMode: this.isHiddenAntigravitySession(params.sessionId),
    });
    const responseRuntimeState = this.runtimeStateFromResponse(result, now);
    const modelConfigOption = this.runtimeConfigOption("model");
    const thoughtLevelConfigOption = this.runtimeConfigOption("thought_level");
    const requestedRuntimeState: BackendAcpSessionRuntimeState =
      params.source === "configOption"
        ? {
            configValues: { [params.optionId]: value },
            ...(this.isRuntimeModeConfigOption(params.optionId)
              ? { currentModeId: value }
              : {}),
            updatedAt: now,
          }
        : params.source === "mode"
          ? {
              currentModeId: value,
              updatedAt: now,
            }
          : {
              currentModelId: value,
              ...(modelConfigOption
                ? {
                    configValues: {
                      [modelConfigOption.id]: value,
                      ...(reasoningEffort && thoughtLevelConfigOption
                        ? {
                            [thoughtLevelConfigOption.id]: reasoningEffort,
                          }
                        : {}),
                    },
                  }
                : {}),
              reasoningEffort:
                responseRuntimeState?.reasoningEffort ??
                reasoningEffort,
              updatedAt: now,
            };
    // Some agents acknowledge a write with an empty reply. Keep the requested
    // fields as fallback, but never overwrite reported access on a restricted start.
    const runtimeState = params.verifyStartAccess && responseRuntimeState
      ? mergeAcpRuntimeState(requestedRuntimeState, responseRuntimeState)
      : mergeAcpRuntimeState(responseRuntimeState, requestedRuntimeState);
    this.updateSessionRuntimeState(params.sessionId, runtimeState);
    this.notifyRuntimeCapabilities(result, {
      sessionId: params.sessionId,
      runtimeCapabilities,
      runtimeState,
    });
    return runtimeState;
  }

  private rememberSessionModeMenu(protocolSessionId: string, result: unknown): void {
    const runtime = normalizeAcpRuntimeCapabilities({
      value: result,
      now: this.now(),
      source: "session-load",
    });
    this.sessionModeMenus.set(protocolSessionId, {
      ...(runtime?.modes ? { modes: runtime.modes } : {}),
      configOptions:
        runtime?.configOptions?.filter((option) => option.category === "mode") ?? [],
    });
  }

  /**
   * The mode a session start writes for `params.value`, by the menu that
   * session's own start reply listed; undefined writes none. Antigravity
   * 1.5.15 refuses a mode the session does not list with -32602
   * `Unknown mode: <id>`, through session/set_mode and its `mode` option alike.
   */
  private sessionStartModeValue(
    protocolSessionId: string,
    params: AcpRuntimeOptionWrite,
  ): string | undefined {
    const menu = this.sessionModeMenus.get(protocolSessionId);
    // No start reply was seen for this session, so the agent decides.
    if (!menu) return params.value;
    const offered = params.source === "mode"
      ? menu.modes?.availableModes.map((mode) => mode.id) ?? []
      : menu.configOptions
        .find((option) => option.id === params.optionId)
        ?.values.map((value) => value.value) ?? [];
    const value = acpSessionStartMode(params.value, offered);
    if (value !== params.value) {
      acpClientLog.info("the session does not offer the requested start mode", {
        backendId: this.options.backendId,
        optionId: params.optionId,
        requested: params.value,
        applied: value ?? null,
      });
    }
    return value;
  }

  /**
   * Records the mode a session kept when its start wrote none. session/new
   * stored the requested mode beside the reply's, and a reply without a mode
   * menu left the requested one standing.
   */
  private recordUnwrittenSessionStartMode(
    protocolSessionId: string,
    params: AcpRuntimeOptionWrite,
  ): BackendAcpSessionRuntimeState | undefined {
    const metadata = this.options.store.getSession(this.options.backendId, params.sessionId);
    if (!metadata) return undefined;
    const menu = this.sessionModeMenus.get(protocolSessionId);
    const kept = params.source === "mode"
      ? menu?.modes?.currentModeId
      : menu?.configOptions.find((option) => option.id === params.optionId)?.currentValue;
    const { currentModeId, ...withoutMode } = metadata.acpRuntime ?? {};
    // Every mode selector but Grok's permission config mirrors currentModeId.
    const modeId = params.source === "mode" || params.optionId !== ACP_PERMISSION_MODE_OPTION_ID
      ? kept
      : currentModeId;
    const configValues = Object.fromEntries(
      Object.entries(withoutMode.configValues ?? {}).filter(([id]) =>
        params.source !== "configOption" || id !== params.optionId),
    );
    if (params.source === "configOption" && kept !== undefined) {
      configValues[params.optionId] = kept;
    }
    const runtime: BackendAcpSessionRuntimeState = {
      ...withoutMode,
      configValues,
      ...(modeId !== undefined ? { currentModeId: modeId } : {}),
      updatedAt: this.now(),
    };
    this.options.store.upsertSession({ ...metadata, acpRuntime: runtime });
    return runtime;
  }

  private isRuntimeModeConfigOption(optionId: string): boolean {
    return findAcpMirroredModeConfigOption(this.runtimeCapabilities)?.id === optionId;
  }

  private runtimeConfigOption(
    category: string,
  ): BackendAcpRuntimeConfigOption | undefined {
    return this.runtimeCapabilities?.configOptions?.find(
      (option) => option.category === category,
    );
  }

  private runtimeStateFromResponse(result: unknown, now: number) {
    const state = acpSessionRuntimeStateFromResponse(result, now, this.options.backendId === "acp:antigravity");
    if (
      state
      && this.options.backendId === "acp:antigravity"
      && state.currentModeId === undefined
      && state.configValues?.mode
    ) {
      return {
        ...state,
        currentModeId: state.configValues.mode,
      };
    }
    return state;
  }

  private async setRuntimeOptionOnTransport(params: {
    protocolSessionId: string;
    source: BackendAcpRuntimeOptionSource;
    optionId: string;
    value: string;
    reasoningEffort?: string;
  }): Promise<{
    result: unknown;
    /** A thought level went unwritten: the session's model does not offer it. */
    unofferedThoughtLevel?: true;
  }> {
    if (params.source === "configOption") {
      if (
        !this.sessionOffersConfigValue(
          params.protocolSessionId,
          params.optionId,
          params.value,
        )
      ) {
        return { result: undefined, unofferedThoughtLevel: true };
      }
      return {
        result: await this.requestSessionOption(
          params.protocolSessionId,
          "session/set_config_option",
          {
            sessionId: params.protocolSessionId,
            configId: params.optionId,
            value: params.value,
          },
        ),
      };
    }

    if (params.source === "mode") {
      return {
        result: await this.requestSessionOption(
          params.protocolSessionId,
          "session/set_mode",
          {
            sessionId: params.protocolSessionId,
            modeId: params.value,
          },
        ),
      };
    }

    const modelConfigOption = this.runtimeConfigOption("model");
    if (modelConfigOption) {
      const result = await this.requestSessionOption(
        params.protocolSessionId,
        "session/set_config_option",
        {
          sessionId: params.protocolSessionId,
          configId: modelConfigOption.id,
          value: params.value,
        },
      );
      const thoughtLevelConfigOption =
        this.runtimeConfigOption("thought_level");
      if (!params.reasoningEffort || !thoughtLevelConfigOption) {
        return { result };
      }
      // The model write can change which thought levels exist, and its reply
      // is the new model's menu. The level may have been chosen for another
      // model, as when a review child re-selects its parent's model.
      if (
        !this.sessionOffersConfigValue(
          params.protocolSessionId,
          thoughtLevelConfigOption.id,
          params.reasoningEffort,
        )
      ) {
        return { result, unofferedThoughtLevel: true };
      }
      return {
        result: await this.requestSessionOption(
          params.protocolSessionId,
          "session/set_config_option",
          {
            sessionId: params.protocolSessionId,
            configId: thoughtLevelConfigOption.id,
            value: params.reasoningEffort,
          },
        ),
      };
    }

    return {
      result: await this.requestSessionOption(
        params.protocolSessionId,
        "session/set_model",
        {
          sessionId: params.protocolSessionId,
          modelId: params.value,
          ...(params.reasoningEffort
            ? { _meta: { reasoningEffort: params.reasoningEffort } }
            : {}),
        },
      ),
    };
  }

  private async requestSessionOption(
    protocolSessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    let result: unknown;
    try {
      result = await this.options.transport.request(method, params);
    } catch (error) {
      if (this.options.backendId === "acp:antigravity"
        && (method === "session/set_model" || (method === "session/set_config_option"
          && params.configId === this.runtimeConfigOption("model")?.id))
        && /\b(?:unknown|unrecognized|unsupported|invalid) model(?:[_ -]?id)?\b|\bmodel(?:[_ -]?id)?\b[^\n]{0,120}\b(?:unknown|unavailable|not found|not available|not supported)\b/i.test(String(error))) {
        this.options.onUnknownModel?.();
      }
      throw error;
    }
    this.rememberSessionConfigOptions(protocolSessionId, result);
    return result;
  }

  // A reply without the menu leaves it unknown rather than stale, and an
  // unknown menu leaves the decision to the agent.
  private rememberSessionConfigOptions(
    protocolSessionId: string,
    result: unknown,
  ): void {
    const configOptions = normalizeAcpRuntimeCapabilities({
      value: result,
      now: this.now(),
      source: "session-load",
    })?.configOptions;
    if (configOptions) {
      this.sessionConfigOptions.set(protocolSessionId, configOptions);
    } else {
      this.sessionConfigOptions.delete(protocolSessionId);
    }
  }

  /** False only when a model write would drop `level` for this session: its
   *  own latest reply reported a thought-level menu without it. */
  offersThoughtLevel(sessionId: string, level: string): boolean {
    const thoughtLevelConfigOption = this.runtimeConfigOption("thought_level");
    return (
      !thoughtLevelConfigOption
      || this.sessionOffersConfigValue(
        this.protocolSessionIdFor(sessionId),
        thoughtLevelConfigOption.id,
        level,
      )
    );
  }

  /** False only for a thought level this session's current model does not
   *  offer, by the menu its own latest reply reported. */
  private sessionOffersConfigValue(
    protocolSessionId: string,
    optionId: string,
    value: string,
  ): boolean {
    const option = this.sessionConfigOptions
      .get(protocolSessionId)
      ?.find((candidate) => candidate.id === optionId);
    return (
      option?.category !== "thought_level"
      || option.values.some((candidate) => candidate.value === value)
    );
  }

  readLastTurnError(sessionId: string) {
    return this.normalizers.get(sessionId)?.readLastTurnError();
  }

  hasActiveAntigravityWorker(sessionId: string, id: string): boolean {
    if (this.disposed || this.disconnected || this.idleClosedSessions.get(sessionId)?.closeConfirmed) return false;
    return this.normalizers.get(sessionId)?.hasActiveAntigravityWorker(id) ?? false;
  }

  antigravityLaunchLink(sessionId: string, launch: string, role: string): string | undefined {
    return this.normalizers.get(sessionId)?.antigravityLaunchLink(launch, role);
  }

  readReplay(sessionId: string): AppServerThreadReplay {
    const replay = this.normalizerFor(sessionId).replay();
    // Stop ends the visible turn as soon as session/cancel is sent. Keep
    // tracking the wire prompt so its final tool updates and usage still land.
    return this.activeTurns.get(sessionId)?.cancelDelivered
      ? { ...replay, threadStatus: "idle" }
      : replay;
  }

  readReplayRevision(sessionId: string): AcpClientReplayRevision {
    const normalizer = this.normalizers.get(sessionId);
    return {
      clientInstanceId: this.clientInstanceId,
      sessionGeneration: this.sessionNormalizerGenerations.get(sessionId) ?? 0,
      normalizerRevision: normalizer?.revision ?? 0,
      cancelDelivered: Boolean(this.activeTurns.get(sessionId)?.cancelDelivered),
      loading: this.sessionLoadsInFlight.has(sessionId),
    };
  }

  /**
   * True while a session/load or resume is in flight for this session.
   * Mid-load, the in-memory normalizer only holds partial replay data.
   */
  isSessionLoading(sessionId: string): boolean {
    return this.sessionLoadsInFlight.has(sessionId);
  }

  /**
   * Settles once no session/load or resume of this session is in flight.
   * Mid-load, the normalizer holds only the part of the transcript replayed
   * so far.
   */
  async waitForSessionLoad(sessionId: string): Promise<void> {
    let inFlight = this.sessionLoadsInFlight.get(sessionId);
    while (inFlight) {
      await inFlight.catch(() => undefined);
      inFlight = this.sessionLoadsInFlight.get(sessionId);
    }
  }

  didSessionLoadReplayHistory(sessionId: string): boolean {
    return this.sessionLoadReplays.has(this.protocolSessionIdFor(sessionId));
  }

  private applyOpenCodeSessionSignal(params: Record<string, unknown>): void {
    const protocolSessionId = readStringValue(params, "sessionId");
    if (!protocolSessionId || this.disposed || this.disconnected) return;
    const sessionId = this.appSessionIdFor(protocolSessionId);
    const turn = this.activeTurns.get(sessionId);
    if (!turn && (params.kind !== "compacted" || !this.options.store.getSession(this.options.backendId, sessionId))) return;
    if (this.protocolSessionIdFor(sessionId) !== protocolSessionId) return;
    if (params.kind === "compacting") {
      if (turn?.promptDispatched) {
        this.applySessionUpdate({ sessionId: protocolSessionId, update: { kind: "auto_compact_started" } }, true);
      }
      return;
    }
    if (params.kind === "compacted") {
      this.applySessionUpdate({ sessionId: protocolSessionId, update: { kind: "auto_compact_completed" } }, true);
      return;
    }
    if (!turn?.promptDispatched || turn.openCodeProviderError || !turn.openCodePromptId
      || params.promptId !== turn.openCodePromptId) return;
    if (params.kind === "retry") {
      // A fresh model request can also start at attempt one. OpenCode's
      // scheduled retry time distinguishes it from a redelivered notice.
      if (typeof params.next === "number" && Number.isSafeInteger(params.next)
        && typeof params.attempt === "number" && Number.isSafeInteger(params.attempt)) {
        const retries = turn.openCodeRetrySignals ??= new Set();
        const key = `${params.attempt}:${params.next}`;
        if (retries.has(key)) return;
        if (retries.size === 32) {
          const oldest = retries.values().next().value;
          if (oldest !== undefined) retries.delete(oldest);
        }
        retries.add(key);
      }
      this.applySessionUpdate({
        sessionId: protocolSessionId,
        update: {
          kind: "retry_state",
          attempt: params.attempt,
          reason: params.reason === "free-usage-limit"
            ? "OpenCode reported that the model's free usage limit was reached."
            : "OpenCode is retrying the model request.",
        },
      });
      return;
    }
    if (params.kind !== "failure") return;
    let message: string;
    switch (params.reason) {
      case "free-usage-limit":
        message = "OpenCode reported that the model's free usage limit was reached.";
        break;
      case "rate-limit":
        message = "OpenCode reported a provider rate limit.";
        break;
      case "provider-auth":
        message = "OpenCode reported that the provider rejected authentication or access.";
        break;
      case "provider-request":
        message = "OpenCode reported that the provider request failed.";
        break;
      default:
        return;
    }
    turn.openCodeProviderError = new Error(message);
    turn.onTerminalUpdate?.(turn.openCodeProviderError);
  }

  private applySessionUpdate(params: Record<string, unknown>, openCodeLiveCompaction = false): void {
    const protocolSessionId =
      typeof params.sessionId === "string" ? params.sessionId : undefined;
    let update = withAcpSessionUpdateEnvelopeMetadata(
      asRecord(params.update),
      asRecord(params._meta),
    );
    if (!protocolSessionId || !update) {
      return;
    }
    const optionUpdateKind = readUpdateKind(update);
    if (
      optionUpdateKind === "config_option_update"
      || optionUpdateKind === "model_changed"
    ) {
      // The agent changed this session's options, possibly on its own. The
      // next reply reports the menu again; until then it is unknown.
      this.sessionConfigOptions.delete(protocolSessionId);
    }
    const suppressedControlPrompt =
      this.suppressedControlPromptSessions.get(protocolSessionId);
    if (suppressedControlPrompt) {
      const updateKind = readUpdateKind(update);
      const text = updateKind === "agent_message_chunk" ? readUpdateText(update) : undefined;
      if (suppressedControlPrompt.executor && !isAcpSessionReplayUpdate(update)) {
        suppressedControlPrompt.executor.observe(updateKind, update, text);
        if (this.pendingPermissionRequests.has(this.appSessionIdFor(protocolSessionId))) {
          suppressedControlPrompt.executor.pause();
        }
      }
      if (text) {
        suppressedControlPrompt.reply.appendHelperChunk(update, text);
      } else if (
        updateKind === "turn_finished" &&
        !suppressedControlPrompt.reply.text
      ) {
        const text = readUpdateText(update);
        if (text) {
          suppressedControlPrompt.fallbackOutputText = text;
        }
      }
      const usage = readAcpUsageEnvelope(update, this.options.backendId);
      if (usage) {
        suppressedControlPrompt.tokenUsage = foldAcpTurnUsage(
          suppressedControlPrompt.tokenUsage,
          usage,
        );
        suppressedControlPrompt.model =
          usage.model ?? suppressedControlPrompt.model;
      }
      return;
    }
    const sessionId = this.appSessionIdFor(protocolSessionId);
    if (optionUpdateKind === "available_commands_update" && this.grokSessionStarts > 0
      && !this.appSessionIdsByAgentSessionId.has(protocolSessionId)
      && !this.options.store.getSession(this.options.backendId, sessionId)) {
      this.grokStartupAdvertisements.set(protocolSessionId, update);
      return;
    }
    const receivedAt = this.now();
    if (this.sessionLastActivityAt.has(sessionId)) this.touchSession(sessionId);
    const activityAt = readAcpUpdateTimestamp(update) ?? receivedAt;
    // The managed plugin emits only live compaction events, even if a load is
    // replaying ordinary ACP frames from the same native session alongside it.
    const loadState = openCodeLiveCompaction ? undefined : this.loadingSessions.get(protocolSessionId);
    if (loadState) loadState.replayedUpdates += 1;
    const isExplicitSessionReplay = isAcpSessionReplayUpdate(update);
    const fromSessionLoad = loadState !== undefined || isExplicitSessionReplay;
    const updateKind = readUpdateKind(update);
    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      const lazy = this.options.backendId === "acp:antigravity" && update.name === "call_mcp_tool";
      const alias = lazy && fromSessionLoad
        ? antigravityReplayAlias(update)
        : this.sessionMcpServers.get(sessionId)?.alias;
      if (lazy) update = flattenAntigravityMcpCall(update, alias) ?? update;
      update = canonicalAntigravityMcpCall(update, alias);
    }
    if (this.dialect.id === "grok" && this.routeGrokPromptUpdate(sessionId, params, update, updateKind, fromSessionLoad, loadState)) return;
    const activeTurn = fromSessionLoad && this.dialect.id === "grok" ? undefined : this.activeTurns.get(sessionId);
    const liveExecutor = fromSessionLoad ? undefined : activeTurn?.executor;
    const executorChunk = liveExecutor && updateKind === "agent_message_chunk" ? readUpdateText(update) : undefined;
    const confirmsSteer = liveExecutor?.observe(updateKind, update, executorChunk) ?? true;
    if (liveExecutor && this.pendingPermissionRequests.has(sessionId)) liveExecutor.pause();
    if (!fromSessionLoad && confirmsSteer && (
      updateKind === "agent_message_chunk"
      || updateKind === "agent_thought_chunk"
      || updateKind === "tool_call"
    )) {
      activeTurn?.pendingSteerHandoff?.confirm?.();
      // The replacement's watch must know this message has already started.
      if (executorChunk && activeTurn?.executor !== liveExecutor) {
        activeTurn?.executor?.append(update.messageId ?? update.message_id, executorChunk);
      }
    }
    if (loadState?.restoringAntigravityMode
      && (updateKind === "current_mode_update" || updateKind === "config_option_update")) {
      // Publish the restored mode only after the restore reply confirms it.
      return;
    }
    if (!fromSessionLoad) this.observeNativeBackgroundWork(sessionId, updateKind, update, receivedAt);
    // Only a live update ends the turn. A prompt for an idle-closed session
    // reloads it while the turn is tracked, and session/load replays the
    // earlier turns' terminal updates.
    const v2State = updateKind === "state_update" ? parseAcpV2StateUpdate(update) : undefined;
    if (v2State?.state === "idle" && !fromSessionLoad) {
      const waiter = this.v2PromptWaiters.get(sessionId);
      if (waiter) {
        this.v2PromptWaiters.delete(sessionId);
        if (v2State.error?.message) {
          waiter.reject(new Error(v2State.error.message));
        } else {
          waiter.resolve({
            stopReason: v2State.stopReason ?? "end_turn",
            ...(v2State.usage ? { usage: v2State.usage } : {}),
          });
        }
      }
    }
    if (
      activeTurn
      && !fromSessionLoad
      && (
        updateKind === "turn_finished"
        || updateKind === "turn_completed"
        || v2State?.state === "idle"
      )
    ) {
      activeTurn.onTerminalUpdate?.();
    }
    // A compaction may summarize the instruction block away, so the next
    // prompt carries it again. Grok reports one; Kimi, Qwen and Gemini show
    // it only as a fall in context fill. A compaction replayed by
    // session/load happened before the block was last recorded.
    const standardCompaction =
      updateKind === "compaction_update" ? parseAcpCompactionUpdate(update) : undefined;
    if (
      !fromSessionLoad
      && (
        updateKind === "auto_compact_completed"
        || (standardCompaction?.kind === "compaction_update" && standardCompaction.status === "completed")
        || this.contextFillHalved(sessionId, protocolSessionId, update, updateKind)
      )
    ) {
      if (activeTurn) activeTurn.compacted = true;
      // OpenCode cannot start another prompt until this turn settles. Fold
      // the receipt change into its existing idle write.
      if (!activeTurn || this.options.backendId !== "acp:opencode") {
        this.clearDeliveredPromptInstructions(sessionId);
      }
    }
    if (isProviderTranscriptReplayUpdate(update)) {
      if (loadState) {
        loadState.replayedTranscript = true;
        if (readAcpUpdateTimestamp(update) !== undefined) {
          loadState.lastTimestampedTranscriptAt = Math.max(
            loadState.lastTimestampedTranscriptAt ?? 0,
            activityAt,
          );
        }
      } else if (isExplicitSessionReplay) {
        const existing = this.sessionLoadReplays.get(protocolSessionId);
        this.sessionLoadReplays.set(protocolSessionId, {
          ...(existing ?? {}),
          ...(readAcpUpdateTimestamp(update) !== undefined
            ? {
                lastTimestampedTranscriptAt: Math.max(
                  existing?.lastTimestampedTranscriptAt ?? 0,
                  activityAt,
                ),
              }
            : {}),
        });
      }
    }
    const runtimeState = acpSessionRuntimeStateFromUpdate(update, activityAt);
    if (runtimeState) {
      this.updateSessionRuntimeState(sessionId, runtimeState, {
        touchActivity: !fromSessionLoad,
      });
      void Promise.resolve(
        this.options.onSessionRuntimeStateChange?.({
          ...(fromSessionLoad ? { fromSessionLoad: true } : {}),
          sessionId,
          runtimeState,
        }),
      ).catch(() => undefined);
      return;
    }
    if (loadState?.suppressTranscriptReplay && isTranscriptReplayUpdate(update)) {
      return;
    }
    if (updateKind === "available_commands_update") {
      this.updateSessionAvailableCommands(sessionId, update, activityAt, {
        // Providers refresh command capabilities during and immediately after
        // session/load. Capability metadata is not conversation activity,
        // even when a late notification no longer carries replay provenance.
        touchActivity: false,
      });
    }
    const grokHistory = this.dialect.id === "grok" && fromSessionLoad;
    if (!grokHistory && updateKind === "turn_started") {
      this.updateSessionStatus(sessionId, "active", activityAt, {
        touchActivity: !fromSessionLoad,
      });
    } else if (!grokHistory && (
      (updateKind === "turn_finished" && activeTurn === undefined) ||
      updateKind === "pwragent_turn_failed" ||
      (updateKind === "turn_completed" && activeTurn === undefined)
    )) {
      this.updateSessionStatus(sessionId, "idle", activityAt, {
        touchActivity: !fromSessionLoad,
      });
    }
    const title = this.updateSessionTitleFromAcpUpdate(
      sessionId,
      update,
      activityAt,
      { touchActivity: !fromSessionLoad },
    );
    const historyScope = loadState ?? activeTurn;
    if (!historyScope?.conversationHistoryConfirmed && isConversationHistoryUpdate(update)
      && !(updateKind === "user_message_chunk" && isAcpUserBoilerplateMessage(readUpdateText(update)))) {
      const confirmed = this.markSessionHasConversationHistory(sessionId, activityAt, {
        touchActivity: !fromSessionLoad,
      });
      if (historyScope) historyScope.conversationHistoryConfirmed = confirmed;
    }
    // Historical terminal references belong to provider replay and the rollout
    // overlay. They must never change another turn's live terminal bindings.
    const { update: resolvedUpdate, lateTerminalId } =
      !fromSessionLoad && (updateKind === "tool_call" || updateKind === "tool_call_update" || updateKind === "terminal")
        ? this.bindAndEnrichEmbeddedTerminals(sessionId, update)
        : { update };
    // PwrAgent already saved the original prompt before sending it. The
    // provider echo can contain the index and belongs only in the live filter.
    if (!fromSessionLoad && !(activeTurn?.sentAgentMemory && updateKind === "user_message_chunk")) {
      this.appendHistoryUpdate(sessionId, receivedAt, resolvedUpdate);
    }
    if (lateTerminalId) {
      this.publishEmbeddedTerminalUpdate(sessionId, lateTerminalId, "bind");
    }
    const normalizer = this.normalizerFor(sessionId);
    const previousActiveAssistantId = activeTurn
      ? normalizer.readActiveAssistantMessageId()
      : undefined;
    const previousActiveReasoningId = activeTurn
      ? normalizer.readActiveReasoningId()
      : undefined;
    const loadReplayTimestamp =
      fromSessionLoad && readAcpUpdateTimestamp(resolvedUpdate) === undefined
        ? loadState?.lastTimestampedTranscriptAt
          ?? this.sessionLoadReplays.get(protocolSessionId)?.lastTimestampedTranscriptAt
        : undefined;
    const replay = normalizer.apply({
      sessionId,
      update: resolvedUpdate,
      receivedAt: loadReplayTimestamp ?? receivedAt,
      deferTurnCompletion:
        (updateKind === "turn_finished"
          || updateKind === "turn_completed"
          || v2State?.state === "idle")
        && activeTurn !== undefined,
    } satisfies AcpSessionUpdate);
    const reasoningDelta =
      activeTurn && !fromSessionLoad
        ? normalizer.consumeLastReasoningDelta()
        : undefined;
    const shouldTrackAssistantTextUpdate = updateKind === "agent_message_chunk";
    const text = readUpdateText(update);
    const currentActiveAssistantId = activeTurn
      ? normalizer.readActiveAssistantMessageId()
      : undefined;
    const currentActiveReasoningId = activeTurn
      ? normalizer.readActiveReasoningId()
      : undefined;
    const completedAssistantMessage =
      previousActiveAssistantId && previousActiveAssistantId !== currentActiveAssistantId
        ? normalizer.readMessageEntry(previousActiveAssistantId)
        : undefined;
    const completedReasoning =
      previousActiveReasoningId && previousActiveReasoningId !== currentActiveReasoningId
        ? normalizer.readReasoningEntry(previousActiveReasoningId)
        : undefined;
    // Replay owns message boundaries, including metadata, late tool progress,
    // explicit IDs, and phase changes. A second live-only tracker can split a
    // paragraph that the normalizer correctly keeps together after reload.
    const assistantMessageItemId =
      activeTurn && shouldTrackAssistantTextUpdate && text
        ? currentActiveAssistantId
        : undefined;
    if (activeTurn && updateKind === "agent_message_chunk") {
      if (assistantMessageItemId && text) {
        activeTurn.reply.appendTrackedChunk(assistantMessageItemId, text);
      }
      if (!activeTurn.hasAssistantImage && extractAcpContentImageParts(update.content).length > 0) {
        activeTurn.hasAssistantImage = true;
      }
    } else if (
      activeTurn
      && text
      && (updateKind === "turn_finished" || updateKind === "turn_completed")
    ) {
      // Some ACP agents send the final answer only on the terminal update
      // instead of streaming agent_message_chunk events. Preserve that valid
      // response before the session/prompt result is checked for silence.
      activeTurn.reply.useFallback(text);
    }
    const event: AcpSessionUpdateEvent = {
      vendorTaskActivity: normalizer.consumeVendorTaskActivity(),
      assistantMessageItemId,
      ...(completedAssistantMessage ? { completedAssistantMessage } : {}),
      ...(completedReasoning ? { completedReasoning } : {}),
      ...(reasoningDelta ? { reasoningDelta } : {}),
      ...(fromSessionLoad ? { fromSessionLoad: true } : {}),
      sessionId,
      replay,
      title,
      turnId: activeTurn?.turnId,
      update: resolvedUpdate,
    };
    if (this.options.backendId === "acp:antigravity" && updateKind === "usage_update") {
      if (fromSessionLoad || !activeTurn?.promptDispatched) {
        event.contextUsageSource = "session";
      } else if (typeof update.used === "number" && Number.isFinite(update.used)) {
        const compactUsage = activeTurn.compactUsage ?? activeTurn.pendingSteerHandoff?.compactUsage;
        if (compactUsage) {
          const compactActive = activeTurn.compactUsage === compactUsage
            || activeTurn.pendingSteerHandoff?.confirm !== undefined;
          const previous = compactUsage.pending;
          const previousUsed = typeof previous?.update.used === "number" && Number.isFinite(previous.update.used)
            ? previous.update.used
            : undefined;
          // Only a pending fill recorded after the compact prompt became active
          // can be its summarization call; a pre-handoff ordinary fill buffered
          // before prompt 1 detached must not trigger summary-drop detection.
          const belowSummary = compactActive
            && compactUsage.pendingFromActiveCompact === true
            && previousUsed !== undefined
            && update.used < previousUsed
            && (!compactUsage.followsOrdinaryPrompt
              || compactUsage.baselineUsed === undefined
              || update.used < compactUsage.baselineUsed);
          const halvedFromBaseline = compactActive
            && compactUsage.baselineUsed !== undefined
            && update.used < compactUsage.baselineUsed / 2;
          if (belowSummary || halvedFromBaseline) {
            // Antigravity resumed post-compaction model calls inside the same
            // prompt turn. Confirm any detached steer handoff first so `/compact`
            // precedes the post-compaction fill, flush the summary fill as
            // compaction usage, and clear compacting state immediately.
            if (activeTurn.compactUsage !== compactUsage) {
              activeTurn.pendingSteerHandoff?.confirm?.();
            }
            if (previous) {
              void this.notifySessionUpdate({ ...previous, contextUsageSource: "compaction" });
            }
            activeTurn.compactUsage = undefined;
            activeTurn.isCompactCommand = false;
            activeTurn.compacted = true;
          } else {
            // The ordinary generation can still report its fill around the
            // handoff. Only the last distinct report belongs to the summary.
            if (previous && compactUsage.followsOrdinaryPrompt
              && (previous.update.used !== update.used || previous.update.size !== update.size)) {
              void this.notifySessionUpdate(previous);
            }
            compactUsage.pending = event;
            compactUsage.pendingFromActiveCompact = compactActive;
            return;
          }
        }
      }
    }
    const wakeTerminal = activeTurn?.grokWakeEvents && !fromSessionLoad && updateKind === "turn_completed"
      && update.prompt_id === activeTurn.turnId;
    if (wakeTerminal) activeTurn.grokTerminalDeferred = { reason: update.stop_reason };
    void this.notifySessionUpdate(event);
    if (wakeTerminal && !activeTurn.pendingGrokSteers && this.activeTurns.get(sessionId) === activeTurn) {
      this.finishGrokWake(sessionId, activeTurn, update.stop_reason);
      this.drainDeferredGrokUpdates(activeTurn);
    }
  }

  private grokSessionPrompts(sessionId: string): GrokSessionPrompts | undefined {
    if (!this.ownsSession(sessionId)) return undefined;
    let state = this.grokPrompts.get(sessionId);
    if (!state) {
      state = new GrokSessionPrompts();
      this.grokPrompts.set(sessionId, state);
    }
    return state;
  }

  private routeGrokPromptUpdate(
    sessionId: string, params: Record<string, unknown>, update: Record<string, unknown>,
    kind: string | undefined, replay: boolean, load: AcpSessionLoadState | undefined,
  ): boolean {
    const running = kind === "grok_running_prompt";
    const meta = asRecord(update._meta);
    const promptScoped = running || isTranscriptReplayUpdate(update) || kind === "response_completed";
    const id = promptScoped ? readStringValue(update, "prompt_id") ?? readStringValue(meta, "promptId") : undefined;
    const state = this.grokSessionPrompts(sessionId);
    let turn = this.activeTurns.get(sessionId);
    if (!state) return running;
    if (replay) {
      // A real load has its own normalizer. An explicitly replayed late frame
      // outside that load must never append text to a live turn.
      this.options.assertSessionOwner?.(sessionId);
      if (!load && (turn || (id && state.settled.has(id)))) return true;
      if (load && isGrokWakePrompt(id) && kind === "turn_completed") state.settled.add(id);
      if (load && typeof meta?.eventId === "string") {
        const seen = load.grokReplayEvents ??= new Set();
        if (seen.has(meta.eventId)) return true;
        seen.add(meta.eventId);
      }
      return running;
    }
    if (id && state.settled.has(id)) return true;
    if (turn?.grokTerminalDeferred) {
      // Keep the accepted interjection on its original turn. A single read
      // can include its reply, this terminal and the next wake's first chunks.
      (turn.deferredGrokUpdates ??= []).push(params);
      return true;
    }
    if (update.will_wake === true) {
      const awaited = kind === "x.ai/task_completed" ? asRecord(update.task_snapshot)?.task_id : update.subagent_id;
      if (typeof awaited === "string" || typeof awaited === "number") {
        const wake = kind === "x.ai/task_completed" ? `task-completed-${awaited}` : `subagent-completed-${awaited}`;
        if (turn?.turnId !== wake && !state.settled.has(wake)) {
          const first = state.awaited.size === 0;
          state.awaited.add(wake);
          if (first) this.options.onGrokWakePending?.(sessionId, true);
        }
      }
    }
    if (running && (!turn?.grokWakeEvents || turn.turnId === id)) state.running = id;
    const wake = id ?? (promptScoped ? state.running : undefined);
    if (isGrokWakePrompt(wake)) {
      if (turn && turn.turnId !== wake) {
        if (!turn.grokWakeEvents) {
          // A single stdio read can deliver the old reply and the new wake
          // before the promise continuation has retired the operator turn.
          (turn.deferredGrokUpdates ??= []).push(params);
        }
        return true;
      }
      if (!turn) {
        if (!running && kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") return true;
        turn = this.startGrokWake(state, sessionId, wake);
      }
    }
    if (turn && !turn.grokWakeEvents && id && !isGrokWakePrompt(id)
      && (running || kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "turn_completed")) {
      turn.grokPromptId ??= id;
      if (turn.grokPromptId !== id) return true;
    }
    if (running) return true;
    if (turn?.grokWakeEvents) {
      if (id && id !== turn.turnId) return true;
      if (kind === "turn_completed" && id !== turn.turnId) return true;
      const eventId = readStringValue(meta, "eventId");
      if (eventId && turn.grokWakeEvents.has(eventId)) return true;
      if (eventId) turn.grokWakeEvents.add(eventId);
    }
    // Live response_completed has no prompt or event ID. Its signature is
    // per model call. Identical token counts can belong to distinct calls.
    if (kind === "response_completed" && typeof update.signature === "string" && update.signature) {
      const signature = createHash("sha256").update(update.signature).digest("hex");
      if (state.responseSignatures.has(signature)) return true;
      state.responseSignatures.add(signature);
    }
    return false;
  }

  private startGrokWake(state: GrokSessionPrompts, sessionId: string, turnId: string): AcpActiveTurn {
    const turn = this.startTrackedTurn(sessionId, turnId);
    turn.grokWakeEvents = new Set();
    state.running = turnId;
    const wasAwaited = state.awaited.delete(turnId);
    const startedAt = this.now();
    const marker = { kind: "turn_started", turnId };
    this.normalizerFor(sessionId).apply({ sessionId, update: marker, receivedAt: startedAt });
    this.appendHistoryUpdate(sessionId, startedAt, marker);
    this.options.onTurnStarted?.({ sessionId, turnId, native: true });
    if (wasAwaited && state.awaited.size === 0) this.options.onGrokWakePending?.(sessionId, false);
    void this.enqueueSessionNotification(sessionId, () => this.options.onNativeTurnStarted?.({ sessionId, turnId, startedAt }));
    return turn;
  }

  private finishGrokWake(sessionId: string, turn: AcpActiveTurn, reason: unknown, error?: Error): void {
    const state = this.grokPrompts.get(sessionId);
    state?.settled.add(turn.turnId);
    if (state?.running === turn.turnId) state.running = undefined;
    const cancelled = reason === "cancelled";
    const completedAt = this.now();
    const finished = this.finishTrackedTurn(sessionId, completedAt, { status: cancelled ? "interrupted" : "completed" });
    if (error || isGrokWakeFailure(reason)) {
      const failure = error ?? new Error(`Grok native turn ended with ${reason}`);
      this.recordPromptFailure(sessionId, turn.turnId, failure);
      void this.enqueueSessionNotification(sessionId, () => this.options.onPromptError?.({
        ...finished, sessionId, turnId: turn.turnId, error: failure,
      }));
      return;
    }
    const update = { kind: "turn_finished", turnId: turn.turnId, outputText: finished.assistantText,
      ...(cancelled ? { stopReason: "cancelled" } : {}) };
    this.appendHistoryUpdate(sessionId, completedAt, update);
    void this.notifySessionUpdate({ ...finished, sessionId, update });
  }

  private failGrokWakes(message: string): void {
    // A completed wake can have a successor already buffered behind a steer.
    // Settle received terminals in wire order, then fail any unfinished turn.
    for (const [sessionId, turn] of this.activeTurns) {
      if (!turn.grokWakeEvents) continue;
      if (turn.grokTerminalDeferred) {
        this.finishGrokWake(sessionId, turn, turn.grokTerminalDeferred.reason);
        this.drainDeferredGrokUpdates(turn, true);
      } else {
        this.finishGrokWake(sessionId, turn, undefined, new Error(message));
      }
    }
    for (const [sessionId, state] of this.grokPrompts) {
      if (!state.awaited.size) continue;
      state.awaited.clear();
      this.options.onGrokWakePending?.(sessionId, false);
    }
  }

  private async handleAcpRequest(
    method: string,
    params: Record<string, unknown>,
    id?: JsonRpcId,
  ): Promise<unknown> {
    if (this.options.backendId === "acp:grok" && (method === "_x.ai/folder_trust/request" || method === "x.ai/folder_trust/request")) {
      return await this.handleGrokFolderTrust(params, id);
    }
    if (method === "fs/read_text_file") {
      return await this.handleFsReadTextFile(params);
    }
    if (method === "fs/write_text_file") {
      return await this.handleFsWriteTextFile(params, id);
    }
    if (
      method === "terminal/create"
      || method === "terminal/output"
      || method === "terminal/wait_for_exit"
      || method === "terminal/kill"
      || method === "terminal/release"
    ) {
      return await this.handleTerminalRequest(method, params, id);
    }
    if (
      method === "mcp/connect"
      || method === "mcp/message"
      || method === "mcp/disconnect"
    ) {
      return await this.handleMcpBridgeRequest(method, params);
    }
    if (method === "elicitation/create") {
      return await this.handleElicitationRequest(params, id);
    }
    const vendorElicitation = this.dialect.parseVendorElicitationRequest?.(method, params);
    if (vendorElicitation) {
      return await this.handleElicitationRequest(vendorElicitation, id);
    }
    const exitPlanMode = this.dialect.parseExitPlanModeRequest?.(method, params);
    if (exitPlanMode) {
      return this.handleExitPlanModeRequest(exitPlanMode);
    }
    const dialectQuestion = this.dialect.parseUserQuestionRequest?.(method, params);
    if (dialectQuestion) {
      return await this.handleDialectUserQuestion(dialectQuestion, id);
    }
    if (method !== "session/request_permission") {
      throw new Error(`Unsupported ACP request: ${method}`);
    }

    const permissionQuestion = this.dialect.parsePermissionAsQuestion?.(params);
    const protocolSessionId = permissionQuestion?.sessionId
      ?? (typeof params.sessionId === "string" ? params.sessionId : undefined);
    const appSessionId = protocolSessionId ? this.appSessionIdFor(protocolSessionId) : undefined;
    const session = appSessionId
      ? this.options.store.getSession(this.options.backendId, appSessionId)
      : undefined;
    if (this.options.denyPermissions || session?.approvalPolicy === "deny-all") {
      return cancelledPermissionOutcome();
    }
    const turn = appSessionId ? this.activeTurns.get(appSessionId) : undefined;
    const signal = appSessionId
      ? (turn ? this.promptPermissionScope(appSessionId) : this.promptPermissionScopes.get(appSessionId))?.signal
      : undefined;
    if (signal?.aborted) return cancelledPermissionOutcome();

    if (permissionQuestion && appSessionId && id != null && this.options.onRequest) {
      const turnId = turn?.turnId;
      const answers = userInputAnswers(await this.askOperator(appSessionId, {
        method: "item/tool/requestUserInput",
        params: {
          threadId: appSessionId,
          ...(turnId ? { turnId } : {}),
          itemId: permissionQuestion.toolCallId,
          requestId: String(id),
          questions: permissionQuestion.questions,
        },
      }, signal));
      if (signal?.aborted) return cancelledPermissionOutcome();
      return permissionQuestion.formatPermissionOutcome(answers);
    }

    const servers = appSessionId ? this.sessionMcpServers.get(appSessionId) : undefined;
    const wireCall = asRecord(params.toolCall) ?? {};
    const reportedToolCall = this.options.backendId === "acp:antigravity"
      ? flattenAntigravityMcpCall(wireCall, servers?.alias) : wireCall;
    if (!reportedToolCall) return cancelledPermissionOutcome();
    const reportedName = readReportedMcpToolName(reportedToolCall);
    const registeredAlias = servers?.alias && reportedName?.startsWith(`mcp_${servers.alias}_`) ? servers.alias : undefined;
    const toolCall = canonicalAntigravityMcpCall(reportedToolCall, registeredAlias);
    if (this.options.antigravityWorkspaceCwd && !registeredAlias
      && reportedName?.startsWith(`mcp_${ANTIGRAVITY_MCP_ALIAS_PREFIX}`)) {
      return cancelledPermissionOutcome();
    }
    const mcpInspection = inspectAcpMcpPermission({
      backendId: this.options.backendId,
      requesterName: this.approvalRequesterName,
      toolCall,
      // A native MCP config can also contain a server named pwragent. Only
      // the registration this session supplied may use the host's approvals.
      servers: servers?.alias && !registeredAlias ? undefined : servers,
    });
    let permissionOptions = readPermissionOptions(params.options, this.dialect);
    const lazyDispatcher = this.options.backendId === "acp:antigravity" && wireCall.name === "call_mcp_tool";
    if (lazyDispatcher || mcpInspection?.isWrapper) {
      // Never send native `allow_always` back to the backend for a wrapper
      // dispatcher (`call_pwragent_tool`, `call_mcp_tool`, Grok `use_tool`),
      // because the backend would permanently approve unrelated wrapped calls.
      permissionOptions = permissionOptions.filter((option) => option.kind !== "allow_always");
    }
    const allowedWithoutOperator = appSessionId
      ? await this.permissionAnsweredWithoutOperator(
        appSessionId,
        mcpInspection,
        permissionOptions,
      )
      : undefined;
    if (signal?.aborted || (appSessionId && this.activeTurns.get(appSessionId) !== turn)) {
      return cancelledPermissionOutcome();
    }
    if (allowedWithoutOperator) {
      return { outcome: { outcome: "selected", optionId: allowedWithoutOperator } };
    }

    const request = this.normalizePermissionRequest(params, permissionOptions, mcpInspection, id);
    if (!request || !this.options.onRequest) {
      return cancelledPermissionOutcome();
    }

    const sessionId = request.params.threadId;
    const response = await this.askOperator(sessionId, request, signal);
    if (signal?.aborted) return cancelledPermissionOutcome();
    const grantKey = mcpInspection?.grantKey;
    const allowOnce = allowOncePermissionOptionId(permissionOptions);
    if (grantKey && allowOnce && isThreadToolGrantResponse(response, request)) {
      const grants = this.sessionMcpToolGrants.get(sessionId) ?? new Set<string>();
      grants.add(grantKey);
      this.sessionMcpToolGrants.set(sessionId, grants);
      return { outcome: { outcome: "selected", optionId: allowOnce } };
    }
    return permissionOutcomeFromResponse(response, permissionOptions);
  }

  /**
   * Synchronize attached additional workspace directories for a live session
   * so in-memory FS/terminal containment and subsequent reload/fork calls see
   * the updated directory list immediately.
   */
  setSessionAdditionalDirectories(
    sessionId: string,
    additionalDirectories: readonly string[],
  ): void {
    const normalized = [...new Set(
      additionalDirectories
        .map((dir) => dir.trim())
        .filter((dir) => dir.length > 0),
    )];
    this.assertWorkspaceAllowed(normalized);
    if (normalized.length > 0) {
      this.sessionAdditionalDirectories.set(sessionId, normalized);
    } else {
      this.sessionAdditionalDirectories.delete(sessionId);
    }
    const existingHandler = this.sessionFsHandlers.get(sessionId);
    if (existingHandler) {
      const metadata = this.options.store.getSession(this.options.backendId, sessionId);
      const executionMode = metadata ? acpSessionExecutionMode(metadata) : "default";
      const protocolSessionId = this.protocolSessionIdFor(sessionId);
      const cwd = metadata?.cwd ?? this.loadedSessionCwds.get(protocolSessionId);
      const workspaceRoots = [cwd, ...normalized].filter(
        (dir): dir is string => typeof dir === "string" && dir.trim().length > 0,
      );
      existingHandler.configure({
        executionMode,
        approvalPolicy: this.options.denyPermissions ? "deny-all" : metadata?.approvalPolicy,
        workspaceRoots,
      });
    }
  }

  private resolveSessionWorkspaceContext(protocolSessionId: string | undefined): {
    sessionId: string;
    executionMode: ThreadExecutionMode;
    approvalPolicy?: "default" | "deny-all";
    workspaceRoots: string[];
  } {
    let appSessionId: string | undefined;
    if (protocolSessionId) {
      appSessionId = this.appSessionIdFor(protocolSessionId);
    } else if (this.agentSessionIdsByAppSessionId.size === 1) {
      appSessionId = [...this.agentSessionIdsByAppSessionId.keys()][0];
    } else if (this.agentSessionIdsByAppSessionId.size > 1) {
      throw new Error("ACP client request omitted sessionId while multiple sessions are active");
    }
    if (!appSessionId) {
      throw new Error("ACP client request has no active session context");
    }
    const metadata = this.options.store.getSession(this.options.backendId, appSessionId);
    const executionMode = metadata ? acpSessionExecutionMode(metadata) : "default";
    const cwd =
      metadata?.cwd
      ?? (protocolSessionId ? this.loadedSessionCwds.get(protocolSessionId) : undefined);
    const extraDirs =
      this.sessionAdditionalDirectories.get(appSessionId)
      ?? metadata?.additionalDirectories
      ?? [];
    const workspaceRoots = [cwd, ...extraDirs].filter(
      (dir): dir is string => typeof dir === "string" && dir.trim().length > 0,
    );
    return {
      sessionId: appSessionId,
      executionMode,
      approvalPolicy: this.options.denyPermissions ? "deny-all" : metadata?.approvalPolicy,
      workspaceRoots,
    };
  }

  private fsHandlerForSession(
    sessionId: string,
    executionMode: ThreadExecutionMode,
    approvalPolicy: "default" | "deny-all" | undefined,
    workspaceRoots: string[],
  ): AcpClientRequestHandler {
    let handler = this.sessionFsHandlers.get(sessionId);
    if (!handler) {
      handler = new AcpClientRequestHandler({
        executionMode,
        approvalPolicy,
        workspaceRoots,
      });
      this.sessionFsHandlers.set(sessionId, handler);
    } else {
      handler.configure({
        executionMode,
        approvalPolicy,
        workspaceRoots,
      });
    }
    return handler;
  }

  private async handleFsReadTextFile(params: Record<string, unknown>): Promise<{ content: string }> {
    const parsed = AcpFsReadTextFileParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new Error("Invalid fs/read_text_file parameters");
    }
    const ctx = this.resolveSessionWorkspaceContext(parsed.data.sessionId);
    const handler = this.fsHandlerForSession(
      ctx.sessionId,
      ctx.executionMode,
      ctx.approvalPolicy,
      ctx.workspaceRoots,
    );
    const outcome = await handler.readTextFile({
      path: parsed.data.path,
      line: parsed.data.line,
      limit: parsed.data.limit,
    });
    if (outcome.outcome !== "allowed") {
      throw new Error(`ACP fs/read_text_file rejected: ${outcome.reason}`);
    }
    return outcome.result as { content: string };
  }

  private async handleFsWriteTextFile(
    params: Record<string, unknown>,
    id?: JsonRpcId,
  ): Promise<Record<string, never>> {
    const parsed = AcpFsWriteTextFileParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new Error("Invalid fs/write_text_file parameters");
    }
    const ctx = this.resolveSessionWorkspaceContext(parsed.data.sessionId);
    const handler = this.fsHandlerForSession(
      ctx.sessionId,
      ctx.executionMode,
      ctx.approvalPolicy,
      ctx.workspaceRoots,
    );
    let outcome = await handler.writeTextFile({
      path: parsed.data.path,
      content: parsed.data.content,
      approved: this.sessionFsWriteGrants.has(ctx.sessionId),
    });
    if (outcome.outcome === "permission-required") {
      if (!this.options.onRequest) {
        throw new Error("ACP fs/write_text_file rejected: write-requires-approval");
      }
      const turnId = this.activeTurns.get(ctx.sessionId)?.turnId;
      const response = await this.askOperator(ctx.sessionId, {
        method: "item/fileChange/requestApproval",
        params: {
          threadId: ctx.sessionId,
          ...(turnId ? { turnId } : {}),
          requestId: id == null ? `acp-fs:${this.now()}` : String(id),
          prompt: `${this.approvalRequesterName} wants to write file ${parsed.data.path}`,
          reason: `Write file ${parsed.data.path}`,
          path: parsed.data.path,
          filePath: parsed.data.path,
          acpMethod: "fs/write_text_file",
          acpFilePath: parsed.data.path,
        },
      });
      if (!isApprovalGrantedResponse(response)) {
        throw new Error("ACP fs/write_text_file rejected: operator-declined");
      }
      if (isSessionScopedApprovalResponse(response)) {
        this.sessionFsWriteGrants.add(ctx.sessionId);
      }
      outcome = await handler.writeTextFile({
        path: parsed.data.path,
        content: parsed.data.content,
        approved: true,
      });
    }
    if (outcome.outcome !== "allowed") {
      throw new Error(`ACP fs/write_text_file rejected: ${outcome.reason}`);
    }
    return {};
  }

  private async handleTerminalRequest(
    method:
      | "terminal/create"
      | "terminal/output"
      | "terminal/wait_for_exit"
      | "terminal/kill"
      | "terminal/release",
    params: Record<string, unknown>,
    id?: JsonRpcId,
  ): Promise<unknown> {
    if (method === "terminal/create") {
      const parsed = AcpTerminalCreateParamsSchema.safeParse(params);
      if (!parsed.success) {
        throw new Error("Invalid terminal/create parameters");
      }
      const ctx = this.resolveSessionWorkspaceContext(parsed.data.sessionId);
      let created = await this.clientTerminals.createTerminal({
        sessionId: ctx.sessionId,
        command: parsed.data.command,
        args: parsed.data.args,
        cwd: parsed.data.cwd,
        env: parsed.data.env,
        outputByteLimit: parsed.data.outputByteLimit,
        executionMode: ctx.executionMode,
        approvalPolicy: ctx.approvalPolicy,
        workspaceRoots: ctx.workspaceRoots,
        approved: this.sessionTerminalGrants.has(ctx.sessionId),
      });
      if (created.outcome === "permission-required") {
        if (!this.options.onRequest) {
          throw new Error("ACP terminal/create rejected: terminal-requires-approval");
        }
        const turnId = this.activeTurns.get(ctx.sessionId)?.turnId;
        const displayCommand = parsed.data.args?.length
          ? `${parsed.data.command} ${parsed.data.args.join(" ")}`
          : parsed.data.command;
        const response = await this.askOperator(ctx.sessionId, {
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: ctx.sessionId,
            ...(turnId ? { turnId } : {}),
            requestId: id == null ? `acp-terminal:${this.now()}` : String(id),
            prompt: `${this.approvalRequesterName} wants to run a command`,
            reason: `${this.approvalRequesterName} wants to run a command`,
            command: displayCommand,
            displayCommand,
            cwd: created.cwd,
            acpMethod: "terminal/create",
          },
        });
        if (!isApprovalGrantedResponse(response)) {
          throw new Error("ACP terminal/create rejected: operator-declined");
        }
        if (isSessionScopedApprovalResponse(response)) {
          this.sessionTerminalGrants.add(ctx.sessionId);
        }
        created = await this.clientTerminals.createTerminal({
          sessionId: ctx.sessionId,
          command: parsed.data.command,
          args: parsed.data.args,
          cwd: parsed.data.cwd,
          env: parsed.data.env,
          outputByteLimit: parsed.data.outputByteLimit,
          executionMode: ctx.executionMode,
          approvalPolicy: ctx.approvalPolicy,
          workspaceRoots: ctx.workspaceRoots,
          approved: true,
        });
      }
      if (created.outcome !== "allowed") {
        throw new Error(`ACP terminal/create rejected: ${created.reason}`);
      }
      return { terminalId: created.terminalId };
    }

    const parsedId = AcpTerminalIdParamsSchema.safeParse(params);
    if (!parsedId.success) {
      throw new Error(`Invalid ${method} parameters`);
    }
    const sessionId = this.appSessionIdFor(parsedId.data.sessionId);
    if (method === "terminal/output") {
      return this.clientTerminals.readOutput({
        sessionId,
        terminalId: parsedId.data.terminalId,
      });
    }
    if (method === "terminal/wait_for_exit") {
      return await this.clientTerminals.waitForExit({
        sessionId,
        terminalId: parsedId.data.terminalId,
      });
    }
    if (method === "terminal/kill") {
      await this.clientTerminals.killTerminal({
        sessionId,
        terminalId: parsedId.data.terminalId,
      });
      return {};
    }
    await this.clientTerminals.releaseTerminal({
      sessionId,
      terminalId: parsedId.data.terminalId,
    });
    return {};
  }

  private bindAndEnrichEmbeddedTerminals(
    sessionId: string,
    update: Record<string, unknown>,
  ): { update: Record<string, unknown>; lateTerminalId?: string } {
    const terminalIds = extractAcpToolCallTerminalIds(update)
      .filter((terminalId) => this.clientTerminals.hasRetainedTerminal(sessionId, terminalId));
    if (terminalIds.length === 0) return { update };

    const toolCallId = readAcpToolCallId(update);
    const newlyBound = new Set<string>();
    let boundTerminalIds = terminalIds;
    if (toolCallId) {
      const toolCallKey = `${sessionId}\0${toolCallId}`;
      const binding: AcpEmbeddedTerminalBinding = this.embeddedToolCallBindings.get(toolCallKey)
        ?? { toolCallId, terminalIds: new Set<string>() };
      if (typeof update.title === "string" && update.title.trim()) binding.title = update.title.trim();
      if (typeof update.kind === "string" && update.kind.trim()) binding.kind = update.kind.trim();
      for (const terminalId of terminalIds) {
        if (binding.terminalIds.has(terminalId)) continue;
        this.forgetEmbeddedTerminal(sessionId, terminalId);
        this.embeddedTerminalToolCalls.set(`${sessionId}\0${terminalId}`, binding);
        binding.terminalIds.add(terminalId);
        newlyBound.add(terminalId);
      }
      // The terminal host removes IDs as it evicts released terminals, so
      // sibling lookups are bounded by the retained terminals.
      this.embeddedToolCallBindings.set(toolCallKey, binding);
      boundTerminalIds = [...binding.terminalIds];
    }

    let lateTerminalId: string | undefined;
    const enriched = enrichAcpToolUpdateWithTerminalSnapshots(
      update,
      (terminalId) => {
        const snapshot = this.clientTerminals.readRetainedTerminal(
          sessionId,
          terminalId,
          MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES,
        );
        if (snapshot?.exitStatus && newlyBound.has(terminalId)) lateTerminalId ??= terminalId;
        return snapshot;
      },
      boundTerminalIds,
    );
    return { update: enriched, lateTerminalId };
  }

  private forgetEmbeddedTerminal(sessionId: string, terminalId: string): void {
    const key = `${sessionId}\0${terminalId}`;
    const binding = this.embeddedTerminalToolCalls.get(key);
    if (!binding) return;
    this.embeddedTerminalToolCalls.delete(key);
    binding.terminalIds.delete(terminalId);
    if (binding.terminalIds.size === 0) {
      this.embeddedToolCallBindings.delete(`${sessionId}\0${binding.toolCallId}`);
    }
  }

  private publishEmbeddedTerminalUpdate(
    sessionId: string,
    terminalId: string,
    changeKind: "output" | "exit" | "release" | "bind",
  ): void {
    const binding = this.embeddedTerminalToolCalls.get(`${sessionId}\0${terminalId}`);
    if (!binding) {
      return;
    }
    const snapshot = this.clientTerminals.readRetainedTerminal(
      sessionId,
      terminalId,
      MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES,
    );
    if (!snapshot) {
      return;
    }
    const receivedAt = this.now();
    const baseUpdate: Record<string, unknown> = {
      sessionUpdate: "tool_call_update",
      toolCallId: binding.toolCallId,
      ...(binding.title ? { title: binding.title } : {}),
      kind: binding.kind ?? "execute",
      content: Array.from(binding.terminalIds, (id) => ({ type: "terminal", terminalId: id })),
    };
    const enriched = enrichAcpToolUpdateWithTerminalSnapshots(
      baseUpdate,
      (id) =>
        id === terminalId
          ? snapshot
          : this.clientTerminals.readRetainedTerminal(
              sessionId,
              id,
              MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES,
            ),
    );
    // Stream live output updates only to the in-memory normalizer & UI. Persist
    // to rollout history when a terminal settles or is first referenced after
    // settling. An unchanged release must also leave newer live updates alone.
    if (changeKind !== "output") {
      const fingerprint = JSON.stringify([
        enriched.command ?? null,
        enriched.cwd ?? null,
        enriched.exitCode ?? null,
        enriched.status ?? null,
        enriched.output ?? null,
      ]);
      if (binding.lastPersistedFingerprint === fingerprint) {
        return;
      }
      // A verified replay can replace provider history. The terminal
      // belongs to this client, so keep its snapshot independently.
      this.options.rolloutStore?.appendUpdate({
        backendId: this.options.backendId,
        sessionId,
        receivedAt,
        // If the reference arrived after exit, the provider update just
        // established the tool status. Persist only the terminal fields.
        update: this.managedReviewRolloutUpdate(
          sessionId,
          changeKind === "bind" ? { ...enriched, status: undefined } : enriched,
        ),
        clientTerminalSnapshot: true,
      });
      binding.lastPersistedFingerprint = fingerprint;
    }
    if (changeKind === "bind") return;
    const replay = this.normalizerFor(sessionId).apply({
      sessionId,
      update: enriched,
      receivedAt,
    } satisfies AcpSessionUpdate);
    const activeTurn = this.activeTurns.get(sessionId);
    void this.notifySessionUpdate({
      sessionId,
      replay,
      turnId: activeTurn?.turnId,
      update: enriched,
    });
  }

  private async handleMcpBridgeRequest(
    method: "mcp/connect" | "mcp/message" | "mcp/disconnect",
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.mcpBridge) {
      throw new Error(`MCP-over-ACP bridge unavailable for ${method}`);
    }
    if (method === "mcp/connect") {
      const parsed = AcpMcpConnectParamsSchema.safeParse(params);
      if (!parsed.success) throw new Error("Invalid mcp/connect parameters");
      const sessionId = parsed.data.sessionId
        ? this.appSessionIdFor(parsed.data.sessionId)
        : undefined;
      return this.mcpBridge.connect({ sessionId, serverId: parsed.data.serverId });
    }
    if (method === "mcp/message") {
      const parsed = AcpMcpMessageParamsSchema.safeParse(params);
      if (!parsed.success) throw new Error("Invalid mcp/message parameters");
      return await this.mcpBridge.sendMessage({
        connectionId: parsed.data.connectionId,
        message: parsed.data.message,
      });
    }
    const parsed = AcpMcpDisconnectParamsSchema.safeParse(params);
    if (!parsed.success) throw new Error("Invalid mcp/disconnect parameters");
    await this.mcpBridge.disconnect({ connectionId: parsed.data.connectionId });
    return {};
  }

  private async reloadGrokTrustCatalog(sessionId: string, cwd: string): Promise<void> {
    if (await this.refreshGrokSkills(cwd, sessionId)) {
      await this.notifySessionUpdate({
        sessionId, update: { sessionUpdate: "available_commands_update" }, replay: this.readReplay(sessionId),
      });
    }
  }

  private grokCatalogNeedsReload(protocolId: string, update?: Record<string, unknown>): boolean {
    if (update?.sessionUpdate === "plugins_changed") return this.grokTrustReloads.delete(protocolId);
    const trusted = update?.project_trusted;
    if (update?.sessionUpdate !== "hooks_changed" || typeof trusted !== "boolean") return false;
    const threadId = this.appSessionIdsByAgentSessionId.get(protocolId);
    if (!threadId || this.grokProjectTrust.get(protocolId) === trusted) return false;
    this.grokProjectTrust.set(protocolId, trusted);
    this.grokSkillScans.delete(threadId);
    const session = this.options.store.getSession(this.options.backendId, threadId);
    if (!trusted) {
      this.grokTrustReloads.delete(protocolId);
      if (session && !session.grokProjectTrustRevoked) {
        const revoked = new Set(session.grokCommandFiles?.filter((file) => file.scope === "repo").map((file) => file.name));
        // Older rows have no slash-name provenance. Wait for a fresh advertisement
        // before offering those commands under the new trust policy.
        this.options.store.upsertSession({
          ...session, grokProjectTrustRevoked: true,
          availableSkills: session.availableSkills?.filter((skill) => skill.scope !== "repo") ?? [],
          availableCommands: session.grokCommandFiles ? session.availableCommands?.filter(({ name }) => !revoked.has(name)) : [],
          grokCommandFiles: session.grokCommandFiles?.filter((file) => !revoked.has(file.name)),
        });
        void this.notifySessionUpdate({
          sessionId: threadId, update: { sessionUpdate: "available_commands_update" }, replay: this.readReplay(threadId),
        });
      }
    } else if (session?.grokProjectTrustRevoked) {
      this.options.store.upsertSession({ ...session, grokProjectTrustRevoked: undefined });
    }
    // An approved prompt gets its scan when Grok finishes reloading plugins.
    return !this.grokTrustReloads.has(protocolId);
  }

  private cancelGrokTrustRequests(protocolId?: string): void {
    const ids = protocolId === undefined ? this.grokTrustRequests.keys() : this.grokTrustIdsBySession.get(protocolId) ?? [];
    for (const id of ids) {
      const request = this.grokTrustRequests.get(id)!;
      request.controller.abort();
      request.ready.resolve();
    }
  }

  private async handleGrokFolderTrust(params: Record<string, unknown>, id?: JsonRpcId): Promise<{ outcome: "trust" | "reject" }> {
    const { sessionId: protocolId, workspace, cwd, configKinds } = params;
    const reject = { outcome: "reject" } as const;
    if (id == null || !this.options.onRequest || this.grokTrustRequests.has(id)
      || typeof protocolId !== "string" || !protocolId || typeof workspace !== "string" || !path.isAbsolute(workspace)
      || typeof cwd !== "string" || !path.isAbsolute(cwd) || !Array.isArray(configKinds)
      || !configKinds.every((kind) => typeof kind === "string")) return reject;

    const ready = Promise.withResolvers<void>();
    const controller = new AbortController();
    const ids = this.grokTrustIdsBySession.get(protocolId) ?? new Set<JsonRpcId>();
    ids.add(id);
    this.grokTrustIdsBySession.set(protocolId, ids);
    this.grokTrustRequests.set(id, { ready, controller });
    try {
      // The reverse request can precede session/new's reply. Wait for that
      // protocol ID to acquire its app thread and hidden/approval policy.
      if (!this.appSessionIdsByAgentSessionId.has(protocolId) && this.grokSessionStarts > 0) {
        this.unboundGrokTrust.add(ready);
        await ready.promise;
        this.unboundGrokTrust.delete(ready);
      }
      const threadId = this.appSessionIdsByAgentSessionId.get(protocolId);
      const session = threadId ? this.options.store.getSession(this.options.backendId, threadId) : undefined;
      if (!threadId || !session || session.hidden || this.options.denyPermissions || session.approvalPolicy === "deny-all" || controller.signal.aborted) return reject;

      if (!session.cwd || !path.isAbsolute(session.cwd)) return reject;
      if (path.relative(session.cwd, cwd) !== "") {
        const [ownerPath, requestedPath] = await Promise.all([session.cwd, cwd].map((dir) => realpath(dir).catch(() => undefined)));
        if (!ownerPath || !requestedPath || path.relative(ownerPath, requestedPath) !== "" || controller.signal.aborted) return reject;
      }

      const details = [
        `Trust this workspace in Grok?\n${workspace}`,
        ...(cwd !== workspace ? [`Thread directory: ${cwd}`] : []),
        ...(configKinds.length ? [`Detected configuration: ${configKinds.join(", ")}.`] : []),
        "Grok remembers this decision. Trust allows repository instructions and skills to load, and permits configured hooks and servers to run.",
      ];
      const response = await this.askOperator(threadId, {
        method: "mcpServer/elicitation/request",
        params: {
          threadId, turnId: this.activeTurns.get(threadId)?.turnId ?? null, requestId: String(id),
          serverName: "Grok", mode: "form", message: details.join("\n\n"),
          requestedSchema: { type: "object", properties: {} },
          _meta: { [ACP_AGENT_ELICITATION_META_KEY]: true },
        },
      }, controller.signal);
      if (controller.signal.aborted || acpElicitationResponse(response).action !== "accept") return reject;
      this.grokTrustReloads.add(protocolId);
      return { outcome: "trust" };
    } finally {
      this.grokTrustRequests.delete(id);
      ids.delete(id);
      if (!ids.size) this.grokTrustIdsBySession.delete(protocolId);
    }
  }

  /**
   * A plan turn ends with the plan, as Claude's and Codex's do: the
   * transcript shows it as a proposed plan (built from Grok's own plan-file
   * edits, see `grok-exit-plan.ts`), and the operator approves or revises it
   * by replying. Grok's request to leave plan mode is answered at once, so
   * its turn ends instead of waiting on a card. `abandoned` also takes Grok
   * out of plan mode (Grok 1.0.92), so the approval reply starts the work.
   * Should Grok ask again after that reply, the request is accepted.
   */
  private handleExitPlanModeRequest(
    request: NonNullable<ReturnType<NonNullable<AcpDialect["parseExitPlanModeRequest"]>>>,
  ): unknown {
    const sessionId = this.appSessionIdFor(request.sessionId);
    const session = this.options.store.getSession(this.options.backendId, sessionId);
    if (this.options.denyPermissions || session?.approvalPolicy === "deny-all") {
      return request.formatResponse("abandoned");
    }
    return this.latestUserReplyApprovesPlan(sessionId)
      ? request.formatResponse("accepted")
      : request.formatResponse("abandoned", GROK_PLAN_SHOWN_FEEDBACK);
  }

  private latestUserReplyApprovesPlan(sessionId: string): boolean {
    const entries = this.readReplay(sessionId).entries;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry.type === "message" && entry.role === "user") {
        return readPlanReplyDecision(entry.text) === "approved";
      }
    }
    return false;
  }

  private async handleDialectUserQuestion(
    input: NonNullable<ReturnType<NonNullable<AcpDialect["parseUserQuestionRequest"]>>>,
    id?: JsonRpcId,
  ): Promise<unknown> {
    if (id == null || !this.options.onRequest) {
      return input.formatResponse(undefined);
    }
    const sessionId = this.appSessionIdFor(input.sessionId);
    const session = this.options.store.getSession(this.options.backendId, sessionId);
    if (this.options.denyPermissions || session?.approvalPolicy === "deny-all") {
      return input.formatResponse(undefined);
    }
    const turnId = this.activeTurns.get(sessionId)?.turnId;
    const answers = userInputAnswers(await this.askOperator(sessionId, {
      method: "item/tool/requestUserInput",
      params: {
        threadId: sessionId,
        ...(turnId ? { turnId } : {}),
        ...(input.toolCallId ? { itemId: input.toolCallId } : {}),
        requestId: String(id),
        questions: input.questions,
      },
    }));
    return input.formatResponse(answers);
  }

  private handleElicitationCompleteNotification(params: Record<string, unknown>): void {
    const parsed = AcpElicitationCompleteParamsSchema.safeParse(params);
    if (!parsed.success) {
      return;
    }
    this.recordUrlElicitationCompleted(parsed.data.elicitationId);
  }

  private recordUrlElicitationCompleted(elicitationId: string): void {
    const existing = this.openUrlElicitations.get(elicitationId);
    if (existing) {
      this.openUrlElicitations.delete(elicitationId);
      this.options.onElicitationComplete?.({
        elicitationId,
        ...(existing.sessionId ? { sessionId: existing.sessionId } : {}),
        ...(existing.requestId ? { requestId: existing.requestId } : {}),
      });
      return;
    }
    // Out-of-order completion before the operator's answer was recorded.
    this.trackUrlElicitation(elicitationId, { completedAt: this.now() });
  }

  private trackUrlElicitation(
    elicitationId: string,
    entry: { sessionId?: string; requestId?: string; completedAt?: number },
  ): void {
    if (this.openUrlElicitations.size >= ACP_MAX_OPEN_URL_ELICITATIONS) {
      const oldest = this.openUrlElicitations.keys().next().value;
      if (oldest !== undefined) {
        this.openUrlElicitations.delete(oldest);
      }
    }
    this.openUrlElicitations.set(elicitationId, entry);
  }

  private async cleanupSessionClientHosts(sessionId: string): Promise<void> {
    this.sessionFsHandlers.delete(sessionId);
    this.sessionFsWriteGrants.delete(sessionId);
    this.sessionTerminalGrants.delete(sessionId);
    for (const key of this.embeddedTerminalToolCalls.keys()) {
      if (key.startsWith(`${sessionId}\0`)) {
        this.embeddedTerminalToolCalls.delete(key);
      }
    }
    for (const key of this.embeddedToolCallBindings.keys()) {
      if (key.startsWith(`${sessionId}\0`)) {
        this.embeddedToolCallBindings.delete(key);
      }
    }
    this.mcpBridge?.stopSessionCalls(sessionId);
    await Promise.all([
      this.clientTerminals.disposeSession(sessionId).catch(() => undefined),
      this.mcpBridge?.disposeSession(sessionId).catch(() => undefined),
    ]);
  }

  private rejectPendingV2PromptWaiters(error: Error): void {
    for (const waiter of this.v2PromptWaiters.values()) {
      waiter.reject(error);
    }
    this.v2PromptWaiters.clear();
  }

  /**
   * Ask an agent's form or URL elicitation, such as Antigravity's ask_question
   * or an OAuth/browser URL elicitation.
   */
  private async handleElicitationRequest(
    params: Record<string, unknown>,
    id?: JsonRpcId,
  ): Promise<AcpElicitationResponse> {
    if (params.mode === "url") {
      return await this.handleUrlElicitationRequest(params, id);
    }
    const protocolSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const message = typeof params.message === "string" ? params.message.trim() : "";
    if (params.mode !== "form" || !protocolSessionId || !message || id == null) {
      return { action: "decline" };
    }
    const sessionId = this.appSessionIdFor(protocolSessionId);
    const session = this.options.store.getSession(this.options.backendId, sessionId);
    if (this.options.denyPermissions || session?.approvalPolicy === "deny-all" || !this.options.onRequest) {
      return { action: "cancel" };
    }
    const turnId = this.activeTurns.get(sessionId)?.turnId;
    const questions = acpElicitationUserInput(params);
    if (questions) {
      const toolCallId = typeof params.toolCallId === "string" ? params.toolCallId : undefined;
      const answers = userInputAnswers(await this.askOperator(sessionId, {
        method: "item/tool/requestUserInput",
        params: {
          threadId: sessionId,
          ...(turnId ? { turnId } : {}),
          ...(toolCallId ? { itemId: toolCallId } : {}),
          requestId: String(id),
          questions: questions.questions,
        },
      }));
      return answers ? { action: "accept", content: questions.content(answers) } : { action: "cancel" };
    }
    return acpElicitationResponse(await this.askOperator(sessionId, {
      method: "mcpServer/elicitation/request",
      params: {
        threadId: sessionId,
        turnId: turnId ?? null,
        requestId: String(id),
        serverName: this.approvalRequesterName,
        mode: "form",
        message,
        // Main's own marker, so the card names the agent's question as one.
        _meta: { [ACP_AGENT_ELICITATION_META_KEY]: true },
        requestedSchema: acpElicitationFormSchema(params.requestedSchema),
      },
    } satisfies AppServerMcpElicitationRequestNotification));
  }

  private async handleUrlElicitationRequest(
    params: Record<string, unknown>,
    id?: JsonRpcId,
  ): Promise<AcpElicitationResponse> {
    const parsed = AcpElicitationUrlParamsSchema.safeParse(params);
    if (!parsed.success || id == null) {
      return { action: "decline" };
    }
    const validatedUrl = validateAcpElicitationUrl(parsed.data.url);
    if (!validatedUrl) {
      return { action: "decline" };
    }
    const sessionId = this.appSessionIdFor(parsed.data.sessionId);
    const session = this.options.store.getSession(this.options.backendId, sessionId);
    if (this.options.denyPermissions || session?.approvalPolicy === "deny-all" || !this.options.onRequest) {
      return { action: "cancel" };
    }
    const { elicitationId } = parsed.data;
    const requestId = String(id);
    const earlyComplete = this.openUrlElicitations.get(elicitationId)?.completedAt !== undefined;
    if (!earlyComplete) {
      this.trackUrlElicitation(elicitationId, { sessionId, requestId });
    }
    const turnId = this.activeTurns.get(sessionId)?.turnId;
    const rawResponse = acpElicitationResponse(await this.askOperator(sessionId, {
      method: "mcpServer/elicitation/request",
      params: {
        threadId: sessionId,
        turnId: turnId ?? null,
        requestId,
        serverName: this.approvalRequesterName,
        mode: "url",
        message: parsed.data.message.trim(),
        url: validatedUrl,
        elicitationId,
        _meta: { [ACP_AGENT_ELICITATION_META_KEY]: true },
      },
    } satisfies AppServerMcpElicitationRequestNotification));
    // URL elicitations carry no form content payload in the ACP reply.
    const response: AcpElicitationResponse =
      rawResponse.action === "accept"
        ? { action: "accept" }
        : rawResponse;
    if (response.action !== "accept") {
      this.openUrlElicitations.delete(elicitationId);
    } else if (earlyComplete) {
      this.openUrlElicitations.delete(elicitationId);
      this.options.onElicitationComplete?.({ elicitationId, sessionId, requestId });
    }
    return response;
  }

  /** A session waiting on the operator must stay open to hear the answer. */
  private async askOperator(
    sessionId: string,
    request: AppServerPendingRequestNotification,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.disposed) {
      throw new Error("ACP client has been disposed.");
    }
    // Read the known ID directly. protocolSessionIdFor checks ownership and can
    // throw, which must not replace the operator's answer below.
    const protocolSessionId = this.agentSessionIdsByAppSessionId.get(sessionId) ?? sessionId;
    this.suppressedControlPromptSessions.get(protocolSessionId)?.executor?.pause();
    this.activeTurns.get(sessionId)?.executor?.pause();
    this.pendingPermissionRequests.set(
      sessionId,
      (this.pendingPermissionRequests.get(sessionId) ?? 0) + 1,
    );
    this.touchSession(sessionId);
    try {
      return signal ? await this.options.onRequest!(request, signal) : await this.options.onRequest!(request);
    } finally {
      const remaining = (this.pendingPermissionRequests.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this.pendingPermissionRequests.set(sessionId, remaining);
      else {
        this.pendingPermissionRequests.delete(sessionId);
        this.activeTurns.get(sessionId)?.executor?.arm();
        this.suppressedControlPromptSessions.get(protocolSessionId)?.executor?.arm();
      }
      if (!this.disposed) this.touchSession(sessionId);
      this.resolveReadyTransfer(sessionId);
    }
  }

  private normalizePermissionRequest(
    params: Record<string, unknown>,
    permissionOptions: AcpPermissionOption[],
    mcpInspection: AcpMcpPermissionInspection | undefined,
    id?: JsonRpcId,
  ): AppServerPendingRequestNotification | undefined {
    const protocolSessionId =
      typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!protocolSessionId) {
      return undefined;
    }
    const sessionId = this.appSessionIdFor(protocolSessionId);
    const toolCall = asRecord(params.toolCall) ?? {};
    const rawTitle =
      typeof toolCall.title === "string" && toolCall.title.trim()
        ? toolCall.title.trim()
        : undefined;
    const title = unwrapAutomaticAcpTitle(rawTitle) ?? "ACP tool call";
    const toolCallId =
      typeof toolCall.toolCallId === "string"
        ? toolCall.toolCallId
        : typeof toolCall.tool_call_id === "string"
          ? toolCall.tool_call_id
          : undefined;
    const requestId = id == null ? toolCallId ?? `acp:${this.now()}` : String(id);
    const activeTurn = this.activeTurns.get(sessionId);
    const acpMcpToolName = mcpInspection?.displayToolName;
    const acpMcpToolDetail = mcpInspection?.displayDetail;
    const extractedCommand = mcpInspection ? undefined : extractPermissionCommand(title, toolCall);
    const command = extractedCommand?.command;
    const cwd = readPermissionCwd(toolCall);
    const bypassSandbox = readPermissionBypassSandbox(params, toolCall);
    const blockedPath = readPermissionBlockedPath(params, toolCall);
    const destructiveHint = readPermissionDestructiveHint(params, toolCall);
    const readOnlyHint = readPermissionReadOnlyHint(params, toolCall);
    const justification = readPermissionReason(params, toolCall, {
      isMcpTool: Boolean(mcpInspection),
    });
    const basePrompt = mcpInspection
      ? mcpInspection.prompt
      : permissionPrompt(this.approvalRequesterName, title, toolCall, command);
    const securityWarnings = [
      ...new Set(
        [
          ...permissionOptions.map((option) => option.securityWarning),
          this.dialect.extractPermissionOptionWarning?.(toolCall),
          this.dialect.extractPermissionOptionWarning?.(params),
          readPermissionDirectWarning(params, toolCall),
        ]
          .map((warning) => warning?.trim())
          .filter((warning): warning is string => Boolean(warning)),
      ),
    ];
    const securityWarning = securityWarnings.length > 0
      ? securityWarnings.join(" ")
      : undefined;
    const prompt = securityWarning
      ? `${basePrompt}\n\nSecurity warning: ${securityWarning}`
      : basePrompt;
    const approvalSignals = {
      ...(extractedCommand ? { commandSource: extractedCommand.source } : {}),
      ...(destructiveHint ? { destructiveHint: true } : {}),
      ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    };

    return {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: sessionId,
        ...(activeTurn?.turnId ? { turnId: activeTurn.turnId } : {}),
        requestId,
        prompt,
        reason: justification ?? prompt,
        ...(justification ? { justification } : {}),
        ...(bypassSandbox ? { bypassSandbox: true } : {}),
        ...(blockedPath ? { blockedPath } : {}),
        ...(securityWarning ? { securityWarning } : {}),
        ...(Object.keys(approvalSignals).length > 0 ? { approvalSignals } : {}),
        ...(cwd ? { cwd } : {}),
        ...(acpMcpToolName
          ? {
              acpMcpToolName,
              ...(acpMcpToolDetail ? { acpMcpToolDetail } : {}),
            }
          : { command, displayCommand: command }),
        acpMethod: "session/request_permission",
        acpToolCallId: toolCallId,
        acpToolKind: typeof toolCall.kind === "string" ? toolCall.kind : undefined,
        acpPermissionOptions: mcpInspection?.grantKey
          ? withThreadToolGrantOption(permissionOptions, mcpInspection.grantLabel)
          : permissionOptions,
      },
    };
  }

  /**
   * The agent's `allow_once` option when the operator need not be asked: the
   * operator already allowed this MCP tool target for the conversation, or the
   * call is to one of PwrAgent's own tools that PwrAgent approves itself or
   * that only reads. A name that more than one session server could have
   * produced still asks.
   */
  private async permissionAnsweredWithoutOperator(
    sessionId: string,
    mcpInspection: AcpMcpPermissionInspection | undefined,
    options: AcpPermissionOption[],
  ): Promise<string | undefined> {
    const allowOnce = allowOncePermissionOptionId(options);
    if (!mcpInspection || !allowOnce) return undefined;
    const servers = this.sessionMcpServers.get(sessionId);
    if (!servers?.registeredNames || servers.registeredNames.size === 0) return undefined;
    if (mcpInspection.grantKey && this.sessionMcpToolGrants.get(sessionId)?.has(mcpInspection.grantKey)) {
      return allowOnce;
    }
    const target = mcpInspection.hostApprovalTarget;
    if (!target || !servers.hostApprovesToolCall) return undefined;
    try {
      return await servers.hostApprovesToolCall(target.serverName, target.toolName, target.args)
        ? allowOnce
        : undefined;
    } catch (error) {
      acpClientLog.warn("could not check ACP MCP tool approval; asking the operator", {
        sessionId,
        toolName: mcpInspection.displayToolName,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private normalizerOptionsFor(metadata?: AcpSessionMetadata): AcpSessionReplayNormalizerOptions {
    return {
      ...this.normalizerOptions,
      replayKit: this.replayKit,
      cwd: metadata?.cwd,
      workspaceSessionId: metadata?.antigravityWorkspaceRebound ? protocolSessionIdForMetadata(metadata) : undefined,
    };
  }

  private setNormalizer(sessionId: string, normalizer: AcpSessionReplayNormalizer): void {
    this.normalizers.set(sessionId, normalizer);
    this.sessionNormalizerGenerations.set(
      sessionId,
      (this.sessionNormalizerGenerations.get(sessionId) ?? 0) + 1,
    );
  }

  private deleteNormalizer(sessionId: string): void {
    const existed = this.normalizers.delete(sessionId);
    if (existed || this.sessionNormalizerGenerations.has(sessionId)) {
      this.sessionNormalizerGenerations.set(
        sessionId,
        (this.sessionNormalizerGenerations.get(sessionId) ?? 0) + 1,
      );
    }
  }

  private normalizerFor(sessionId: string): AcpSessionReplayNormalizer {
    let normalizer = this.normalizers.get(sessionId);
    if (!normalizer) {
      normalizer = new AcpSessionReplayNormalizer(
        this.normalizerOptionsFor(
          this.options.store.getSession(this.options.backendId, sessionId),
        ),
      );
      this.setNormalizer(sessionId, normalizer);
    }
    return normalizer;
  }

  private replayForSessionMetadata(
    metadata: AcpSessionMetadata,
  ): AppServerThreadReplay {
    const normalizer = this.normalizerFor(metadata.sessionId);
    const replay = normalizer.replay();
    return {
      ...replay,
      threadStatus: acpSessionThreadStatus(metadata.status, replay.threadStatus),
    };
  }

  private async hydrateSessionFromHistory(
    metadata: AcpSessionMetadata,
  ): Promise<AcpHydratedSessionHistory> {
    if (!this.options.rolloutStore) {
      return { isComplete: false };
    }
    const normalizer = new AcpSessionReplayNormalizer(
      this.normalizerOptionsFor(metadata),
    );
    let hasTranscriptHistory = false;
    let hasMetadataOnlyPromptRecords = false;
    let hasProviderOnlyTurns = false;
    let hasNonOverlayUpdates = false;
    const antigravity = this.options.backendId === "acp:antigravity";
    const replayPrompts: AcpReplayPromptIdentity[] = [];
    const localUpdates: AcpRolloutRecord[] = [];
    let terminalSnapshots: Map<string, Record<string, unknown>> | undefined;
    const { current: records } = await this.workspaceHistoryAsync(metadata);
    for (const record of records) {
      if (isPwrAgentSyntheticAcpUpdate(record.update)) {
        continue;
      }
      if (isAcpClientTerminalSnapshot(record)) {
        const toolCallId = readAcpToolCallId(record.update);
        if (!toolCallId) continue;
        (terminalSnapshots ??= new Map()).set(toolCallId, record.update);
        // In a local fallback, preserve the snapshot's position among tool
        // updates. A snapshot alone cannot stand in for provider history.
        if (!normalizer.hasToolActivity(toolCallId)) continue;
      }
      const kind = readUpdateKind(record.update);
      if (antigravity && usesAntigravityProviderHistory(record.update)) {
        hasProviderOnlyTurns = true;
      }
      if (antigravity) {
        if (kind === "pwragent_user_prompt" || kind === "pwragent_steered_user_prompt"
          || kind === "pwragent_turn_failed" || kind === "turn_finished") {
          localUpdates.push(record);
        } else {
          hasNonOverlayUpdates = true;
        }
      }
      if (kind === "pwragent_antigravity_prompt_identity" || kind === "pwragent_prompt_attachments") {
        hasMetadataOnlyPromptRecords = true;
      }
      const identity = readReplayPromptIdentity(record);
      if (identity) replayPrompts.push(identity);
      if (isTranscriptReplayUpdate(record.update)) {
        hasTranscriptHistory = true;
      }
      normalizer.apply({
        sessionId: metadata.sessionId,
        receivedAt: record.receivedAt,
        update: record.update,
      });
    }
    this.setNormalizer(metadata.sessionId, normalizer);
    const replay = normalizer.replay();
    const hasReplay = replay.messages.length > 0 || replay.entries.length > 0;
    const needsPromptReplayOverlay =
      (metadata.antigravityWorkspaceRebound && replayPrompts.length > 0)
      || hasProviderOnlyTurns
      || replayPrompts.some((prompt) => Boolean(prompt.steerMessageId || prompt.attachmentParts?.length));
    // Sparse rollouts already contain just the overlay. Mixed legacy rollouts
    // still need a separate projection to avoid merging old provider rows.
    const local = hasProviderOnlyTurns && hasNonOverlayUpdates
      ? new AcpSessionReplayNormalizer(this.normalizerOptionsFor(metadata))
      : undefined;
    const outcomes = hasProviderOnlyTurns ? new Map<string, AcpReplayTurnOutcome>() : undefined;
    if (outcomes) {
      for (const record of localUpdates) {
        local?.apply({ sessionId: metadata.sessionId, receivedAt: record.receivedAt, update: record.update });
        const { update, receivedAt } = record;
        const kind = readUpdateKind(update);
        if (typeof update.turnId === "string" && (kind === "turn_finished" || kind === "pwragent_turn_failed")) {
          const status = kind === "pwragent_turn_failed" ? "failed"
            : update.stopReason === "cancelled" ? "interrupted" : "completed";
          outcomes.set(update.turnId, { status, completedAt: readAcpUpdateTimestamp(update) ?? receivedAt });
        }
      }
    }
    return {
      isComplete:
        !hasMetadataOnlyPromptRecords && !hasProviderOnlyTurns
        && (hasTranscriptHistory || hasReplay)
        && replay.threadStatus === "idle",
      hasReplay,
      hasProviderOnlyTurns,
      antigravityReplayPrompts: needsPromptReplayOverlay ? replayPrompts : undefined,
      antigravityLocalReplay: hasProviderOnlyTurns ? local?.replay() ?? replay : undefined,
      antigravityTurnOutcomes: outcomes,
      terminalSnapshots,
    };
  }

  private workspaceHistory(metadata: AcpSessionMetadata) {
    return acpWorkspaceHistory(this.options.rolloutStore?.readUpdates({
      backendId: this.options.backendId,
      sessionId: metadata.sessionId,
    }) ?? [], metadata.antigravityWorkspaceRebound ? protocolSessionIdForMetadata(metadata) : undefined);
  }

  private async workspaceHistoryAsync(metadata: AcpSessionMetadata) {
    const store = this.options.rolloutStore;
    const params = { backendId: this.options.backendId, sessionId: metadata.sessionId };
    const records = store?.readUpdatesAsync
      ? await store.readUpdatesAsync(params)
      : store?.readUpdates(params) ?? [];
    return acpWorkspaceHistory(
      records,
      metadata.antigravityWorkspaceRebound ? protocolSessionIdForMetadata(metadata) : undefined,
    );
  }

  private markSessionHasConversationHistory(
    sessionId: string,
    receivedAt: number,
    options: AcpSessionMetadataUpdateOptions = {},
  ): boolean {
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (!metadata) return false;
    if (metadata.hasConversationHistory) return true;
    this.options.store.upsertSession({
      ...metadata,
      hasConversationHistory: true,
      updatedAt:
        options.touchActivity === false
          ? metadata.updatedAt
          : Math.max(metadata.updatedAt, receivedAt),
    });
    return true;
  }

  private updateSessionAvailableCommands(
    sessionId: string,
    update: Record<string, unknown>,
    receivedAt: number,
    options: AcpSessionMetadataUpdateOptions = {},
  ): void {
    this.grokSkillScans.delete(sessionId);
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (!metadata) {
      return;
    }
    const catalog = normalizeAvailableCommandsUpdate(
      update, this.options.backendId, metadata.grokProjectTrustRevoked ? false : undefined,
    );
    if (this.options.backendId === "acp:grok" && options.touchActivity === false
      && isDeepStrictEqual(catalog.availableCommands, metadata.availableCommands)
      && isDeepStrictEqual(catalog.availableSkills, metadata.availableSkills)
      && isDeepStrictEqual(catalog.grokCommandFiles, metadata.grokCommandFiles)) return;
    this.options.store.upsertSession({
      ...metadata,
      ...catalog,
      updatedAt:
        options.touchActivity === false
          ? metadata.updatedAt
          : Math.max(metadata.updatedAt, receivedAt),
    });
  }

  private captureRuntimeCapabilities(params: {
    source: BackendAcpRuntimeCapabilities["source"];
    result: unknown;
    privateMode?: boolean;
  }): BackendAcpRuntimeCapabilities | undefined {
    let initialize = this.runtimeCapabilities;
    if (this.options.antigravityWorkspaceCwd && this.options.transport.antigravityPlain !== true
      && params.source === "initialize" && initialize?.agentCapabilities) {
      // The worker fallback must discover HTTP again from this executable.
      initialize = { ...initialize, agentCapabilities: { ...initialize.agentCapabilities, mcp: undefined } };
    }
    let runtimeCapabilities = normalizeAcpRuntimeCapabilities({
      value: params.result,
      now: this.now(),
      source: params.source,
      initialize,
    });
    if (runtimeCapabilities && this.options.antigravityWorkspaceCwd
      && this.options.transport.antigravityPlain === true && this.dialect.plainHttpMcp) {
      runtimeCapabilities = {
        ...runtimeCapabilities,
        agentCapabilities: {
          ...runtimeCapabilities.agentCapabilities,
          mcp: { ...runtimeCapabilities.agentCapabilities?.mcp, http: true },
        },
      };
    }
    if (runtimeCapabilities) {
      const previous = this.runtimeCapabilities;
      const version = runtimeCapabilities.agentInfo?.version?.split(/[+-]/, 1)[0];
      if (this.options.backendId === "acp:antigravity") {
        this.antigravityReplayStorageSupported = Boolean(version && isAntigravityVersion(version)
          && compareAntigravityVersions(version, "1.5.19") >= 0);
      }
      // Keep the menu for model and option writes, but never carry a private
      // session's selected mode into another session's sparse reply.
      this.runtimeCapabilities = params.privateMode ? {
        ...runtimeCapabilities,
        modes: runtimeCapabilities.modes && {
          ...runtimeCapabilities.modes,
          currentModeId: previous?.modes?.currentModeId,
        },
        configOptions: runtimeCapabilities.configOptions?.map((option) => option.category === "mode"
          ? { ...option, currentValue: previous?.configOptions?.find((prior) => prior.id === option.id)?.currentValue }
          : option),
      } : runtimeCapabilities;
    }
    return this.runtimeCapabilities;
  }

  private isHiddenAntigravitySession(sessionId: string): boolean {
    return this.options.backendId === "acp:antigravity"
      && this.options.store.getSession(this.options.backendId, sessionId)?.hidden === true;
  }

  private notifyRuntimeCapabilities(result: unknown, event: {
    fromSessionLoad?: boolean;
    sessionId?: string;
    runtimeCapabilities?: BackendAcpRuntimeCapabilities;
    runtimeState?: BackendAcpSessionRuntimeState;
  }): void {
    const privateSession = event.sessionId && this.isHiddenAntigravitySession(event.sessionId);
    // Publish the private session's mode-neutral catalog once. Mode and
    // model replies afterward only apply to this session's own metadata.
    if (!event.runtimeCapabilities || (privateSession && event.runtimeCapabilities.source !== "session-new")) {
      return;
    }
    void Promise.resolve(
      this.options.onRuntimeCapabilities?.({
        ...(this.options.backendId === "acp:antigravity" ? { reportedModelMenu: replyReportsAcpModelMenu(result, event.runtimeCapabilities) } : {}),
        ...(event.fromSessionLoad ? { fromSessionLoad: true } : {}),
        sessionId: event.sessionId,
        runtimeCapabilities: event.runtimeCapabilities,
        runtimeState: privateSession ? undefined : event.runtimeState,
      }),
    ).catch(() => undefined);
  }

  private updateSessionRuntimeState(
    sessionId: string,
    runtimeState: BackendAcpSessionRuntimeState,
    options: AcpSessionMetadataUpdateOptions = {},
  ): void {
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (!metadata) {
      return;
    }
    this.options.store.upsertSession({
      ...metadata,
      acpRuntime: mergeAcpRuntimeState(metadata.acpRuntime, runtimeState),
      updatedAt:
        options.touchActivity === false
          ? metadata.updatedAt
          : Math.max(metadata.updatedAt, runtimeState.updatedAt ?? this.now()),
    });
  }

  private enqueueSessionNotification(
    sessionId: string,
    task: () => Promise<void> | void,
  ): Promise<void> {
    const run = (): Promise<void> | undefined => {
      try {
        const result = task();
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          return Promise.resolve(result).catch(() => undefined);
        }
        return undefined;
      } catch {
        return undefined;
      }
    };
    const previous = this.sessionNotificationQueues.get(sessionId);
    if (!previous) {
      // Start synchronously when idle so synchronous callbacks observe events
      // immediately; only track and serialize when an async callback suspends.
      const inFlight = run();
      if (!inFlight) {
        return Promise.resolve();
      }
      const tracked = inFlight.finally(() => {
        if (this.sessionNotificationQueues.get(sessionId) === tracked) {
          this.sessionNotificationQueues.delete(sessionId);
        }
      });
      this.sessionNotificationQueues.set(sessionId, tracked);
      return tracked;
    }
    const next = previous
      .catch(() => undefined)
      .then(() => run());
    const tracked = next.finally(() => {
      if (this.sessionNotificationQueues.get(sessionId) === tracked) {
        this.sessionNotificationQueues.delete(sessionId);
      }
    });
    this.sessionNotificationQueues.set(sessionId, tracked);
    return tracked;
  }

  private notifySessionUpdate(
    event: Parameters<NonNullable<AcpAgentClientOptions["onSessionUpdate"]>>[0],
  ): Promise<void> {
    return this.enqueueSessionNotification(event.sessionId, () =>
      this.options.onSessionUpdate?.(event),
    );
  }

  private async loadSessionFromAgent(
    metadata: AcpSessionMetadata,
    options: AcpSessionLoadOptions = {},
  ): Promise<unknown> {
    if (!this.canReloadOrResumeSession()) {
      return undefined;
    }
    const loadStartedAt = performance.now();
    const closeGeneration = this.sessionCloseGenerations.get(metadata.sessionId);
    const closedDuringLoad = () =>
      this.disposed || this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration;
    const cwd = metadata.cwd ?? process.cwd();
    const additionalDirectories =
      options.additionalDirectories
      ?? this.sessionAdditionalDirectories.get(metadata.sessionId)
      ?? metadata.additionalDirectories;
    this.assertAntigravityWorkspace(cwd, additionalDirectories);
    const protocolSessionId = protocolSessionIdForMetadata(metadata);
    const agentToolCatalogKey = this.options.agentToolCatalogKey?.();
    const jobMonitorCreationEnabled = this.jobMonitorCatalogRefreshSupported
      ? await this.options.readJobMonitorCreationPreference?.(metadata.sessionId) : undefined;
    const mcpRegistration = await this.buildMcpServers({
      cwd,
      sessionId: metadata.sessionId,
    });
    using pending = new PendingMcpRegistration(mcpRegistration);
    if (closedDuringLoad()) {
      return undefined;
    }
    if (this.supportsJobMonitorControl(metadata.sessionId) && !mcpRegistration.readListedJobMonitorCreation) {
      throw new Error("Couldn't reconnect PwrAgent's Job Monitor tools. Try sending the prompt again.");
    }
    const requestedMode = options.antigravityModeSelection;
    const savedMode = metadata.acpRuntime?.configValues?.mode ?? metadata.acpRuntime?.currentModeId;
    const fullAccessWorker = this.options.antigravityFullAccess === true;
    const mode = this.options.backendId === "acp:antigravity"
      ? (fullAccessWorker ? "default" : requestedMode ?? savedMode)
      : undefined;
    const loadState: AcpSessionLoadState = {
      replayedUpdates: 0,
      replayedTranscript: false,
      suppressTranscriptReplay: options.suppressTranscriptReplay === true,
      restoringAntigravityMode: Boolean(mode),
    };
    const mcpServerWireConfigs = this.sessionMcpWireConfigs(mcpRegistration);
    if (additionalDirectories?.length) {
      this.sessionAdditionalDirectories.set(metadata.sessionId, [...additionalDirectories]);
    } else {
      this.sessionAdditionalDirectories.delete(metadata.sessionId);
    }
    const wireAdditionalDirectories = await this.wireAdditionalDirectories(cwd, additionalDirectories);
    if (closedDuringLoad()) {
      return undefined;
    }
    const baseSessionParams: Record<string, unknown> = {
      cwd,
      mcpServers: mcpServerWireConfigs,
      sessionId: protocolSessionId,
      ...(wireAdditionalDirectories
        ? { additionalDirectories: wireAdditionalDirectories }
        : {}),
    };
    this.loadingSessions.set(protocolSessionId, loadState);
    let result: unknown;
    // One line per load splits a slow thread open between PwrAgent's setup,
    // the agent's reply, and Antigravity's mode confirmation.
    const requestStartedAt = performance.now();
    let requestMs: number | undefined;
    let modeConfirmMs: number | undefined;
    let loaded = false;
    let requestSent = true;
    try {
      if (this.protocolGeneration === ACP_PROTOCOL_VERSION_V2) {
        result = await this.options.transport.request("session/resume", {
          ...baseSessionParams,
          ...(options.preferResume ? {} : { replayFrom: { type: "start" } }),
        });
      } else if (
        this.supportsSessionResume()
        && (options.preferResume || !this.supportsSessionLoad())
      ) {
        try {
          result = await this.options.transport.request("session/resume", baseSessionParams);
        } catch (resumeError) {
          if (isAcpAuthError(resumeError) || !this.supportsSessionLoad()) {
            throw resumeError;
          }
          acpClientLog.info("ACP session/resume failed; falling back to session/load", {
            backendId: this.options.backendId,
            sessionId: metadata.sessionId,
            error: resumeError instanceof Error ? resumeError.message : String(resumeError),
          });
          result = await this.options.transport.request("session/load", baseSessionParams);
        }
      } else if (this.supportsSessionLoad()) {
        result = await this.options.transport.request("session/load", baseSessionParams);
      } else {
        requestSent = false;
        return undefined;
      }
      requestMs = performance.now() - requestStartedAt;
      if (closedDuringLoad()) {
        return undefined;
      }
      if (mode) {
        try {
          result = await this.confirmAntigravityMode(
            protocolSessionId,
            result,
            mode,
            (fullAccessWorker && savedMode !== undefined && savedMode !== "default")
              || (options.antigravityModeExplicit ?? (requestedMode !== undefined)),
          );
        } catch (error) {
          await this.closeUnconfirmedAntigravityWorker(metadata.sessionId, protocolSessionId, cwd);
          throw error;
        }
        modeConfirmMs = performance.now() - requestStartedAt - requestMs;
      }
      loaded = !closedDuringLoad();
    } finally {
      this.loadingSessions.delete(protocolSessionId);
      if (requestSent) {
        acpClientLog.info("acp_session_load_timing", {
          backendId: this.options.backendId,
          sessionId: metadata.sessionId,
          ok: loaded,
          elapsedMs: Math.round(performance.now() - loadStartedAt),
          setupMs: Math.round(requestStartedAt - loadStartedAt),
          ...(requestMs !== undefined ? { requestMs: Math.round(requestMs) } : {}),
          ...(modeConfirmMs !== undefined ? { modeConfirmMs: Math.round(modeConfirmMs) } : {}),
          replayedUpdates: loadState.replayedUpdates,
        });
      }
    }
    if (closedDuringLoad()) {
      if (this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration) {
        this.deleteNormalizer(metadata.sessionId);
      }
      return undefined;
    }
    if (loadState.replayedTranscript && !loadState.suppressTranscriptReplay) {
      this.sessionLoadReplays.set(protocolSessionId, {
        ...(loadState.lastTimestampedTranscriptAt !== undefined
          ? {
              lastTimestampedTranscriptAt:
                loadState.lastTimestampedTranscriptAt,
            }
          : {}),
      });
    }
    const runtimeCapabilities = this.captureRuntimeCapabilities({
      source: "session-load",
      result,
      privateMode: metadata.hidden && this.options.backendId === "acp:antigravity",
    });
    this.rememberSessionConfigOptions(protocolSessionId, result);
    this.rememberSessionModeMenu(protocolSessionId, result);
    // Antigravity keeps the append when reopening its own idle session.
    // A fresh client has no such evidence, even with a stored //system receipt.
    const systemOrientation = this.idleClosedSessions.has(metadata.sessionId)
      ? this.sessionMcpServers.get(metadata.sessionId)?.systemOrientation
      : undefined;
    this.rememberSessionMcpServers(metadata.sessionId, mcpRegistration, mcpServerWireConfigs, systemOrientation);
    pending.registration = undefined;
    await Promise.resolve(mcpRegistration.bindThread?.(metadata.sessionId));
    if (closedDuringLoad()) {
      if (this.sessionCloseGenerations.get(metadata.sessionId) !== closeGeneration) {
        this.deleteNormalizer(metadata.sessionId);
      }
      return undefined;
    }
    const loadedRuntime = this.runtimeStateFromResponse(result, this.now());
    const runtimeState = fullAccessWorker && loadedRuntime
      && (loadedRuntime.configValues?.mode ?? loadedRuntime.currentModeId) === "default"
      ? { ...loadedRuntime, currentModeId: "default", configValues: { ...loadedRuntime.configValues, mode: "default" } }
      : loadedRuntime;
    if (runtimeState) {
      this.updateSessionRuntimeState(metadata.sessionId, runtimeState, {
        touchActivity: false,
      });
      void Promise.resolve(
        this.options.onSessionRuntimeStateChange?.({
          fromSessionLoad: true,
          sessionId: metadata.sessionId,
          runtimeState,
        }),
      ).catch(() => undefined);
    }
    this.notifyRuntimeCapabilities(result, {
      fromSessionLoad: true,
      sessionId: metadata.sessionId,
      runtimeCapabilities,
      runtimeState,
    });
    this.loadedSessionCwds.set(protocolSessionId, cwd);
    if (!metadata.hidden && !this.sessionsWithoutFaithfulReload.has(metadata.sessionId)) {
      this.rememberJobMonitorCatalog(metadata.sessionId, mcpRegistration, jobMonitorCreationEnabled, true);
    }
    this.rememberAgentToolCatalogKey(metadata.sessionId, agentToolCatalogKey);
    this.touchSession(metadata.sessionId);
    return result;
  }

  private async confirmAntigravityMode(
    protocolSessionId: string,
    loadResult: unknown,
    selectedMode: string,
    explicitSelection: boolean,
  ): Promise<unknown> {
    // Antigravity 1.5.15's new worker reports Default in session/load,
    // even after the previous worker acknowledged a different mode.
    const capabilities = normalizeAcpRuntimeCapabilities({
      value: loadResult,
      now: this.now(),
      source: "session-load",
    });
    const mode = capabilities?.configOptions?.find((option) => option.id === "mode" && option.category === "mode");
    const currentMode = mode?.currentValue ?? capabilities?.modes?.currentModeId;
    if (currentMode === selectedMode) return loadResult;
    if (!mode?.values.some((option) => option.value === selectedMode)) {
      if (explicitSelection || (selectedMode === "default" && currentMode !== undefined)) {
        throw new Error(`Antigravity does not offer the "${selectedMode}" session mode.`);
      }
      return loadResult;
    }
    const restored = await this.options.transport.request("session/set_config_option", {
      sessionId: protocolSessionId,
      configId: mode.id,
      value: selectedMode,
    });
    this.assertAntigravityModeConfirmed(restored, selectedMode, explicitSelection ? "apply" : "restore");
    const loaded = asRecord(loadResult);
    const legacyModes = asRecord(loaded?.modes);
    return {
      ...loaded,
      ...asRecord(restored),
      ...(legacyModes ? { modes: { ...legacyModes, currentModeId: selectedMode } } : {}),
    };
  }

  private assertAntigravityModeConfirmed(result: unknown, mode: string, action: "apply" | "restore"): void {
    if (this.runtimeStateFromResponse(result, this.now())?.configValues?.mode !== mode) {
      throw new Error(`Antigravity did not ${action} the "${mode}" session mode.`);
    }
  }

  private async closeUnconfirmedAntigravityWorker(
    sessionId: string,
    protocolSessionId: string,
    cwd: string,
  ): Promise<void> {
    if (this.disposed) return;
    const pending = this.idleClosedSessions.get(sessionId);
    try {
      if (!this.supportsSessionClose()) throw new Error("Agent does not advertise session/close");
      await this.options.transport.request("session/close", { sessionId: protocolSessionId }, ACP_SESSION_CLOSE_REQUEST_TIMEOUT_MS);
      this.loadedSessionCwds.delete(protocolSessionId);
      if (pending) pending.workerOpen = false;
    } catch (error) {
      if (!this.disposed) {
        // Retain both facts: archive and idle cleanup still own a live worker,
        // and the next request must confirm its mode before using it.
        this.loadedSessionCwds.set(protocolSessionId, cwd);
        if (pending) pending.workerOpen = true;
        else this.idleClosedSessions.set(sessionId, { closed: Promise.resolve(), workerOpen: true });
        this.touchSession(sessionId);
      }
      acpClientLog.warn("could not close ACP worker after unconfirmed Antigravity mode", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private assertAntigravityWorkspace(cwd: string, additionalDirectories: readonly string[] | undefined): void {
    const scope = this.options.antigravityWorkspaceCwd;
    if (scope && (path.resolve(cwd) !== scope || additionalDirectories?.length)) {
      throw new Error("The Antigravity process cannot open a session outside its workspace.");
    }
  }

  /**
   * Merges user-attached `additionalDirectories` with any verified external Git
   * metadata directories (such as a linked worktree's shared `<repo>/.git`
   * common directory) for Antigravity wire requests only. These Git directories
   * are never persisted as user workspace folders or exposed to client FS
   * handlers, and identical worktree sessions still share workspace fronts.
   */
  private async wireAdditionalDirectories(
    cwd: string,
    additionalDirectories: readonly string[] | undefined,
  ): Promise<string[] | undefined> {
    if (!this.supportsAdditionalDirectories()) return undefined;
    const userDirs = additionalDirectories ? [...additionalDirectories] : [];
    const gitDirs = this.options.backendId === "acp:antigravity"
      ? await resolveAntigravitySandboxGitDirectories([cwd, ...userDirs])
      : [];
    const merged = [...userDirs, ...gitDirs];
    return merged.length > 0 ? merged : undefined;
  }

  /**
   * The agent process says whether it started with PwrAgent's bundled skills,
   * so the skill index names them as loaded only when they were. A transport
   * that cannot say leaves the backend's usual delivery.
   */
  private skillDeliveryOptions(): { skillDelivery: "native" | "listed" } | undefined {
    const loaded = this.options.transport.pwragentSkillsLoaded;
    return loaded === undefined ? undefined : { skillDelivery: loaded ? "native" : "listed" };
  }

  private sessionMcpWireConfigs(registration: AcpMcpServerRegistration): ReturnType<typeof toAcpMcpServerWireConfigs> {
    const servers = toAcpMcpServerWireConfigs(registration.servers);
    if (this.options.transport.antigravityPlain !== true || !registration.releaseSessionRegistration) return servers;
    return servers.map((server) => {
      if (server.name !== PWRAGENT_TOOL_NAMESPACE || !("type" in server) || server.type !== "http") return server;
      const identity = createHash("sha256").update(JSON.stringify(server)).digest("hex").slice(0, 16);
      return { ...server, name: ANTIGRAVITY_MCP_ALIAS_PREFIX + identity };
    });
  }

  private rememberSessionMcpServers(
    sessionId: string,
    registration: AcpMcpServerRegistration,
    wireConfigs: ReadonlyArray<{ name: string }>,
    systemOrientation?: string,
  ): void {
    const alias = registration.releaseSessionRegistration
      ? wireConfigs.find((server) => server.name.startsWith(ANTIGRAVITY_MCP_ALIAS_PREFIX))?.name
      : undefined;
    const agentNames = wireConfigs.map((server) => server.name === alias ? PWRAGENT_TOOL_NAMESPACE : server.name);
    const sent = new Set(agentNames);
    // A grant names a tool as the agent flattened it. When the servers behind
    // those names change, the same name can reach a different server.
    const previous = this.sessionMcpServers.get(sessionId);
    previous?.release?.();
    if (previous && !sameNames(previous.agentNames, agentNames)) {
      this.sessionMcpToolGrants.delete(sessionId);
    }
    this.sessionMcpServers.set(sessionId, {
      agentNames,
      systemOrientation,
      alias,
      release: registration.releaseSessionRegistration,
      ...(registration.managedConnectionsViaGateway ? { managedConnectionsViaGateway: true } : {}),
      readCapabilityOrientation: registration.readCapabilityOrientation,
      registeredNames: new Set(registration.servers
        .map((server) => server.name)
        .filter((name) => sent.has(name))),
      ...(registration.hostApprovesToolCall
        ? { hostApprovesToolCall: registration.hostApprovesToolCall }
        : {}),
    });
  }

  usesManagedMcpGateway(sessionId: string): boolean {
    return !this.disconnected
      && this.sessionMcpServers.get(sessionId)?.managedConnectionsViaGateway === true;
  }

  private rememberAgentToolCatalogKey(sessionId: string, key: string | undefined): void {
    if (key === undefined) this.sessionAgentToolCatalogKeys.delete(sessionId);
    else this.sessionAgentToolCatalogKeys.set(sessionId, key);
  }

  private rememberJobMonitorCatalog(
    sessionId: string,
    registration: AcpMcpServerRegistration,
    enabled: boolean | undefined,
    fromLoad: boolean,
  ): void {
    if (enabled !== undefined && registration.readListedJobMonitorCreation) {
      const firstRegistration = !this.jobMonitorCatalogs.has(sessionId);
      this.jobMonitorCatalogs.set(sessionId, {
        enabled,
        readListed: registration.readListedJobMonitorCreation,
        fromLoad,
      });
      if (firstRegistration) {
        void this.options.onJobMonitorControlReady?.(sessionId).catch(() => undefined);
      }
    } else {
      this.jobMonitorCatalogs.delete(sessionId);
    }
  }

  private clearSchedules(): void {
    for (const schedules of this.schedules.values()) schedules.cancel();
    this.schedules.clear();
  }

  private hasNativeBackgroundWork(sessionId: string, releaseTimers = false): boolean {
    const prompts = this.grokPrompts.get(sessionId);
    return Boolean(prompts?.awaited.size || prompts?.schedules.size)
      || (!releaseTimers && this.schedules.get(sessionId)?.pending === true)
      || this.grokBackgroundSessions.has(sessionId) || this.antigravityBackgroundCommands.has(sessionId);
  }

  /** Closing either provider's session stops its native background work. */
  private observeNativeBackgroundWork(sessionId: string, kind: string | undefined, update: Record<string, unknown>, receivedAt: number): void {
    if (this.options.backendId === "acp:grok" && kind === "background_tasks" && Array.isArray(update.tasks)) {
      const active = update.tasks.some((task: unknown) => {
        const status = asRecord(task)?.status;
        return status === "running" || status === "pending";
      });
      if (active) this.grokBackgroundSessions.add(sessionId);
      else if (this.grokBackgroundSessions.delete(sessionId)) this.resolveReadyTransfer(sessionId);
    }
    if (this.options.backendId !== "acp:antigravity") return;
    if (this.disposed || this.disconnected || !this.ownsSession(sessionId)
      || this.idleClosedSessions.get(sessionId)?.closeConfirmed) return;
    let schedules = this.schedules.get(sessionId);
    if (!schedules && (kind === "tool_call" || kind === "tool_call_update")) {
      schedules = new AntigravitySchedules((view, navigationChanged) => {
        this.options.onAntigravitySchedules?.(sessionId, view, navigationChanged);
        if (!view.summary) this.resolveReadyTransfer(sessionId);
      });
      this.schedules.set(sessionId, schedules);
    }
    schedules?.observe(kind, update, receivedAt);
    if ((kind !== "tool_call" && kind !== "tool_call_update")
      || typeof update.toolCallId !== "string") return;
    const active = this.antigravityBackgroundCommands.get(sessionId);
    if (update.name !== "run_command" && !active?.has(update.toolCallId)) return;
    if (update.status === "in_progress" || update.status === "pending") {
      const commands = active ?? new Set<string>();
      commands.add(update.toolCallId);
      this.antigravityBackgroundCommands.set(sessionId, commands);
    } else if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") {
      active?.delete(update.toolCallId);
      if (active?.size === 0) this.antigravityBackgroundCommands.delete(sessionId);
      this.resolveReadyTransfer(sessionId);
    }
  }

  /**
   * Whether an open session's MCP servers advertise another catalog than the
   * current one, such as the full one after this member became contained,
   * and a close and load can give it the current one. Calls outside the
   * current catalog are refused either way; this only fixes what the model
   * is shown.
   */
  private agentToolCatalogIsStale(sessionId: string): boolean {
    const advertised = this.sessionAgentToolCatalogKeys.get(sessionId);
    if (advertised === undefined) return false;
    const current = this.options.agentToolCatalogKey?.();
    return current !== undefined
      && current !== advertised
      && this.supportsSessionClose()
      && this.runtimeCapabilities?.agentCapabilities?.loadSession === true
      && !this.sessionsWithoutFaithfulReload.has(sessionId)
      && this.loadedSessionCwds.has(this.protocolSessionIdFor(sessionId));
  }

  /**
   * Close and load a session whose catalog is stale, so the agent starts its
   * MCP servers again and lists the current tools. A close that fails keeps
   * the session as it was.
   */
  private async refreshAgentToolCatalog(sessionId: string): Promise<boolean> {
    const protocolSessionId = this.protocolSessionIdFor(sessionId);
    if (!this.loadedSessionCwds.has(protocolSessionId)
      || this.pendingPermissionRequests.has(sessionId)
      || this.loadingSessions.has(protocolSessionId)
      || this.suppressedControlPromptSessions.has(protocolSessionId)
      || this.hasNativeBackgroundWork(sessionId)) return false;
    acpClientLog.info("reloading ACP session for a new agent tool catalog", {
      backendId: this.options.backendId,
      sessionId,
    });
    if (!await this.closeIdleSession(sessionId)) return false;
    await this.reopenIdleClosedSession(sessionId);
    return true;
  }

  private async prepareJobMonitorCatalog(sessionId: string): Promise<void> {
    const catalog = this.jobMonitorCatalogs.get(sessionId);
    const readPreference = this.options.readJobMonitorCreationPreference;
    if (!catalog || !readPreference) return;
    const enabled = await readPreference(sessionId);
    if (catalog.enabled === enabled
      && !this.agentToolCatalogIsStale(sessionId)
      && (!catalog.fromLoad || catalog.readListed() === enabled)) return;
    if (this.hasNativeBackgroundWork(sessionId)) {
      throw new Error("Wait for the agent's background work to finish, then send the prompt again to refresh its Job Monitor tools.");
    }
    if (this.supportsJobMonitorControl(sessionId) && await this.refreshAgentToolCatalog(sessionId)) {
      const refreshed = this.jobMonitorCatalogs.get(sessionId);
      const currentPreference = await readPreference(sessionId);
      if (refreshed?.enabled === currentPreference && refreshed.readListed() === currentPreference
        && !this.agentToolCatalogIsStale(sessionId)) return;
    }
    throw new Error("The agent couldn't refresh its Job Monitor tools. Try sending the prompt again.");
  }

  private isSessionLoaded(metadata: AcpSessionMetadata): boolean {
    const cwd = metadata.cwd ?? process.cwd();
    const protocolSessionId = protocolSessionIdForMetadata(metadata);
    return (
      this.loadedSessionCwds.has(protocolSessionId) &&
      this.loadedSessionCwds.get(protocolSessionId) === cwd
    );
  }

  private async buildMcpServers(params: {
    cwd: string;
    sessionId?: string;
    managedReview?: boolean;
    taskMonitor?: true;
  }): Promise<AcpMcpServerRegistration> {
    const registration = await this.options.mcpServers?.({
      backendId: this.options.backendId,
      cwd: params.cwd,
      runtimeCapabilities: this.runtimeCapabilities,
      sessionId: params.sessionId,
      ...(params.managedReview ? { managedReview: true } : {}),
      ...(params.taskMonitor ? { taskMonitor: true } : {}),
    });
    return Array.isArray(registration)
      ? { servers: registration }
      : registration ?? { servers: [] };
  }

  private startTrackedTurn(sessionId: string, turnId: string): AcpActiveTurn {
    if (this.disposed) {
      throw new Error("ACP client has been disposed.");
    }
    if (!isGrokWakePrompt(turnId) && (this.activeTurns.get(sessionId)?.grokWakeEvents || this.grokPrompts.get(sessionId)?.awaited.size)) {
      throw new ThreadTurnQueueDispatchBusy("A native Grok turn is already active or awaiting dispatch.");
    }
    if (this.activeTurns.has(sessionId)) {
      throw new Error("A turn is already active for this ACP session.");
    }
    const activeTurn: AcpActiveTurn = {
      reply: new AcpAssistantReply(),
      executor: this.options.backendId === "acp:antigravity"
        ? new AntigravityExecutorWatch(this.options.scheduleExecutorExpiry)
        : undefined,
      turnId,
      promptGeneration: 1,
    };
    this.promptPermissionScopes.delete(sessionId);
    this.activeTurns.set(sessionId, activeTurn);
    this.touchSession(sessionId);
    this.updateSessionStatus(sessionId, "active");
    return activeTurn;
  }

  private requestPromptWithTerminalGuard(params: {
    protocolSessionId: string;
    prompt: AcpPromptContentBlock[];
    sessionId: string;
    turnId: string;
    agentInstructions?: string;
    readAgentMemory?: () => Promise<string | undefined>;
    isCompactCommand?: boolean;
    onDispatch?: () => void;
  }): Promise<unknown> {
    const activeTurn = this.activeTurns.get(params.sessionId);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const clearGraceTimer = () => {
      if (!graceTimer) return;
      clearTimeout(graceTimer);
      if (activeTurn?.terminalResponseGraceTimer === graceTimer) {
        activeTurn.terminalResponseGraceTimer = undefined;
      }
      graceTimer = undefined;
    };
    const terminalResponseGuard = new Promise<never>((_resolve, reject) => {
      if (!activeTurn || activeTurn.turnId !== params.turnId) return;
      activeTurn.onTerminalUpdate = (error) => {
        if (activeTurn.terminalResponseGraceStarted || this.disposed) return;
        activeTurn.terminalResponseGraceStarted = true;
        const timer = setTimeout(() => {
          graceTimer = undefined;
          if (activeTurn.terminalResponseGraceTimer === timer) {
            activeTurn.terminalResponseGraceTimer = undefined;
          }
          if (this.disposed || this.activeTurns.get(params.sessionId) !== activeTurn) return;
          const displayName = this.options.agentDisplayName?.trim() || "ACP agent";
          reject(new AcpPromptNotClosedError(
            error?.message
              ?? `${displayName} reported that the turn ended, but its ACP prompt request did not close. The provider connection may be unavailable.`,
          ));
        }, ACP_TERMINAL_RESPONSE_GRACE_MS);
        timer.unref?.();
        graceTimer = timer;
        activeTurn.terminalResponseGraceTimer = timer;
      };
    });
    const cancelled = { stopReason: "cancelled" };
    let cancelledBeforePrompt = false;
    const localCancellation = new Promise<typeof cancelled>((resolve) => {
      if (activeTurn) activeTurn.cancelBeforePrompt = () => {
        clearGraceTimer();
        cancelledBeforePrompt = true;
        resolve(cancelled);
      };
    });
    // The tracked turn prevents a new idle close. Wait for one already in
    // flight before using the session, then check the catalog at dispatch.
    const reload = this.reloadBeforeRequest(params.sessionId);
    const sendPrompt = async () => {
      if (reload) await reload;
      if (cancelledBeforePrompt) return cancelled;
      // The agent keeps the block in the session's history, so a session
      // loaded again (after an idle close or an app restart) is not sent it
      // a second time. The stored record says what this agent session holds.
      // Provider commands must keep their leading slash command and arguments.
      const storedSession = this.options.store.getSession(
        this.options.backendId,
        params.sessionId,
      );
      const isProviderCommand =
        params.isCompactCommand === true
        || isAcpCompactPromptBlocks(params.prompt, storedSession?.availableCommands)
        || isAcpSlashCommandPrompt(params.prompt, storedSession?.availableCommands);
      const storedReceipt = storedSession?.agentInstructionsDigest;
      const instructions = isProviderCommand ? undefined : params.agentInstructions;
      const memory = !isProviderCommand && params.readAgentMemory
        ? await params.readAgentMemory()
        : undefined;
      if (cancelledBeforePrompt) return cancelled;
      if (this.jobMonitorCatalogs.has(params.sessionId)) {
        await this.prepareJobMonitorCatalog(params.sessionId);
      } else if (this.agentToolCatalogIsStale(params.sessionId)) {
        await this.refreshAgentToolCatalog(params.sessionId);
      }
      // Refresh can close and reopen the session with a new registration.
      const registration = this.sessionMcpServers.get(params.sessionId);
      const readOrientation = isProviderCommand ? undefined : registration?.readCapabilityOrientation;
      // A session without an orientation reader can dispatch in this tick.
      const orientation = readOrientation ? await readOrientation(this.skillDeliveryOptions()) : undefined;
      if (cancelledBeforePrompt) return cancelled;
      this.assertPromptAccess(params.sessionId);
      params.onDispatch?.();
      // A live compaction during preflight invalidates the receipt we read
      // earlier. The new prompt can establish a fresh receipt.
      const systemCapability = registration?.systemOrientation
        && (isProviderCommand || systemOrientationCovers(registration.systemOrientation, orientation))
        ? retainedSystemCapabilityReceipt(storedReceipt) : undefined;
      const priorReceipt = activeTurn?.compacted ? systemCapability : storedReceipt;
      const [lastPersona, lastOrientation] = (priorReceipt ?? "").split("/");
      const personaDigest = instructions === undefined ? lastPersona
        : agentInstructionsDigest(params.protocolSessionId, instructions) ?? "";
      const sendInstructions = instructions !== undefined && personaDigest !== lastPersona;
      const orientationDigest = orientation ? agentInstructionsDigest(params.protocolSessionId, orientation) : lastOrientation;
      const sendOrientation = Boolean(!systemCapability && orientation && orientationDigest !== lastOrientation);
      if (activeTurn) {
        activeTurn.compacted = false;
        activeTurn.cancelBeforePrompt = undefined;
        activeTurn.sentAgentMemory = Boolean(memory);
        if (this.options.backendId === "acp:opencode") activeTurn.openCodePromptId = randomUUID();
      }
      const audioSupported = acpRuntimeSupportsAudioPrompt(this.runtimeCapabilities);
      const filteredPrompt = params.prompt.filter((block) =>
        block.type !== "audio" || audioSupported || this.runtimeCapabilities?.agentCapabilities?.prompt?.audio === undefined,
      );
      let v2Waiter: PromiseWithResolvers<Record<string, unknown>> | undefined;
      if (this.protocolGeneration === ACP_PROTOCOL_VERSION_V2) {
        v2Waiter = Promise.withResolvers<Record<string, unknown>>();
        // Prevent unhandledRejection if disconnect, dispose(), or an error
        // state_update rejects v2Waiter before `await v2Waiter.promise` runs
        // (or if `session/prompt` rejects or returns `stopReason` directly).
        v2Waiter.promise.catch(() => undefined);
        this.v2PromptWaiters.set(params.sessionId, v2Waiter);
      }
      let result: unknown;
      try {
        result = await this.options.transport.request(
          "session/prompt",
          {
            sessionId: params.protocolSessionId,
            ...(activeTurn?.openCodePromptId ? { _meta: { [OPENCODE_PROMPT_ID_META]: activeTurn.openCodePromptId } } : {}),
            prompt: [
              ...(sendInstructions || sendOrientation
                ? textPrompt(buildAcpAgentInstructionBlock(
                    sendInstructions ? instructions : undefined,
                    sendOrientation ? orientation : undefined,
                  ))
                : []),
              ...filteredPrompt,
              ...(memory ? textPrompt(memory) : []),
            ],
          },
          ACP_TURN_PROMPT_REQUEST_TIMEOUT_MS,
        );
        if (activeTurn && this.dialect.id === "grok") {
          const id = readStringValue(asRecord(asRecord(result)?._meta), "promptId");
          if (id) activeTurn.grokPromptId = id;
        }
        // On ACP v2, `session/prompt` returns an immediate acknowledgement and
        // turn completion arrives via `state_update` (`state: "idle"`).
        if (v2Waiter) {
          const resultRecord = asRecord(result);
          if (typeof resultRecord?.stopReason === "string") {
            if (this.v2PromptWaiters.get(params.sessionId) === v2Waiter) {
              this.v2PromptWaiters.delete(params.sessionId);
            }
          } else {
            result = await v2Waiter.promise;
          }
        }
      } finally {
        clearGraceTimer();
        if (v2Waiter && this.v2PromptWaiters.get(params.sessionId) === v2Waiter) {
          this.v2PromptWaiters.delete(params.sessionId);
        }
      }
      // Terminal validation decides whether to save this candidate receipt.
      if ((sendInstructions || sendOrientation) && activeTurn && !activeTurn.compacted) {
        // A legacy row has just the persona digest. Store both in the same
        // receipt so an orientation change does not resend a persona.
        const digest = systemCapability ? `${personaDigest}${systemCapability}`
          : orientationDigest ? `${personaDigest}/${orientationDigest}` : personaDigest || undefined;
        activeTurn.pendingAgentInstructionsReceipt = digest ?? null;
      }
      return result;
    };
    return Promise.race([
      sendPrompt(),
      terminalResponseGuard,
      ...(activeTurn?.executor ? [activeTurn.executor.expired] : []),
      localCancellation,
    ]);
  }

  private finishTrackedTurn(
    sessionId: string,
    completedAt: number,
    options: {
      status?: "completed" | "interrupted";
      workspaceContextDelivered?: boolean;
      clearAgentInstructionsDigest?: boolean;
      acceptAgentInstructions?: boolean;
    } = {},
  ): {
    assistantText: string;
    completedAssistantMessage?: AppServerThreadMessageEntry;
    completedReasoning?: AppServerThreadReasoningEntry;
    replay: AppServerThreadReplay;
    turnId?: string;
  } {
    const activeTurn = this.activeTurns.get(sessionId);
    activeTurn?.executor?.pause();
    if (activeTurn?.terminalResponseGraceTimer) {
      clearTimeout(activeTurn.terminalResponseGraceTimer);
      activeTurn.terminalResponseGraceTimer = undefined;
    }
    if (activeTurn?.grokPromptId) this.grokPrompts.get(sessionId)?.settled.add(activeTurn.grokPromptId);
    const permissions = this.promptPermissionScopes.get(sessionId);
    if (options.status === "interrupted") {
      this.promptPermissionScope(sessionId).abort();
    } else if (permissions && !permissions.signal.aborted) {
      this.promptPermissionScopes.delete(sessionId);
      permissions.abort();
    }
    this.activeTurns.delete(sessionId);
    this.resolveReadyTransfer(sessionId);
    this.retireManagedReviewSession(sessionId);
    // The idle clock starts when the turn ends, not when it began.
    if (!this.disposed) this.touchSession(sessionId);
    const normalizer = this.normalizerFor(sessionId);
    const previousActiveAssistantId = normalizer.readActiveAssistantMessageId();
    const previousActiveReasoningId = normalizer.readActiveReasoningId();
    const replay = normalizer.recordTurnFinished(
      activeTurn?.turnId,
      completedAt,
      options.status ?? "completed",
    );
    const completedAssistantMessage = previousActiveAssistantId
      ? normalizer.readMessageEntry(previousActiveAssistantId)
      : undefined;
    const completedReasoning = previousActiveReasoningId
      ? normalizer.readReasoningEntry(previousActiveReasoningId)
      : undefined;
    // Use the existing idle write so remembering one accepted context block
    // or clearing delivered instructions after `/compact` does not introduce
    // another per-turn commit.
    this.updateSessionStatus(sessionId, "idle", this.now(), {
      workspaceContextDelivered: options.workspaceContextDelivered,
      clearAgentInstructionsDigest: options.clearAgentInstructionsDigest
        || ((this.options.backendId === "acp:opencode" || this.options.backendId === "acp:antigravity")
          && activeTurn?.compacted),
      deliveredAgentInstructions: options.acceptAgentInstructions && !activeTurn?.compacted
        ? activeTurn?.pendingAgentInstructionsReceipt : undefined,
    });
    return {
      assistantText: activeTurn?.reply.text ?? "",
      ...(completedAssistantMessage ? { completedAssistantMessage } : {}),
      ...(completedReasoning ? { completedReasoning } : {}),
      replay,
      turnId: activeTurn?.turnId,
    };
  }

  private promptResponseError(
    sessionId: string,
    result: unknown,
  ): Error | undefined {
    if (promptWasCancelled(result)) {
      return;
    }
    const activeTurn = this.activeTurns.get(sessionId);
    if (activeTurn?.executor?.error) return activeTurn.executor.error;
    if (activeTurn?.reply.hasText) {
      return acpAssistantTextError(this.options.backendId, activeTurn.reply.finalMessage);
    }
    if (
      activeTurn?.hasAssistantImage
      || activeTurn?.isCompactCommand
      || activeTurn?.compacted
    ) {
      return;
    }

    const displayName = this.options.agentDisplayName?.trim() || "ACP agent";
    const version = this.runtimeCapabilities?.agentInfo?.version?.trim();
    if (this.options.backendId === "acp:kimi") {
      return new Error(
        `${displayName} ended the turn without a response.${
          version ? ` Kimi Code CLI ${version}` : " This Kimi Code CLI"
        } may be out of date or incompatible with the selected model. Update Kimi, refresh the model catalog, and try again.`,
      );
    }
    return new Error(
      `${displayName} ended the turn without a response. Refresh the provider model catalog and try again.`,
    );
  }

  /**
   * Context only grows between compactions, so a live fill below half the
   * last one the session reported means the agent compacted. Kimi, Qwen and
   * Gemini each report the current fill as `used`.
   */
  private contextFillHalved(
    sessionId: string,
    protocolSessionId: string,
    update: Record<string, unknown>,
    updateKind: string | undefined,
  ): boolean {
    if (updateKind !== "usage_update") return false;
    const used = update.used;
    if (typeof used !== "number" || !Number.isFinite(used)) return false;
    const previous = this.sessionContextFill.get(sessionId);
    this.sessionContextFill.set(sessionId, { protocolSessionId, used });
    return previous?.protocolSessionId === protocolSessionId
      && used < previous.used / 2;
  }

  /**
   * Live compaction can invalidate prompt delivery before the turn ends.
   * Keep the provider's system append receipt and skip duplicate reports.
   */
  private clearDeliveredPromptInstructions(sessionId: string): void {
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    const digest = retainedSystemCapabilityReceipt(metadata?.agentInstructionsDigest);
    if (!metadata || metadata.agentInstructionsDigest === digest) {
      return;
    }
    const { agentInstructionsDigest: _previous, ...rest } = metadata;
    this.options.store.upsertSession({
      ...rest,
      ...(digest ? { agentInstructionsDigest: digest } : {}),
    });
  }

  private recordPromptFailure(
    sessionId: string,
    turnId: string,
    error: unknown,
  ): AppServerThreadReplay {
    const { message, ...codes } = acpTurnError(error);
    const receivedAt = this.now();
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (metadata) {
      this.options.store.upsertSession({
        ...metadata,
        lastError: error instanceof AcpAssistantTextError ? error.sessionMessage : message,
        status: "idle",
        updatedAt: Math.max(metadata.updatedAt, receivedAt),
      });
    }
    this.appendHistoryUpdate(sessionId, receivedAt, {
      kind: "pwragent_turn_failed",
      ...codes,
      turnId,
      error: message,
    });
    return this.normalizerFor(sessionId).recordTurnFailed({
      ...codes,
      sessionId,
      turnId,
      error: message,
      receivedAt,
    });
  }

  private appendHistoryUpdate(
    sessionId: string,
    receivedAt: number,
    update: Record<string, unknown>,
  ): void {
    if (!this.options.rolloutStore) return;
    // A bound Grok session already carries its native replay identity.
    const boundSessionId = this.agentSessionIdsByAppSessionId.get(sessionId);
    const metadata = this.dialect.id === "grok" && boundSessionId !== undefined
      ? undefined
      : this.options.store.getSession(this.options.backendId, sessionId);
    const protocolSessionId = metadata ? protocolSessionIdForMetadata(metadata) : boundSessionId ?? sessionId;
    const verifiedReplay = this.sessionLoadReplays.get(protocolSessionId);
    if (
      this.options.backendId === "acp:antigravity"
      && metadata && !metadata.hidden
      && this.antigravityReplayStorageSupported
      && !this.sessionsWithoutFaithfulReload.has(sessionId)
    ) {
      // ACP history belongs to Antigravity from 1.5.19 onward. A missing
      // capability advertisement must not restore full local recording.
      const retained = retainAntigravityHistoryUpdate(update);
      if (!retained) return;
      update = retained;
    } else if (verifiedReplay?.lastTimestampedTranscriptAt !== undefined) {
      // Other ACP builds stop duplicating native history after this exact
      // session has replayed timestamped history successfully.
      const identity = readReplayPromptIdentity({ type: "update", receivedAt, update });
      if (!identity) return;
      const lightweightAttachments = persistableAttachmentParts(identity.attachmentParts);
      if (this.options.backendId === "acp:antigravity") {
        // The provider owns the transcript. Keep only the metadata required
        // to recognize local prompt boundaries and lightweight attachment refs
        // on its next replay.
        update = {
          kind: "pwragent_antigravity_prompt_identity",
          turnId: identity.turnId,
          messageId: identity.steerMessageId,
          textDigest: identity.textDigest,
          ...(lightweightAttachments?.length ? { attachmentParts: lightweightAttachments } : {}),
        };
      } else if (lightweightAttachments?.length) {
        update = {
          kind: "pwragent_prompt_attachments",
          turnId: identity.turnId,
          textDigest: identity.textDigest,
          attachmentParts: lightweightAttachments,
        };
      } else {
        return;
      }
    }
    this.options.rolloutStore.appendUpdate({
      backendId: this.options.backendId,
      sessionId,
      receivedAt,
      update: this.managedReviewRolloutUpdate(sessionId, update),
    });
  }

  private managedReviewRolloutUpdate(
    sessionId: string,
    update: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!this.managedReviewLedgerSessions.has(sessionId)) return update;
    const kind = readUpdateKind(update);
    if (kind !== "tool_call" && kind !== "tool_call_update") return update;

    const id = readAcpToolCallId(update);
    let calls = this.managedReviewLedgerToolCalls.get(sessionId);
    const knownName = id ? calls?.get(id) : undefined;
    const prefix = `mcp_${PWRAGENT_TOOL_NAMESPACE}_`;
    const toolName = knownName ?? [
      readAcpMcpToolName(update), readAcpProviderTool(update)?.name,
      update.name, update.toolName, update.title,
    ].flatMap((name) => typeof name === "string"
      ? [name.startsWith(prefix) ? name.slice(prefix.length) : name]
      : []).find(isManagedReviewLedgerToolName);
    if (!toolName) return update;
    if (id && !knownName) {
      if (!calls) {
        calls = new Map();
        this.managedReviewLedgerToolCalls.set(sessionId, calls);
      }
      calls.set(id, toolName);
    }
    // Completion updates can carry a result without repeating the tool name.
    // Write only transcript bookkeeping, including for future updates by ID.
    return {
      sessionUpdate: kind,
      ...(id ? { toolCallId: id } : {}),
      title: toolName,
      status: update.status,
    };
  }

  private updateSessionStatus(
    sessionId: string,
    status: AcpSessionMetadata["status"],
    receivedAt = this.now(),
    options: AcpSessionMetadataUpdateOptions & {
      workspaceContextDelivered?: boolean;
      clearAgentInstructionsDigest?: boolean;
      deliveredAgentInstructions?: string | null;
    } = {},
  ): void {
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (!metadata) {
      return;
    }
    const { agentInstructionsDigest, ...rest } = metadata;
    const digest = options.clearAgentInstructionsDigest
      ? retainedSystemCapabilityReceipt(agentInstructionsDigest)
      : options.deliveredAgentInstructions === undefined
        ? agentInstructionsDigest : options.deliveredAgentInstructions;
    this.options.store.upsertSession({
      ...rest,
      ...(digest
        ? { agentInstructionsDigest: digest }
        : {}),
      status,
      ...(options.workspaceContextDelivered ? { antigravityWorkspaceContextDelivered: true } : {}),
      updatedAt:
        options.touchActivity === false
          ? metadata.updatedAt
          : Math.max(metadata.updatedAt, receivedAt),
    });
  }

  private updateSessionTitleFromAcpUpdate(
    sessionId: string,
    update: Record<string, unknown>,
    receivedAt: number,
    options: AcpSessionMetadataUpdateOptions = {},
  ): string | undefined {
    const title = stripAgentMemoryChunk(readAcpTopicTitle(update) ?? "").text;
    if (!title) {
      return undefined;
    }
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (!metadata || metadata.title === title) {
      return undefined;
    }
    const currentTitleSource =
      metadata.titleSource ??
      (!metadata.title.trim() || metadata.title === "Untitled thread"
        ? "fallback"
        : "derived");
    if (currentTitleSource !== "fallback" && metadata.promptPlaceholderTitle !== true) {
      return undefined;
    }
    const { promptPlaceholderTitle: _placeholder, ...restMetadata } = metadata;
    this.options.store.upsertSession({
      ...restMetadata,
      title,
      titleSource: "derived",
      updatedAt:
        options.touchActivity === false
          ? metadata.updatedAt
          : Math.max(metadata.updatedAt, receivedAt),
    });
    return title;
  }

  private rememberSessionIds(metadata: AcpSessionMetadata): void {
    this.options.assertSessionOwner?.(metadata.sessionId);
    const protocolSessionId = protocolSessionIdForMetadata(metadata);
    this.agentSessionIdsByAppSessionId.set(metadata.sessionId, protocolSessionId);
    this.appSessionIdsByAgentSessionId.set(protocolSessionId, metadata.sessionId);
    if (metadata.hidden !== true) {
      this.retainableSessionIds.add(metadata.sessionId);
    }
  }

  private protocolSessionIdFor(sessionId: string): string {
    this.options.assertSessionOwner?.(sessionId);
    const metadata = this.options.store.getSession(this.options.backendId, sessionId);
    if (metadata) {
      this.rememberSessionIds(metadata);
      return protocolSessionIdForMetadata(metadata);
    }
    return this.agentSessionIdsByAppSessionId.get(sessionId) ?? sessionId;
  }

  private assertPromptAccess(sessionId: string): void {
    if (this.disposed) {
      throw new Error("ACP client has been disposed.");
    }
    this.options.assertQuotaAvailable?.(sessionId);
    const fullAccess = this.options.antigravityFullAccess;
    if (fullAccess !== undefined) {
      this.options.assertSessionOwner?.(sessionId);
      const session = this.options.store.getSession(this.options.backendId, sessionId);
      if (!session || fullAccess !== (acpSessionExecutionMode(session) === "full-access")) {
        throw new Error("The Antigravity process does not match the thread's applied access. Try again.");
      }
      return;
    }
    const processMode = this.options.processExecutionMode;
    if (processMode !== undefined) {
      this.options.assertSessionOwner?.(sessionId);
      const session = this.options.store.getSession(this.options.backendId, sessionId);
      if (!session || acpSessionExecutionMode(session) !== processMode) {
        const label = this.processExecutionModeLabel();
        throw new Error(`The ${label} process does not match the thread's applied access. Try again.`);
      }
    }
  }

  private processExecutionModeLabel(): string {
    const configured = this.options.agentDisplayName?.trim();
    if (configured) return configured;
    if (this.options.backendId === "acp:grok") return "Grok";
    if (this.options.backendId === "acp:opencode") return "OpenCode";
    return "ACP";
  }

  private assertWorkspaceAllowed(directories: readonly (string | undefined)[]): void {
    const refusedRoots = this.options.refusedWorkspaceRoots;
    if (!refusedRoots?.length) return;
    for (const raw of directories) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const candidate = canonicalOutpostPath(raw.trim());
      const candidatePrefix = candidate.endsWith(path.sep) ? candidate : candidate + path.sep;
      for (const refused of refusedRoots) {
        if (/[*?[\]]/u.test(refused)) continue;
        const normalized = canonicalOutpostPath(refused);
        const normalizedPrefix = normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
        if (
          candidate === normalized
          || candidate.startsWith(normalizedPrefix)
          || normalized.startsWith(candidatePrefix)
        ) {
          throw new Error("This Outpost refuses a working directory inside or containing its own state or Codex home.");
        }
      }
    }
  }

  private appSessionIdFor(protocolSessionId: string): string {
    return this.appSessionIdsByAgentSessionId.get(protocolSessionId) ?? protocolSessionId;
  }
}

function protocolSessionIdForMetadata(metadata: AcpSessionMetadata): string {
  return metadata.agentSessionId ?? metadata.sessionId;
}

function withAcpSessionUpdateEnvelopeMetadata(
  update: Record<string, unknown> | undefined,
  envelopeMeta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!update || !envelopeMeta) {
    return update;
  }
  const updateMeta = asRecord(update._meta);
  return {
    ...update,
    _meta: {
      ...envelopeMeta,
      ...updateMeta,
    },
  };
}

function readUpdateKind(update: Record<string, unknown>): string | undefined {
  const kind =
    update.sessionUpdate ?? update.session_update ?? update.kind ?? update.type;
  return typeof kind === "string" ? kind : undefined;
}

function isAcpSessionReplayUpdate(update: Record<string, unknown>): boolean {
  const meta = asRecord(update._meta);
  return meta?.isReplay === true || meta?.is_replay === true;
}

function isProviderTranscriptReplayUpdate(
  update: Record<string, unknown>,
): boolean {
  if (!isTranscriptReplayUpdate(update)) {
    return false;
  }
  return (
    readUpdateKind(update) !== "user_message_chunk" ||
    !isAcpUserBoilerplateMessage(readUpdateText(update))
  );
}

function isConversationHistoryUpdate(update: Record<string, unknown>): boolean {
  const kind = readUpdateKind(update);
  return (
    kind === "pwragent_user_prompt" ||
    kind === "pwragent_steered_user_prompt" ||
    kind === "user_message_chunk" ||
    kind === "agent_message_chunk" ||
    kind === "agent_thought_chunk"
  );
}

function isTranscriptReplayUpdate(update: Record<string, unknown>): boolean {
  const kind = readUpdateKind(update);
  return (
    isConversationHistoryUpdate(update) ||
    kind === "plan" ||
    kind === "tool_call" ||
    kind === "tool_call_update" ||
    kind === "file" ||
    kind === "terminal" ||
    kind === "turn_completed" ||
    kind === "turn_finished" ||
    kind === "pwragent_turn_failed"
  );
}

function readUpdateText(update: Record<string, unknown>): string | undefined {
  if (typeof update.text === "string") {
    return update.text;
  }
  if (typeof update.outputText === "string") {
    return update.outputText;
  }
  if (typeof update.output_text === "string") {
    return update.output_text;
  }
  return readAcpContentText(update.content);
}

function normalizeAvailableCommandsUpdate(
  update: Record<string, unknown>,
  backend: AcpBackendId,
  projectTrusted?: boolean,
): Pick<AcpSessionMetadata, "availableCommands" | "availableSkills" | "grokCommandFiles"> {
  const rawCommands = Array.isArray(update.availableCommands)
    ? update.availableCommands
    : Array.isArray(update.available_commands)
      ? update.available_commands
      : [];
  const commands = new Map<string, AppServerAvailableCommandSummary>();

  const skills = backend === "acp:grok" ? new Map<string, AppServerSkillSummary>() : undefined;
  const files = new Map<string, NonNullable<AcpSessionMetadata["grokCommandFiles"]>[number]>();
  for (const rawCommand of rawCommands) {
    const command = asRecord(rawCommand);
    const name = readNonEmptyString(command, "name");
    if (!name) {
      continue;
    }
    const description = readNonEmptyString(command, "description");
    const aliases = readStringArray(command?.aliases);
    // ACP's command `input` is `{ hint }` (v2 adds `type: "text"`). Qwen
    // sends an empty hint for commands that take nothing.
    const argumentHint = readNonEmptyString(asRecord(command?.input), "hint");
    if (skills && command) {
      const skill = grokAdvertisedSkill(command);
      if (projectTrusted === false && skill?.scope === "repo") continue;
      const workflowPath = readNonEmptyString(asRecord(command._meta), "workflowPath");
      if (skill?.path) {
        skills.set(skill.path, skill);
        files.set(name, { name, path: skill.path, ...(skill.scope ? { scope: skill.scope } : {}) });
      } else if (workflowPath) {
        files.set(name, { name, path: workflowPath });
      }
    }
    commands.set(name, {
      name,
      backend,
      scope: "session",
      source: "provider",
      ...(description ? { description } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(argumentHint ? { argumentHint } : {}),
    });
  }

  return {
    availableCommands: [...commands.values()],
    ...(skills ? { availableSkills: [...skills.values()], grokCommandFiles: [...files.values()] } : {}),
  };
}

function readNonEmptyString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function acpSessionThreadStatus(
  status: AcpSessionMetadata["status"],
  fallback: AppServerThreadReplay["threadStatus"],
): AppServerThreadReplay["threadStatus"] {
  return status === "active" || status === "idle" || status === "unknown"
    ? status
    : fallback;
}

function mergeAcpRuntimeState(
  existing: BackendAcpSessionRuntimeState | undefined,
  update: BackendAcpSessionRuntimeState,
): BackendAcpSessionRuntimeState {
  return {
    ...existing,
    ...update,
    configValues: {
      ...(existing?.configValues ?? {}),
      ...(update.configValues ?? {}),
    },
  };
}

type AcpPermissionOption = {
  optionId: string;
  name?: string;
  kind?: string;
  securityWarning?: string;
};

function readPermissionOptions(
  value: unknown,
  dialect?: AcpDialect,
): AcpPermissionOption[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((option) => {
    const record = asRecord(option);
    const optionId = record?.optionId;
    if (!record || typeof optionId !== "string" || !optionId.trim()) {
      return [];
    }
    const normalized: AcpPermissionOption = { optionId };
    if (typeof record.name === "string") {
      normalized.name = record.name;
    }
    if (typeof record.kind === "string") {
      normalized.kind = record.kind;
    }
    const warning = dialect?.extractPermissionOptionWarning?.(record);
    if (warning) {
      normalized.securityWarning = warning;
    }
    return [normalized];
  });
}

function isApprovalGrantedResponse(response: unknown): boolean {
  if (response === true) {
    return true;
  }
  const record = asRecord(response);
  if (!record) {
    return false;
  }
  const decision = record.decision ?? record.outcome;
  return decision === "accept"
    || decision === "accept_for_session"
    || decision === "acceptForSession"
    || decision === "approve"
    || decision === "allow"
    || decision === "allow_once"
    || decision === "allow_always"
    || decision === "approved"
    || decision === "selected";
}

function isSessionScopedApprovalResponse(response: unknown): boolean {
  const record = asRecord(response);
  if (!record) {
    return false;
  }
  const decision = record.decision ?? record.outcome;
  return decision === "accept_for_session"
    || decision === "acceptForSession"
    || decision === "allow_always";
}

function isAcpAuthError(error: unknown): boolean {
  const record = asRecord(error);
  if (record?.code === -32000) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /authentication\s+required|unauthorized|-32000/i.test(message);
}

function approvalRequesterNameForOptions(options: Pick<
  AcpAgentClientOptions,
  "agentDisplayName" | "backendId"
>): string {
  const configured = options.agentDisplayName?.trim();
  if (configured) {
    return configured;
  }
  const backendName = options.backendId
    .replace(/^acp:/, "")
    .split(/[-_:]+/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ")
    .trim();
  return backendName || "ACP agent";
}

function permissionPrompt(
  requesterName: string,
  title: string,
  toolCall: Record<string, unknown>,
  command?: string,
): string {
  const contentText = readToolCallText(toolCall.content);
  if (
    contentText &&
    (!readAcpToolContentCommand(toolCall) || isApprovalPromptText(contentText))
  ) {
    if (isApprovalPromptText(contentText)) {
      const runningMatch = /^([\s\S]*?^Requesting approval to Running:\s*)([\s\S]+)$/im.exec(
        contentText,
      );
      if (runningMatch) {
        const cleanRunningCommand = unwrapAutomaticAcpCommand(runningMatch[2]);
        return cleanRunningCommand
          ? `${runningMatch[1]}${cleanRunningCommand}`
          : `${requesterName} wants to run a command`;
      }
    }
    const cleanContentText = unwrapAutomaticAcpCommand(contentText);
    if (cleanContentText) {
      return cleanContentText;
    }
  }
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim() : undefined;
  const trimmedTitle = title.trim();
  const trimmedCommand = command?.trim();
  if (kind?.toLowerCase() === "execute") {
    const strippedTitle = unwrapAutomaticAcpCommand(stripLeadingExecuteVerb(trimmedTitle)) ?? "";
    const normalizedTitle = normalizeWhitespace(strippedTitle);
    const normalizedUnwrappedTitle = normalizeWhitespace(stripPermissionShellLauncher(strippedTitle));
    const normalizedCommand = trimmedCommand ? normalizeWhitespace(trimmedCommand) : "";
    const normalizedUnwrappedCommand = trimmedCommand
      ? normalizeWhitespace(stripPermissionShellLauncher(trimmedCommand))
      : "";
    const isGenericExecuteTitle =
      !normalizedTitle
      || normalizedTitle === "ACP tool call"
      || /^(?:a\s+)?(?:shell\s+)?command$/i.test(normalizedTitle)
      || isGenericShellToolTitle(normalizedTitle);
    const titleDuplicatesCommand = Boolean(
      normalizedCommand
      && (normalizedTitle === normalizedCommand
        || normalizedUnwrappedTitle === normalizedCommand
        || normalizedUnwrappedTitle === normalizedUnwrappedCommand),
    );
    if (titleDuplicatesCommand || isGenericExecuteTitle) {
      return `${requesterName} wants to run a command`;
    }
    return `${requesterName} wants to run ${strippedTitle}`;
  }
  return kind
    ? `${requesterName} wants to run ${kind}: ${title}`
    : `${requesterName} wants to run ${title}`;
}

function stripLeadingExecuteVerb(value: string): string {
  const match = /^(?:run|execute)\s+([\s\S]+)$/i.exec(value);
  return match?.[1]?.trim() ?? value;
}

function stripPermissionShellLauncher(command: string): string {
  const match = command.match(
    /^(?:\/[/\w]*\/)?(?:bash|zsh|sh|dash|ksh|tcsh|fish)\s+-lc\s+(['"])([\s\S]*)\1\s*$/,
  );
  return match ? match[2] : command;
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function readPermissionCwd(toolCall: Record<string, unknown>): string | undefined {
  const rawInput = asRecord(toolCall.rawInput);
  const args = asRecord(toolCall.args);
  for (const source of [toolCall, rawInput, args]) {
    if (!source) continue;
    for (const key of ["cwd", "Cwd", "workingDirectory", "working_directory"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return undefined;
}

function readPermissionBypassSandbox(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): boolean {
  const sources = [
    asRecord(toolCall.rawInput),
    asRecord(toolCall.args),
    toolCall,
    params,
    asRecord(toolCall._meta),
    asRecord(params._meta),
  ];
  for (const source of sources) {
    if (!source) continue;
    for (const key of [
      "BypassSandbox",
      "bypassSandbox",
      "bypass_sandbox",
      "dangerouslyDisableSandbox",
      "dangerously_disable_sandbox",
      "withEscalatedPermissions",
      "with_escalated_permissions",
    ]) {
      const value = source[key];
      if (value === true || (typeof value === "string" && value.trim().toLowerCase() === "true")) {
        return true;
      }
    }
    for (const key of ["sandboxPermissions", "sandbox_permissions"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim().toLowerCase() === "require_escalated") {
        return true;
      }
    }
  }
  return false;
}

function readPermissionBlockedPath(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): string | undefined {
  const sources = [
    params,
    toolCall,
    asRecord(toolCall.rawInput),
    asRecord(toolCall.args),
    asRecord(toolCall._meta),
    asRecord(params._meta),
  ];
  for (const source of sources) {
    if (!source) continue;
    for (const key of ["blockedPath", "blocked_path"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return undefined;
}

const MAX_PERMISSION_REASON_CHARS = 500;

function readPermissionReason(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  options: { isMcpTool: boolean },
): string | undefined {
  const protocolSources = [
    params,
    toolCall,
    asRecord(toolCall._meta),
    asRecord(params._meta),
  ];
  const protocolKeys = ["reason", "justification", "decisionReason", "decision_reason", "message"];
  for (const source of protocolSources) {
    if (!source) continue;
    for (const key of protocolKeys) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) {
        return formatPermissionReason(value);
      }
    }
  }
  if (options.isMcpTool) {
    return undefined;
  }
  // Never read generic tool arguments such as `message` or `reason` from
  // rawInput/args (e.g. send_message, git_commit, close_issue); only explicit
  // escalation-justification keys belong in approval prose.
  const toolInputSources = [
    asRecord(toolCall.rawInput),
    asRecord(toolCall.args),
  ];
  const toolInputKeys = ["justification", "decisionReason", "decision_reason"];
  for (const source of toolInputSources) {
    if (!source) continue;
    for (const key of toolInputKeys) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) {
        return formatPermissionReason(value);
      }
    }
  }
  return undefined;
}

function formatPermissionReason(value: string): string {
  const redacted = redactSecretStringValue(value.trim());
  if (redacted.length <= MAX_PERMISSION_REASON_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_PERMISSION_REASON_CHARS - 1).trimEnd()}…`;
}

function readPermissionDirectWarning(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): string | undefined {
  const sources = [
    params,
    toolCall,
    asRecord(toolCall._meta),
    asRecord(params._meta),
  ];
  for (const source of sources) {
    if (!source) continue;
    for (const key of ["securityWarning", "security_warning", "riskWarning", "warning"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return undefined;
}

function isApprovalPromptText(text: string): boolean {
  return /^Requesting approval to Running:\s*/imu.test(text);
}

function readToolCallText(value: unknown): string | undefined {
  return readAcpToolText(value);
}

function extractPermissionCommand(
  title: string,
  toolCall: Record<string, unknown>,
): { command: string; source: "structured" | "title" } {
  const structured = readAcpToolCommand(toolCall);
  if (structured !== undefined) {
    return { command: structured, source: "structured" };
  }
  return { command: title, source: "title" };
}

function readPermissionDestructiveHint(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): boolean {
  const sources = [
    asRecord(toolCall.annotations),
    asRecord(params.annotations),
    toolCall,
    params,
  ];
  for (const source of sources) {
    if (!source) continue;
    if (source.destructiveHint === true || source.destructive_hint === true || source.destructive === true) {
      return true;
    }
  }
  return false;
}

function readPermissionReadOnlyHint(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): boolean | undefined {
  const sources = [
    asRecord(toolCall.annotations),
    asRecord(params.annotations),
    toolCall,
    params,
  ];
  for (const source of sources) {
    if (!source) continue;
    if (typeof source.readOnlyHint === "boolean") return source.readOnlyHint;
    if (typeof source.read_only_hint === "boolean") return source.read_only_hint;
  }
  return undefined;
}

function permissionOutcomeFromResponse(
  response: unknown,
  options: AcpPermissionOption[],
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const decision = asRecord(response)?.decision;
  if (typeof decision !== "string") {
    return cancelledPermissionOutcome();
  }
  if (decision === "cancel") {
    return cancelledPermissionOutcome();
  }
  const optionId = selectPermissionOptionId(decision, options);
  return optionId
    ? { outcome: { outcome: "selected", optionId } }
    : cancelledPermissionOutcome();
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = [...new Set(left)].sort();
  const sortedRight = [...new Set(right)].sort();
  return sortedLeft.length === sortedRight.length
    && sortedLeft.every((name, index) => name === sortedRight[index]);
}

function allowOncePermissionOptionId(options: AcpPermissionOption[]): string | undefined {
  return options.find((option) => option.kind === "allow_once")?.optionId;
}

/** Offers a conversation-scoped grant when the agent can allow once but never always. */
function withThreadToolGrantOption(
  options: AcpPermissionOption[],
  label = "Allow for this conversation",
): AcpPermissionOption[] {
  if (!allowOncePermissionOptionId(options) || options.some((option) => option.kind === "allow_always")) {
    return options;
  }
  const grant: AcpPermissionOption = {
    optionId: ACP_THREAD_TOOL_GRANT_OPTION_ID,
    name: label,
    kind: "allow_always",
  };
  const firstReject = options.findIndex((option) => option.kind?.startsWith("reject"));
  return firstReject < 0
    ? [...options, grant]
    : [...options.slice(0, firstReject), grant, ...options.slice(firstReject)];
}

/** The operator chose the thread grant PwrAgent added to this request. */
function isThreadToolGrantResponse(
  response: unknown,
  request: AppServerPendingRequestNotification,
): boolean {
  const offered = Array.isArray(request.params.acpPermissionOptions)
    && request.params.acpPermissionOptions.some((option) =>
      asRecord(option)?.optionId === ACP_THREAD_TOOL_GRANT_OPTION_ID);
  if (!offered) return false;
  const decision = asRecord(response)?.decision;
  return typeof decision === "string"
    && [ACP_THREAD_TOOL_GRANT_OPTION_ID, "accept_for_session", "allow_always"]
      .includes(decision.toLowerCase());
}

type AcpElicitationResponse =
  | { action: "accept"; content?: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

/** Anything but an explicit accept or decline is a dismissal. */
export function acpElicitationResponse(response: unknown): AcpElicitationResponse {
  const record = asRecord(response);
  if (record?.action === "decline") return { action: "decline" };
  if (record?.action !== "accept") return { action: "cancel" };
  return { action: "accept", content: asRecord(record.content) ?? {} };
}

// The card refuses anything but an object schema. An agent that sent none
// asks for confirmation only, which is an empty form.
function acpElicitationFormSchema(schema: unknown): AppServerMcpElicitationSchema {
  const record = asRecord(schema);
  if (record?.type === "object") return record as AppServerMcpElicitationSchema;
  return { type: "object", properties: {} };
}

function cancelledPermissionOutcome(): { outcome: { outcome: "cancelled" } } {
  return { outcome: { outcome: "cancelled" } };
}

function selectPermissionOptionId(
  decision: string,
  options: AcpPermissionOption[],
): string | undefined {
  const normalizedDecision = decision.toLowerCase();
  const exact = options.find((option) =>
    [option.optionId, option.name, option.kind]
      .filter((value): value is string => typeof value === "string")
      .some((value) => value.toLowerCase() === normalizedDecision),
  );
  if (exact) {
    return exact.optionId;
  }

  if (
    normalizedDecision === "approve" ||
    normalizedDecision === "accept" ||
    normalizedDecision === "allow"
  ) {
    return (
      options.find((option) => option.kind === "allow_once") ??
      options.find((option) => option.kind === "allow_always") ??
      options.find((option) => option.name?.toLowerCase().includes("allow"))
    )?.optionId;
  }

  if (
    normalizedDecision === "accept_for_session" ||
    normalizedDecision === "allow_always"
  ) {
    return (
      options.find((option) => option.kind === "allow_always") ??
      options.find((option) =>
        option.name?.toLowerCase().includes("always allow"),
      )
    )?.optionId;
  }

  if (normalizedDecision === "accept_with_execpolicy_amendment") {
    return (
      options.find(
        (option) =>
          option.kind === "allow_always" &&
          option.optionId.toLowerCase().includes("command"),
      ) ??
      options.find((option) => option.kind === "allow_always")
    )?.optionId;
  }

  if (
    normalizedDecision === "decline" ||
    normalizedDecision === "reject" ||
    normalizedDecision === "deny"
  ) {
    return (
      options.find((option) => option.kind === "reject_once") ??
      options.find((option) => option.name?.toLowerCase().includes("reject"))
    )?.optionId;
  }

  return undefined;
}

function textPrompt(text: string): AcpPromptContentBlock[] {
  return [{ type: "text", text }];
}

/** PwrAgent stopped waiting for a prompt the agent reported finishing. */
class AcpPromptNotClosedError extends Error {}

/**
 * True when PwrAgent gave up on a prompt the agent never answered: the
 * agent's request is still open on its side. A JSON-RPC error response, or a
 * closed transport, means the agent is done with it.
 */
function promptMayStillBeRunning(error: unknown): boolean {
  return error instanceof AcpPromptNotClosedError
    || (error instanceof AntigravityExecutorError && error.promptStillOpen)
    || (error instanceof Error
      && error.message.startsWith("json-rpc timeout: session/prompt"));
}

function promptWasCancelled(result: unknown): boolean {
  const resultRecord = asRecord(result);
  return resultRecord?.stopReason === "cancelled"
    || resultRecord?.stop_reason === "cancelled";
}

function isAntigravityPromptEndTurn(result: unknown): boolean {
  const record = asRecord(result);
  return record?.stopReason === "end_turn"
    || record?.stop_reason === "end_turn";
}

function readReplayPromptIdentity(record: AcpRolloutRecord): AcpReplayPromptIdentity | undefined {
  const { update, receivedAt } = record;
  const turnId = typeof update.turnId === "string" ? update.turnId : undefined;
  if (!turnId) return undefined;
  const kind = readUpdateKind(update);
  const steerMessageId = typeof update.messageId === "string" ? update.messageId : undefined;
  if (
    (kind === "pwragent_antigravity_prompt_identity" || kind === "pwragent_prompt_attachments")
    && typeof update.textDigest === "string"
  ) {
    const attachmentParts = readNonTextAttachmentParts(update, "attachmentParts");
    return {
      turnId,
      receivedAt,
      ...(steerMessageId ? { steerMessageId } : {}),
      textDigest: update.textDigest,
      ...(attachmentParts?.length ? { attachmentParts } : {}),
    };
  }
  if ((kind === "pwragent_user_prompt" || kind === "pwragent_steered_user_prompt")
    && typeof update.prompt === "string") {
    const recordedParts = kind === "pwragent_user_prompt"
      ? readRecordedAcpPrompt(update).parts
      : readAcpMessageParts(update, "parts");
    const attachmentParts = recordedParts?.filter((part) => part.type !== "text");
    return {
      turnId,
      receivedAt,
      ...(steerMessageId ? { steerMessageId } : {}),
      textDigest: acpReplayPromptTextDigest(update.prompt),
      ...(recordedParts?.length ? { recordedParts } : {}),
      ...(attachmentParts?.length ? { attachmentParts } : {}),
    };
  }
  return undefined;
}

function readNonTextAttachmentParts(
  update: Record<string, unknown>,
  key: string,
): AppServerThreadMessagePart[] | undefined {
  const parts = readAcpMessageParts(update, key)?.filter((part) => part.type !== "text");
  return parts?.length ? parts : undefined;
}

function persistableAttachmentParts(
  parts: readonly AppServerThreadMessagePart[] | undefined,
): AppServerThreadMessagePart[] | undefined {
  const retained = parts?.filter(
    (part) => part.type !== "text" && (part.type !== "image" || !part.url.startsWith("data:")),
  );
  return retained?.length ? retained : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readBooleanValue(
  record: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function readStringValue(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function normalizeRewindTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Identifies the instruction text an agent session was sent. Empty text has
 * no digest, which is also what a session that was sent nothing records. The
 * session id is part of it, so a thread bound to a new agent session, which
 * starts with an empty history, is sent the block again.
 */
function agentInstructionsDigest(
  protocolSessionId: string,
  instructions: string,
): string | undefined {
  return instructions
    ? createHash("sha256").update(`${protocolSessionId}\0${instructions}`).digest("hex")
    : undefined;
}

function retainedSystemCapabilityReceipt(receipt: string | undefined): string | undefined {
  return receipt?.endsWith(ACP_SYSTEM_CAPABILITY_RECEIPT) ? ACP_SYSTEM_CAPABILITY_RECEIPT : undefined;
}

function withAntigravitySystemPrompt(
  meta: Record<string, unknown> | undefined,
  orientation: string,
): Record<string, unknown> {
  const antigravity = asRecord(meta?.antigravity);
  const systemPrompt = asRecord(antigravity?.systemPrompt);
  const existing = typeof systemPrompt?.append === "string" ? systemPrompt.append : undefined;
  return {
    ...meta,
    antigravity: {
      ...antigravity,
      systemPrompt: { ...systemPrompt, append: existing ? `${orientation}\n\n${existing}` : orientation },
    },
  };
}
